"""
Payment mode (utils/payment.py has the notice and the saving). Bot Control's Billing tab switches it by writing
data/payment-mode.json, and the bot follows within two seconds, without restarting:
 • On: Novel stays online with "⚠️ Payment not received · contact @wjnq" as its status. Every command, button, menu
   and form answers with the payment notice (only the person who used it sees it), no event reaches the bot's
   features, its background jobs pause, and nothing else it would send to Discord goes out (the website's actions
   say the bot is on hold). Then every message it ever posted in its servers is saved and swapped for the notice:
   the newest ten of every channel first, then the rest.
 • Off: everything runs again (it catches up like after a reconnect: servers, members, invites, status), and every
   message that still shows the notice is put back as it was, in the background, the newest first.
A restart carries on where it was: in payment mode it swaps what's left, after it it puts back what's left.
data/payment-progress.json says how far it is (Bot Control shows it). The Da Trenches bots have the same system.
"""
from __future__ import annotations

import asyncio
import contextvars
import functools
import inspect
import logging
import time
from types import SimpleNamespace

import aiohttp
import discord
from discord.ext import commands, tasks
from discord.http import Route

import config
from utils import payment as pm
from web.internal import apply_presence

log = logging.getLogger("payment")

KEY = "novel"  # its saved files are data/payment-hold/novel-<channel>.json
BRAND = getattr(config, "BRAND_FULL", None) or getattr(config, "BRAND", None) or "Novel"
POLL = 2  # seconds between looks at the switch
EDITABLE = {0, 19, 20, 23}  # normal messages, replies and command replies: the kinds a bot can edit
TEXT = {0, 2, 5, 10, 11, 12, 13}  # text, voice-chat, announcement and stage channels, and threads
SHUT = {10003, 50001, 50013, 50083}  # channel gone, no access, no permission, archived thread
DELETED = {10003, 10008}  # channel or message deleted: nothing to put back
ANSWERED = {10062, 40060}  # the interaction expired, or was answered already
INVALID_FORM = 50035
FIRST = 10  # the newest messages of every channel go first, so what people see changes within a minute or two
TRIES = 3
KEEP_LOOPS = {"purge_ips"}  # background jobs that carry on: it only clears old IP details from the database
NET_ERRORS = (aiohttp.ClientError, asyncio.TimeoutError, OSError)
ERRORS = (discord.HTTPException, *NET_ERRORS)

_own = contextvars.ContextVar("payment_own", default=False)  # set while payment mode itself talks to Discord


class PaymentHeld(discord.HTTPException):
    """What anything else gets that tries to send something to Discord on hold (the website's actions show its text)"""

    def __init__(self):
        super().__init__(SimpleNamespace(status=503, reason="Payment not received"),
                         "the bot is on hold until the payment is received")


class Pacer:
    """At most per_second calls a second, shared by every worker (leaves room for everything else)"""

    def __init__(self, per_second: float):
        self.gap = 1 / per_second
        self.next = 0.0

    async def __call__(self):
        now = time.monotonic()
        at = max(now, self.next)
        self.next = at + self.gap
        if at > now:
            await asyncio.sleep(at - now)


async def each_limited(items, limit: int, fn):
    """fn(item) for every item, at most limit at a time. One that fails is logged and the rest carry on"""
    sem = asyncio.Semaphore(limit)

    async def one(item):
        async with sem:
            try:
                await fn(item)
            except Exception:
                log.exception("Payment mode: something went wrong")

    await asyncio.gather(*(one(i) for i in items))


def newest_first_everywhere(queues: list[dict]) -> list[tuple[dict, list]]:
    """The newest few of every channel first, then the rest"""
    units = [(q, q["todo"][:FIRST]) for q in queues] + [(q, q["todo"][FIRST:]) for q in queues]
    return [u for u in units if u[1]]


def code_of(err) -> int | None:
    """Discord's error code (None for network errors)"""
    return getattr(err, "code", None) if isinstance(err, discord.HTTPException) else None


