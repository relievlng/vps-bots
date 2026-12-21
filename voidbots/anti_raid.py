"""Anti-raid for the Void bot (added 2026-12-12).

Join floods: when `join_limit` people join within `join_seconds`, raid mode turns on for `raid_minutes`:
  * Discord's own Pause Invites and Pause DMs security actions are switched on until raid mode ends. Discord
    lifts them itself at that time, so they come back on even if the bot is down.
  * Everyone in the burst, and everyone who joins while raid mode is on, is kicked (or banned: `action`).
  * The staff and admin roles are pinged in the alert channel.
  A join during raid mode pushes the end time back.
New accounts: accounts younger than `min_age_days` are kicked whenever they join (0 = off, the default).
Spam: a member who mentions `mention_limit` or more people/roles in one message, or sends `flood_count`
messages within `flood_seconds`, is timed out for `timeout_minutes` and those messages are deleted.
Staff, bots, webhooks and anyone with Manage Messages are left alone.

Commands (/antiraid): status, lockdown and unlock for staff; settings for admins.
Settings and raid mode are kept in antiraid.db next to the bot's other databases, so a restart keeps them.
Needs the members intent (Server Members Intent in the Developer Portal) for join events.
"""

from __future__ import annotations

import asyncio
import logging
import os
import sqlite3
from collections import defaultdict, deque
from datetime import datetime, timedelta
from typing import Callable, Optional

import discord
from discord import app_commands

import ui_v2
import staff_logs   # 2026-12-20: alerts go to the staff Discord's raid-logs

log = logging.getLogger("AntiRaid")

DEFAULTS = {
    "enabled": 1,
    "join_limit": 10,        # this many joins...
    "join_seconds": 20,      # ...within this many seconds is a raid
    "raid_minutes": 15,      # raid mode lasts this long after the last join
    "action": "kick",        # kick | ban, for raid joiners
    "min_age_days": 0,       # kick accounts younger than this at any time (0 = off)
    "spam": 1,
    "mention_limit": 5,      # mentions in one message
    "flood_count": 7,        # messages...
    "flood_seconds": 5,      # ...within this many seconds
    "timeout_minutes": 10,
    "log_channel_id": 0,     # alert channel; 0 = a channel named raid-log or mod-log, if there is one
}
LOG_CHANNEL_NAMES = ("raid-log", "mod-log", "modlog", "mod-logs")
MAX_PAUSE = timedelta(hours=24)   # the longest Discord lets invites and DMs be paused

RAID_COLOR = 0xED4245


def _fmt_dt(dt: datetime, style: str = "R") -> str:
    return discord.utils.format_dt(dt, style)


class AntiRaid:
    def __init__(self, bot: discord.Client, config: dict, db_path: str,
                 is_staff: Callable[[discord.Interaction], bool], is_admin: Callable[[discord.Interaction], bool]):
        self.bot = bot
        self.config = config
        self.db_path = db_path
        self.is_staff = is_staff
        self.is_admin = is_admin
        self.s = dict(DEFAULTS)
        self.joins: deque = deque()                      # (time, member id) of recent joins
        self.recent: dict = defaultdict(deque)           # member id -> (time, channel id, message id)
        self.spam_cooldown: dict = {}                    # member id -> time until which they're ignored
        self.raid_until: Optional[datetime] = None
        self.raid_started: Optional[datetime] = None
        self.raid_why = ""
        self.raid_count = 0                              # people kicked/banned in this raid
        self._paused_until: Optional[datetime] = None    # what we last asked Discord to pause until
        self._task: Optional[asyncio.Task] = None
        self._load()

    # ── storage ──

    def _db(self) -> sqlite3.Connection:
        os.makedirs(os.path.dirname(os.path.abspath(self.db_path)), exist_ok=True)
        conn = sqlite3.connect(self.db_path, timeout=10)
        conn.execute("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)")
        return conn

    def _load(self) -> None:
        try:
            with self._db() as conn:
                rows = dict(conn.execute("SELECT key, value FROM settings").fetchall())
        except sqlite3.Error as ex:
            log.warning("couldn't read %s: %s", self.db_path, ex)
            return
        for k, default in DEFAULTS.items():
            if k in rows:
                self.s[k] = rows[k] if isinstance(default, str) else int(rows[k])
        if rows.get("raid_until"):
            until = datetime.fromisoformat(rows["raid_until"])
            if until > discord.utils.utcnow():
                self.raid_until = until
                self.raid_started = datetime.fromisoformat(rows.get("raid_started") or rows["raid_until"])
                self.raid_why = rows.get("raid_why", "")
                self.raid_count = int(rows.get("raid_count") or 0)
                self._paused_until = until

    def _save(self, **values) -> None:
        try:
            with self._db() as conn:
                conn.executemany("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
                                 [(k, "" if v is None else str(v)) for k, v in values.items()])
        except sqlite3.Error as ex:
            log.warning("couldn't save %s: %s", list(values), ex)

    def _save_raid(self) -> None:
        self._save(raid_until=self.raid_until.isoformat() if self.raid_until else "",
                   raid_started=self.raid_started.isoformat() if self.raid_started else "",
                   raid_why=self.raid_why, raid_count=self.raid_count)

    def update(self, **changes) -> None:
        self.s.update(changes)
        self._save(**changes)

    # ── helpers ──

    @property
    def guild_id(self) -> int:
        return self.config.get("guild_id", 0)

    def raid_active(self) -> bool:
        return self.raid_until is not None and discord.utils.utcnow() < self.raid_until

    def _staff_role_ids(self) -> set:
        c = self.config
        return ({c.get("staff_role_id", 0), c.get("admin_role_id", 0)}
                | set(c.get("owner_role_ids") or ()) | set(c.get("ticket_role_ids") or ())) - {0}

    def exempt(self, member: discord.Member) -> bool:
        """Left alone by the spam check: bots, staff roles, Manage Messages or Administrator."""
        if member.bot:
            return True
        perms = member.guild_permissions
        if perms.administrator or perms.manage_messages or perms.manage_guild:
            return True
        ids = self._staff_role_ids()
        return any(r.id in ids for r in member.roles)

    def log_channel(self, guild: discord.Guild):
        cid = self.s["log_channel_id"]
        ch = guild.get_channel(cid) if cid else None
        if ch is None:
            ch = discord.utils.find(lambda c: c.name.lower() in LOG_CHANNEL_NAMES, guild.text_channels)
        return ch

    def _staff_pings(self) -> str:
        c = self.config
        ids = [c.get("staff_role_id", 0), c.get("admin_role_id", 0)]
        return " ".join(f"<@&{i}>" for i in ids if i)

    async def alert(self, guild: discord.Guild, card: ui_v2.Card, ping: bool = False) -> None:
        if staff_logs.enabled("raid"):   # pings Management in the staff Discord instead of main-server roles
            if await staff_logs.send("raid", card, ping=ping, guild_icon=guild.icon.url if guild.icon else None):
                return
        ch = self.log_channel(guild)
        if ch is None:
            log.warning("[alert, no alert channel] %s: %s", card.title, card.description)
            return
        mention = self._staff_pings() if ping else None
        try:
            await ch.send(view=ui_v2.layout(card, mention=mention or None),
                          allowed_mentions=discord.AllowedMentions(everyone=False, users=False, roles=True)
                          if mention else ui_v2.NO_PINGS)
        except discord.HTTPException as ex:
            log.warning("couldn't post in #%s: %s", getattr(ch, "name", "?"), ex)

    # ── raid mode ──

    async def _pause(self, guild: discord.Guild, until: datetime) -> bool:
        """Discord's Pause Invites + Pause DMs until `until` (at most 24 hours ahead)."""
        until = min(until, discord.utils.utcnow() + MAX_PAUSE)
        inv = max(until, guild.invites_paused_until or until)
        dms = max(until, guild.dms_paused_until or until)
        try:
            await guild.edit(invites_disabled_until=inv, dms_disabled_until=dms, reason="Anti-raid: raid mode")
            self._paused_until = until
            return True
        except discord.HTTPException as ex:
            log.warning("couldn't pause invites/DMs: %s", ex)
            return False

    async def start_raid(self, guild: discord.Guild, why: str, minutes: Optional[int] = None,
                         by: Optional[discord.abc.User] = None) -> bool:
        now = discord.utils.utcnow()
        until = now + timedelta(minutes=minutes or self.s["raid_minutes"])
        if self.raid_active():                       # already on: just push the end back
            self.raid_until = max(self.raid_until, until)
            self._save_raid()
            return await self._pause(guild, self.raid_until)
        self.raid_until, self.raid_started, self.raid_why, self.raid_count = until, now, why, 0
        self._save_raid()
        paused = await self._pause(guild, until)
        log.warning("RAID MODE ON: %s (until %s)", why, until.isoformat())
        card = ui_v2.Card("Raid mode is on", why, color=RAID_COLOR, icon="warn")
        card.add_field(name="Ends", value=_fmt_dt(until), inline=True)
        card.add_field(name="Invites and DMs", value="Paused" if paused else "**Couldn't pause** (I need Manage Server)",
                       inline=True)
        verb = "banned" if self.s["action"] == "ban" else "kicked"
        card.add_text(f"Everyone who joins until then is {verb}." + ("" if by else " So was the burst that set this off."))
        card.set_footer(text="Turn it off early with /antiraid unlock")
        await self.alert(guild, card, ping=by is None)
        self._ensure_task()
        return paused

    async def end_raid(self, guild: Optional[discord.Guild], by: Optional[discord.abc.User] = None) -> None:
        if self.raid_until is None:
            return
        lifted = True
        if by is not None and guild is not None:     # ended early: lift Discord's pauses now
            try:
                await guild.edit(invites_disabled_until=None, dms_disabled_until=None, reason=f"Anti-raid: unlocked by {by}")
            except discord.HTTPException as ex:
                lifted = False
                log.warning("couldn't lift the invite/DM pause: %s", ex)
        took = discord.utils.utcnow() - (self.raid_started or discord.utils.utcnow())
        count, why = self.raid_count, self.raid_why
        self.raid_until = self.raid_started = None
        self.raid_why, self.raid_count, self._paused_until = "", 0, None
        self._save_raid()
        log.warning("raid mode off (%s); removed %s", f"by {by}" if by else "timed out", count)
        if guild is not None:
            verb = "banned" if self.s["action"] == "ban" else "kicked"
            card = ui_v2.ok_card("Raid mode is off", f"Ended by {by.mention}." if by else "Its time ran out.")
            card.add_field(name="Cause", value=why or "-", inline=False)
            card.add_field(name=verb.capitalize(), value=str(count), inline=True)
            card.add_field(name="Lasted", value=f"{int(took.total_seconds() // 60)} min", inline=True)
            card.add_text("Invites and DMs are back on." if lifted else
                          "**I couldn't un-pause invites and DMs.** Do it in Server Settings, or wait: Discord lifts it "
                          "by itself when the pause runs out.")
            await self.alert(guild, card)

    def _ensure_task(self) -> None:
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._watch())

    async def _watch(self) -> None:
        """Ends raid mode when its time is up, and drops old spam counters."""
        while True:
            await asyncio.sleep(15)
            try:
                now = discord.utils.utcnow()
                if self.raid_until is not None and now >= self.raid_until:
                    await self.end_raid(self.bot.get_guild(self.guild_id))
                for uid in [u for u, q in self.recent.items() if not q or (now - q[-1][0]).total_seconds() > 60]:
                    del self.recent[uid]
                for uid in [u for u, t in self.spam_cooldown.items() if t < now]:
                    del self.spam_cooldown[uid]
            except Exception:
                log.exception("watch loop")

    # ── events ──

    async def on_ready(self) -> None:
        self._ensure_task()

    async def remove(self, member: discord.Member, why: str, action: Optional[str] = None) -> bool:
        action = action or self.s["action"]
        reason = f"Anti-raid: {why}"
        try:
            if action == "ban":
                await member.guild.ban(member, reason=reason, delete_message_seconds=3600)
            else:
                await member.kick(reason=reason)
            log.info("%s %s (%s): %s", action, member, member.id, why)
            return True
        except discord.HTTPException as ex:
            log.warning("couldn't %s %s: %s", action, member.id, ex)
            return False

    async def on_member_join(self, member: discord.Member) -> None:
        if member.guild.id != self.guild_id or member.bot or not self.s["enabled"]:
            return
        guild, now = member.guild, discord.utils.utcnow()

        if self.raid_active():
            extended = now + timedelta(minutes=self.s["raid_minutes"])
            if extended > self.raid_until:
                self.raid_until = extended
            if self._paused_until is None or self.raid_until - self._paused_until > timedelta(minutes=1):
                await self._pause(guild, self.raid_until)
            if await self.remove(member, "joined during raid mode"):
                self.raid_count += 1
            self._save_raid()
            return

        self.joins.append((now, member.id))
        cutoff = now - timedelta(seconds=self.s["join_seconds"])
        while self.joins and self.joins[0][0] < cutoff:
            self.joins.popleft()
        if len(self.joins) >= self.s["join_limit"]:
            burst = [uid for _, uid in self.joins]
            self.joins.clear()
            await self.start_raid(guild, f"{len(burst)} people joined within {self.s['join_seconds']} seconds.")
            for uid in burst:
                m = guild.get_member(uid)
                if m is not None and await self.remove(m, "join flood"):
                    self.raid_count += 1
            self._save_raid()
            return

        min_age = self.s["min_age_days"]
        if min_age and now - member.created_at < timedelta(days=min_age):
            age = now - member.created_at
            if await self.remove(member, f"account younger than {min_age} days", action="kick"):
                card = ui_v2.warn_card("New account kicked",
                                       f"{member.mention} (`{member.id}`) was made {_fmt_dt(member.created_at)}.")
                card.set_footer(text=f"Accounts younger than {min_age} days are kicked. "
                                     f"Change it with /antiraid settings min_account_age_days")
                await self.alert(guild, card)
                log.info("young account %s, %.1f days", member.id, age.total_seconds() / 86400)

    async def on_message(self, message: discord.Message) -> None:
        if (message.guild is None or message.guild.id != self.guild_id or message.webhook_id
                or not self.s["enabled"] or not self.s["spam"]):
            return
        member = message.author
        if not isinstance(member, discord.Member) or self.exempt(member):
            return
        now = discord.utils.utcnow()
        if self.spam_cooldown.get(member.id, now) > now:
            return

        mentions = len({u.id for u in message.mentions if u.id != member.id}) + len(message.role_mentions) \
            + (1 if message.mention_everyone else 0)
        if mentions >= self.s["mention_limit"]:
            self.recent.pop(member.id, None)
            await self.punish_spam(member, [(message.channel.id, message.id)], f"{mentions} mentions in one message")
            return

        q = self.recent[member.id]
        q.append((now, message.channel.id, message.id))
        cutoff = now - timedelta(seconds=self.s["flood_seconds"])
        while q and q[0][0] < cutoff:
            q.popleft()
        if len(q) >= self.s["flood_count"]:
            msgs = [(c, m) for _, c, m in q]
            self.recent.pop(member.id, None)
            await self.punish_spam(member, msgs, f"{len(msgs)} messages within {self.s['flood_seconds']} seconds")

    async def punish_spam(self, member: discord.Member, msgs: list, why: str) -> None:
        guild = member.guild
        self.spam_cooldown[member.id] = discord.utils.utcnow() + timedelta(seconds=30)
        minutes = self.s["timeout_minutes"]
        timed_out = True
        try:
            await member.timeout(timedelta(minutes=minutes), reason=f"Anti-spam: {why}")
        except discord.HTTPException as ex:
            timed_out = False
            log.warning("couldn't time out %s: %s", member.id, ex)

        deleted = 0
        by_channel: dict = defaultdict(list)
        for cid, mid in msgs:
            by_channel[cid].append(mid)
        for cid, ids in by_channel.items():
            ch = guild.get_channel_or_thread(cid)
            if ch is None:
                continue
            try:
                if len(ids) == 1:
                    await ch.get_partial_message(ids[0]).delete()
                else:
                    await ch.delete_messages([discord.Object(id=i) for i in ids], reason=f"Anti-spam: {why}")
                deleted += len(ids)
            except Exception as ex:   # HTTP errors, or a channel type that can't bulk-delete
                log.warning("couldn't delete spam in %s: %s", cid, ex)

        log.info("spam: %s (%s) %s; timed out=%s, deleted=%s", member, member.id, why, timed_out, deleted)
        card = ui_v2.warn_card("Spam stopped", f"{member.mention} (`{member.id}`): {why}.")
        card.add_field(name="Timed out", value=f"{minutes} min" if timed_out else "**No** (their role is above mine?)",
                       inline=True)
        card.add_field(name="Messages deleted", value=str(deleted), inline=True)
        await self.alert(guild, card)

    # ── status card ──

    def status_card(self, guild: discord.Guild) -> ui_v2.Card:
        s = self.s
        if not s["enabled"]:
            card = ui_v2.warn_card("Anti-raid is off", "Turn it on with `/antiraid settings enabled:True`.")
        elif self.raid_active():
            card = ui_v2.Card("Raid mode is ON", self.raid_why, color=RAID_COLOR, icon="warn")
            card.add_field(name="Ends", value=_fmt_dt(self.raid_until), inline=True)
            card.add_field(name="Removed so far", value=str(self.raid_count), inline=True)
        else:
            card = ui_v2.ok_card("Anti-raid is on", "No raid going on.")
        verb = "ban" if s["action"] == "ban" else "kick"
        card.add_field(name="Raid trigger", value=f"{s['join_limit']} joins in {s['join_seconds']}s, "
                                                  f"then {verb} joiners for {s['raid_minutes']} min", inline=False)
        card.add_field(name="New accounts", value=f"kicked if younger than {s['min_age_days']} days"
                       if s["min_age_days"] else "allowed (age check off)", inline=False)
        card.add_field(name="Spam", value=(f"{s['mention_limit']}+ mentions, or {s['flood_count']} messages in "
                                           f"{s['flood_seconds']}s: {s['timeout_minutes']} min timeout")
                       if s["spam"] else "off", inline=False)
        ch = self.log_channel(guild)
        card.add_field(name="Alerts", value=ch.mention if ch else
                       "**nowhere**: set one with `/antiraid settings log_channel:`", inline=False)
        paused = []
        if guild.invites_paused():
            paused.append("invites")
        if guild.dms_paused():
            paused.append("DMs")
        if paused:
            until = guild.invites_paused_until or guild.dms_paused_until
            card.add_text(f"Discord has {' and '.join(paused)} paused" + (f" until {_fmt_dt(until)}." if until else "."))
        return card