class Payment(commands.Cog):
    def __init__(self, bot: commands.Bot):
        self.bot = bot
        self.state: dict = {"on": False}
        self.held = False
        self.progress = pm.Progress()
        self._written = 0.0
        self._was: dict | None = None  # what the hold's hooks replaced (None: not in)
        self._loops: list[tuple] = []
        self._tasks: set[asyncio.Task] = set()
        self._work: asyncio.Task | None = None
        self._watcher: asyncio.Task | None = None

    # ── Switching ────────────────────────────────────────────
    async def cog_load(self):
        st = pm.read_mode()
        if st and st.get("on") is True:
            self._hold_now(st)  # before the bot connects: none of it runs
            self._work = self._spawn(self._hold_work())
        else:
            self._work = self._spawn(self._after_start())
        self._watcher = self._spawn(self._watch())

    async def cog_unload(self):
        for task in (self._watcher, self._work):
            if task:
                task.cancel()
        if self.held:
            self.held = False
            self._uninstall()
            self._resume_loops()

    async def _watch(self):
        while True:
            await asyncio.sleep(POLL)
            try:
                st = pm.read_mode()
                if st is None:
                    continue  # it can't be read right now: nothing changes
                on = st.get("on") is True
                if on and not self.held:
                    await self._stop_work()  # a put-back stops where it is: what's left goes back after this
                    self._hold_now(st)
                    self._work = self._spawn(self._hold_work())
                elif not on and self.held:
                    await self._stop_work()  # the swap stops where it is: everything it swapped was saved first
                    self._release_now(st)
                    self._work = self._spawn(self._release_work())
                elif on:
                    self.state = st  # the notice's text or time
            except Exception:
                log.exception("Payment mode: could not switch")

    def _hold_now(self, st: dict):
        self.state = st
        self.held = True
        self._install()
        self._pause_loops()
        log.warning("Payment mode is ON (by %s): every command, button and form answers with the payment notice "
                    "and nothing else of the bot runs until it's off", st.get("by") or "?")

    def _release_now(self, st: dict):
        self.state = st
        self.held = False
        self._uninstall()
        self._resume_loops()
        log.warning("Payment mode is OFF (by %s): the bot runs normally again", st.get("by") or "?")

    async def _hold_work(self):
        await self.bot.wait_until_ready()
        await self._held_presence()
        s = await self._swap_all()
        log.info("Payment mode: swapped %d message(s) in %d channel(s) for the notice (%d showed it already, "
                 "%d skipped, %d failed)", s["done"], s["channels"], s["already"], s["skipped"], s["failed"])

    async def _release_work(self):
        await self.bot.wait_until_ready()
        try:
            await apply_presence(self.bot)
        except Exception as e:
            log.warning("Payment mode: could not put the bot's status back: %s", e)
        self.bot.dispatch("ready")  # catches up like after a reconnect: servers, members, invites, status
        await self._put_back()

    async def _after_start(self):
        await self.bot.wait_until_ready()
        await self._put_back()

    async def _put_back(self):
        s = await self._put_all_back()
        if s:
            log.info("Payment mode: put back %d message(s) in %d channel(s) (%d skipped, %d failed)",
                     s["done"], s["channels"], s["skipped"], s["failed"])

    async def _stop_work(self):
        task, self._work = self._work, None
        if task and not task.done():
            task.cancel()
            await asyncio.wait({task})

    def _spawn(self, coro) -> asyncio.Task:
        task = asyncio.get_running_loop().create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    # ── On hold: the hooks ───────────────────────────────────
    # Events reach the bot through bot.dispatch (discord.py's connection keeps its own copy of it), commands, buttons
    # and forms through the INTERACTION_CREATE parser, and everything it sends through bot.http.request. While on hold,
    # all three go through here.
    def _install(self):
        if self._was is not None:
            return
        bot, state = self.bot, self.bot._connection
        self._was = {"dispatch": bot.__dict__.get("dispatch"), "state_dispatch": state.dispatch,
                     "interaction": state.parsers.get("INTERACTION_CREATE"), "request": bot.http.__dict__.get("request")}
        self._orig_dispatch = bot.dispatch
        self._orig_interaction = self._was["interaction"]
        self._orig_request = bot.http.request
        bot.dispatch = self._dispatch
        state.dispatch = self._dispatch
        state.parsers["INTERACTION_CREATE"] = self._interaction
        bot.http.request = self._request

    def _uninstall(self):
        was, self._was = self._was, None
        if was is None:
            return
        bot, state = self.bot, self.bot._connection
        if bot.__dict__.get("dispatch") == self._dispatch:
            if was["dispatch"] is None:
                del bot.dispatch
            else:
                bot.dispatch = was["dispatch"]
        if state.dispatch == self._dispatch:
            state.dispatch = was["state_dispatch"]
        if state.parsers.get("INTERACTION_CREATE") == self._interaction:
            state.parsers["INTERACTION_CREATE"] = was["interaction"]
        if bot.http.__dict__.get("request") == self._request:
            if was["request"] is None:
                del bot.http.request
            else:
                bot.http.request = was["request"]

    def _dispatch(self, event: str, /, *args, **kwargs):
        """No event reaches the bot's features on hold"""
        if not self.held:
            return self._orig_dispatch(event, *args, **kwargs)
        if event == "ready":  # a new gateway session starts without the status
            self._pause_loops()
            self._spawn(self._held_presence())

    def _interaction(self, data):
        """Every command, button, menu and form: the notice instead (the bot never sees them)"""
        if not self.held:
            return self._orig_interaction(data)
        self._spawn(self._answer(data))

    async def _request(self, route: Route, **kwargs):
        """Nothing else goes out to Discord on hold (reading is fine). Before the bot connects it all goes: that's
        the bot setting itself up (its slash commands)"""
        if self.held and self.bot.ws is not None and route.method != "GET" and not _own.get():
            raise PaymentHeld()
        return await self._orig_request(route, **kwargs)

    def _pause_loops(self):
        """The cogs' background jobs skip their runs on hold (they carry on by themselves afterwards)"""
        for cog in list(self.bot.cogs.values()):
            if cog is self:
                continue
            for name in dir(type(cog)):
                if name in KEEP_LOOPS or not isinstance(inspect.getattr_static(type(cog), name, None), tasks.Loop):
                    continue
                loop = getattr(cog, name)  # the cog's own copy
                if any(lp is loop for lp, _, _ in self._loops):
                    continue
                paused = self._paused(loop.coro)
                self._loops.append((loop, loop.coro, paused))
                loop.coro = paused

    def _paused(self, coro):
        @functools.wraps(coro)
        async def run(*args, **kwargs):
            if self.held:
                return None
            return await coro(*args, **kwargs)
        return run

    def _resume_loops(self):
        for loop, coro, paused in self._loops:
            if loop.coro is paused:
                loop.coro = coro
        self._loops.clear()

    async def _held_presence(self):
        try:
            await self.bot.change_presence(status=discord.Status.online,
                                           activity=discord.CustomActivity(name=pm.PRESENCE_TEXT))
        except Exception as e:
            log.warning("Payment mode: could not set the status: %s", e)

    async def _answer(self, data: dict):
        kind = data.get("type")
        if kind == 4:  # autocomplete: nothing to pick
            body = {"type": 8, "data": {"choices": []}}
        elif kind in (2, 3, 5):  # a command, a button or menu, a form
            reply = pm.notice_message(self.state.get("message"), **self._look())
            reply["flags"] |= pm.EPHEMERAL
            body = {"type": 4, "data": reply}
        else:
            return
        try:
            await self._rest("POST", "/interactions/{interaction_id}/{interaction_token}/callback", json_body=body,
                             interaction_id=data["id"], interaction_token=data["token"],
                             webhook_id=data["id"], webhook_token=data["token"])  # its own rate limit, like discord.py's
        except ERRORS as e:
            if code_of(e) not in ANSWERED:
                log.warning("Payment mode: could not answer with the notice: %s", e)

    # ── Talking to Discord ───────────────────────────────────
    async def _rest(self, method: str, path: str, *, json_body=None, query: dict | None = None, **params):
        """A request of payment mode's own: it goes out on hold too"""
        kwargs = {}
        if json_body is not None:
            kwargs["json"] = json_body
        if query:
            kwargs["params"] = query
        token = _own.set(True)
        try:
            return await self.bot.http.request(Route(method, path, **params), **kwargs)
        finally:
            _own.reset(token)

    def _look(self) -> dict:
        return {"since": self.state.get("since"), "icon": self._icon(), "brand": BRAND}

    def _icon(self) -> str | None:
        try:
            return self.bot.user.display_avatar.replace(format="png", size=256).url
        except Exception:
            return None

    def _tick(self):
        """data/payment-progress.json every two seconds or so"""
        now = time.monotonic()
        if now - self._written >= 2:
            self._written = now
            self.progress.write()

    async def _channels(self) -> list[dict]:
        """Every channel and active thread the bot can see, where it may have posted"""
        out = []
        for guild in self.bot.guilds:
            try:
                out += [c for c in await self._rest("GET", "/guilds/{guild_id}/channels", guild_id=guild.id)
                        if c.get("type") in TEXT]
            except ERRORS as e:
                log.warning("Payment mode: could not list the channels of %s: %s", guild.name, e)
            try:
                j = await self._rest("GET", "/guilds/{guild_id}/threads/active", guild_id=guild.id)
                out += [t for t in (j or {}).get("threads") or [] if t.get("type") in TEXT]
            except ERRORS:
                pass  # no threads
        return out

    async def _own_messages(self, channel: dict) -> list[dict]:
        """The bot's own messages in a channel, newest first (what it read before an error, if it got that far)"""
        out, before, me = [], None, str(self.bot.user.id)
        while True:
            query = {"limit": "100", **({"before": before} if before else {})}
            try:
                page = await self._rest("GET", "/channels/{channel_id}/messages", channel_id=channel["id"], query=query)
            except ERRORS as e:
                if code_of(e) not in SHUT:
                    log.warning("Payment mode: could not read #%s: %s", channel.get("name") or channel["id"], e)
                return out
            out += [m for m in page if (m.get("author") or {}).get("id") == me and m.get("type") in EDITABLE]
            if len(page) < 100:
                return out
            before = page[-1]["id"]

    async def _held_now(self, channel_id: str, ids: set[str]) -> dict[str, dict]:
        """The saved messages as they are now in their channel: id → message (the ones not found were deleted)"""
        oldest = min(ids, key=int)
        found, before = {}, None
        while True:
            query = {"limit": "100", **({"before": before} if before else {})}
            page = await self._rest("GET", "/channels/{channel_id}/messages", channel_id=channel_id, query=query)
            for m in page:
                if m.get("id") in ids:
                    found[m["id"]] = m
            if len(page) < 100 or len(found) == len(ids) or int(page[-1]["id"]) <= int(oldest):
                return found
            before = page[-1]["id"]

    # ── Swapping ─────────────────────────────────────────────
    async def _swap_all(self, *, per_second: float = 25, concurrency: int = 16) -> dict:
        """
        Swaps every message the bot posted for the notice. Each one is saved before it changes, and the ones that show
        the notice already are left alone, so it's safe to run again after a restart in payment mode.
        """
        s = self.progress.track("swapping", KEY)
        look = self._look()
        if not pm.files_of(pm.sweep_dir(), KEY):  # a new round
            for f in pm.files_of(pm.last_dir(), KEY):
                pm.remove(f)
        queues = []

        async def read(channel):
            msgs = await self._own_messages(channel)
            if not msgs:
                return
            file = pm.hold_path(pm.sweep_dir(), KEY, channel["id"])
            held = pm.read_hold(file, log.warning) or {"bot": KEY, "channelId": channel["id"], "name": channel.get("name"),
                                                        "since": pm.now_iso(), "messages": []}
            saved = {m["id"]: m for m in held["messages"] if isinstance(m, dict) and m.get("id")}
            todo = []
            for m in msgs:
                if pm.is_notice(m):  # swapped already (and saved then)
                    if m["id"] in saved:
                        s["already"] += 1
                    continue
                entry = saved.get(m["id"])
                if entry is None:
                    entry = {"id": m["id"], "original": pm.as_it_was(m)}
                    held["messages"].append(entry)
                    saved[m["id"]] = entry
                else:
                    entry["original"] = pm.as_it_was(m)  # put back earlier, or never swapped: this is how it is now
                todo.append({"id": m["id"], "flags": m.get("flags") or 0})
            if not todo:
                if saved:
                    s["channels"] += 1
                return
            pm.write_json(file, held)  # saved BEFORE anything in this channel changes
            pm.write_json(pm.hold_path(pm.last_dir(), KEY, channel["id"]), held)
            queues.append({"channel": channel, "todo": todo, "shut": False})
            s["total"] += len(todo)
            s["channels"] += 1
            self._tick()

        await each_limited(await self._channels(), 6, read)
        pace = Pacer(per_second)

        async def swap(unit):
            q, items = unit
            name = q["channel"].get("name") or q["channel"]["id"]
            for m in items:
                if q["shut"]:
                    s["skipped"] += 1
                    continue
                await pace()
                try:
                    await self._rest("PATCH", "/channels/{channel_id}/messages/{message_id}", channel_id=q["channel"]["id"],
                                     message_id=m["id"], json_body=pm.notice_edit(m, self.state.get("message"), **look))
                    s["done"] += 1
                except ERRORS as e:
                    if code_of(e) == 10008:
                        s["total"] -= 1  # deleted meanwhile
                    elif code_of(e) in SHUT:
                        q["shut"] = True
                        s["skipped"] += 1
                        log.warning("Payment mode: #%s: %s. Its messages stay as they were (their buttons only answer "
                                    "with the notice).", name, e)
                    else:
                        s["failed"] += 1
                        if s["failed"] <= 5:
                            log.warning("Payment mode: could not swap a message in #%s for the notice: %s", name, e)
                self._tick()

        await each_limited(newest_first_everywhere(queues), concurrency, swap)
        s["finished"] = True
        self.progress.write()
        return dict(s)

    # ── Putting back ─────────────────────────────────────────
    async def _put_all_back(self, *, per_second: float = 10, concurrency: int = 16) -> dict | None:
        """
        Puts back every message that still shows the notice, as it was saved, newest first, and deletes each channel's
        file once it's done. One it can't put back now is tried again at the next start (three times at most; the
        copy in data/payment-hold-last stays either way). None when nothing was waiting.
        """
        files = pm.files_of(pm.sweep_dir(), KEY)
        if not files:
            pm.drop_stale_progress()
            return None
        s = self.progress.track("restoring", KEY)
        queues = []

        async def read(file):
            held = pm.read_hold(file, log.warning)
            if not held:
                return
            name = held.get("name") or held["channelId"]
            remaining = {m["id"]: m for m in held["messages"] if isinstance(m, dict) and m.get("id") and m.get("original")}

            def save():
                if not remaining:
                    pm.remove(file)
                else:
                    pm.write_json(file, {**held, "messages": list(remaining.values())})

            try:
                now = await self._held_now(held["channelId"], set(remaining)) if remaining else {}
            except ERRORS as e:
                if code_of(e) == 10003:
                    remaining.clear()  # the channel was deleted
                else:
                    held["tries"] = held.get("tries", 0) + 1
                    gave_up = held["tries"] >= TRIES
                    log.warning("Payment mode: could not read #%s to put its messages back: %s. %s", name, e,
                                "Gave up on them (a copy stays in data/payment-hold-last)." if gave_up
                                else "Trying again at the next start.")
                    s["skipped"] += len(remaining)
                    if gave_up:
                        remaining.clear()
                save()
                return
            # only the ones that still show the notice go back; deleted ones, and ones that never changed, are done
            for mid in list(remaining):
                if mid not in now or not pm.is_notice(now[mid]):
                    del remaining[mid]
            save()
            if not remaining:
                return
            queues.append({"name": name, "channelId": held["channelId"], "remaining": remaining, "save": save,
                           "todo": sorted(remaining.values(), key=lambda e: int(e["id"]), reverse=True),
                           "dirty": 0, "shut": False})
            s["total"] += len(remaining)
            s["channels"] += 1

        await each_limited(files, 6, read)
        if s["total"]:
            log.info("Payment mode: putting back %d message(s) in %d channel(s)", s["total"], s["channels"])
        pace = Pacer(per_second)

        async def patch(q, entry, links=False):
            await self._rest("PATCH", "/channels/{channel_id}/messages/{message_id}", channel_id=q["channelId"],
                             message_id=entry["id"], json_body=pm.restore_edit(entry["original"], links=links))

        async def put(unit):
            q, items = unit
            for entry in items:
                if q["shut"]:
                    s["skipped"] += 1
                    continue
                await pace()
                try:
                    try:
                        await patch(q, entry)
                    except discord.HTTPException as e:
                        if e.code != INVALID_FORM:
                            raise
                        await patch(q, entry, links=True)  # Discord can't find one of its files any more: their links
                        log.warning("Payment mode: a message in #%s went back with links instead of its files: %s",
                                    q["name"], e)
                    s["done"] += 1
                    q["remaining"].pop(entry["id"], None)
                except ERRORS as e:
                    if code_of(e) in DELETED:
                        s["total"] -= 1
                        q["remaining"].pop(entry["id"], None)  # deleted meanwhile
                    elif code_of(e) in SHUT:
                        q["shut"] = True
                        s["skipped"] += 1
                        log.warning("Payment mode: #%s: %s. Its messages are put back at the next start.", q["name"], e)
                    else:
                        entry["tries"] = entry.get("tries", 0) + 1
                        s["failed"] += 1
                        gave_up = entry["tries"] >= TRIES
                        if gave_up:
                            q["remaining"].pop(entry["id"], None)
                        if s["failed"] <= 5 or gave_up:
                            log.warning("Payment mode: could not put back a message in #%s: %s. %s", q["name"], e,
                                        "Gave up on it (a copy stays in data/payment-hold-last)." if gave_up
                                        else "Trying again at the next start.")
                q["dirty"] += 1
                if q["dirty"] >= 25:
                    q["dirty"] = 0
                    q["save"]()
                self._tick()
            q["save"]()

        await each_limited(newest_first_everywhere(queues), concurrency, put)
        s["finished"] = True
        self.progress.write()
        return dict(s)


async def setup(bot: commands.Bot):
    await bot.add_cog(Payment(bot))