_ar: Optional[AntiRaid] = None

antiraid_group = app_commands.Group(name="antiraid", description="Raid and spam protection")


async def _deny(interaction: discord.Interaction, who: str) -> None:
    await ui_v2.reply(interaction, ui_v2.err_card("No Permission", f"{who} only."))


@antiraid_group.command(name="status", description="What anti-raid is set to, and whether raid mode is on")
async def ar_status(interaction: discord.Interaction):
    if not _ar.is_staff(interaction):
        return await _deny(interaction, "Staff")
    await ui_v2.reply(interaction, _ar.status_card(interaction.guild))


@antiraid_group.command(name="lockdown", description="Turn raid mode on now: pause invites and DMs, kick new joiners")
@app_commands.describe(minutes="How long (default: the raid length in settings)")
async def ar_lockdown(interaction: discord.Interaction, minutes: Optional[app_commands.Range[int, 1, 1440]] = None):
    if not _ar.is_staff(interaction):
        return await _deny(interaction, "Staff")
    await interaction.response.defer(ephemeral=True)
    was_on = _ar.raid_active()
    paused = await _ar.start_raid(interaction.guild, f"Started by {interaction.user.mention}.", minutes=minutes,
                                  by=interaction.user)
    card = ui_v2.ok_card("Raid mode extended" if was_on else "Raid mode on", f"Until {_fmt_dt(_ar.raid_until)}.")
    if not paused:
        card.add_text("I couldn't pause invites and DMs: I need **Manage Server**. New joiners are still removed.")
    await ui_v2.reply(interaction, card)


@antiraid_group.command(name="unlock", description="Turn raid mode off and un-pause invites and DMs")
async def ar_unlock(interaction: discord.Interaction):
    if not _ar.is_staff(interaction):
        return await _deny(interaction, "Staff")
    if not _ar.raid_active():
        return await ui_v2.reply(interaction, ui_v2.info_card("Raid mode is already off"))
    await interaction.response.defer(ephemeral=True)
    await _ar.end_raid(interaction.guild, by=interaction.user)
    await ui_v2.reply(interaction, ui_v2.ok_card("Raid mode off", "Invites and DMs are back on."))


@antiraid_group.command(name="settings", description="Change anti-raid settings (admins)")
@app_commands.describe(
    enabled="Anti-raid on or off",
    log_channel="Where alerts go",
    join_limit="This many joins...",
    join_seconds="...within this many seconds turns raid mode on",
    raid_minutes="How long raid mode lasts after the last join",
    action="What happens to people who join during a raid",
    min_account_age_days="Kick accounts younger than this many days, any time (0 = off)",
    spam="Spam protection on or off",
    mention_limit="Mentions in one message that count as spam",
    flood_count="Messages...",
    flood_seconds="...within this many seconds that count as spam",
    timeout_minutes="How long spammers are timed out",
)
@app_commands.choices(action=[app_commands.Choice(name="Kick", value="kick"), app_commands.Choice(name="Ban", value="ban")])
async def ar_settings(
    interaction: discord.Interaction,
    enabled: Optional[bool] = None,
    log_channel: Optional[discord.TextChannel] = None,
    join_limit: Optional[app_commands.Range[int, 3, 100]] = None,
    join_seconds: Optional[app_commands.Range[int, 5, 300]] = None,
    raid_minutes: Optional[app_commands.Range[int, 1, 1440]] = None,
    action: Optional[str] = None,
    min_account_age_days: Optional[app_commands.Range[int, 0, 365]] = None,
    spam: Optional[bool] = None,
    mention_limit: Optional[app_commands.Range[int, 2, 50]] = None,
    flood_count: Optional[app_commands.Range[int, 3, 30]] = None,
    flood_seconds: Optional[app_commands.Range[int, 2, 60]] = None,
    timeout_minutes: Optional[app_commands.Range[int, 1, 10080]] = None,
):
    if not _ar.is_admin(interaction):
        return await _deny(interaction, "Admins")
    given = {
        "enabled": None if enabled is None else int(enabled),
        "log_channel_id": log_channel.id if log_channel else None,
        "join_limit": join_limit, "join_seconds": join_seconds, "raid_minutes": raid_minutes, "action": action,
        "min_age_days": min_account_age_days, "spam": None if spam is None else int(spam),
        "mention_limit": mention_limit, "flood_count": flood_count, "flood_seconds": flood_seconds,
        "timeout_minutes": timeout_minutes,
    }
    changes = {k: v for k, v in given.items() if v is not None}
    if changes:
        _ar.update(**changes)
        log.info("settings changed by %s (%s): %s", interaction.user, interaction.user.id, changes)
    card = _ar.status_card(interaction.guild)
    card.set_footer(text=f"Changed: {', '.join(changes)}" if changes else "Nothing changed. Pick an option to change it.")
    await ui_v2.reply(interaction, card)


def setup(bot: discord.Client, tree: app_commands.CommandTree, *, guild: Optional[discord.abc.Snowflake] = None,
          config: dict, is_staff: Callable[[discord.Interaction], bool],
          is_admin: Callable[[discord.Interaction], bool], db_path: str) -> AntiRaid:
    """Add /antiraid and the join/message listeners (before the tree is synced)."""
    global _ar
    _ar = AntiRaid(bot, config, db_path, is_staff, is_admin)
    tree.add_command(antiraid_group, guild=guild)
    bot.add_listener(_ar.on_member_join, "on_member_join")
    bot.add_listener(_ar.on_message, "on_message")
    bot.add_listener(_ar.on_ready, "on_ready")
    if not getattr(bot.intents, "members", False):
        log.warning("members intent is off: join protection can't see joins")
    log.info("/antiraid ready (settings in %s)%s", db_path, " - RAID MODE ON" if _ar.raid_active() else "")
    return _ar
