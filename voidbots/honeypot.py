"""Honeypot for the Void bot (added 2026-12-13).

One channel is a trap: nothing is ever meant to be posted in it, and a notice in it says so. Spam bots and hacked
accounts post in every channel they can see, so whoever sends a message there is dealt with at once:
  1. the message is deleted,
  2. they get a DM saying what happened and what to do if their account was hacked (sent first: once they are
     out of the server the bot can no longer message them),
  3. they are kicked (or soft-banned / banned: `action`),
  4. whatever else they posted in the last `cleanup_minutes` is deleted from the other channels,
  5. a note goes to the alert channel.
The notice in the channel uses the bot's own icons and, like the other panels, gets a header banner when there is
a picture named honeypot.gif in the banner folder. It is redrawn every time the bot starts, so a new banner, a new
icon set or a changed setting shows up without reposting it.
Staff, bots, webhooks and anyone with Manage Messages are left alone, so staff can't trap themselves.

Commands (/honeypot): status for staff; setup and settings for admins.
Settings are kept in honeypot.db next to the bot's other databases, so a restart keeps them.
Needs Kick Members and Manage Messages (and Ban Members for soft-ban / ban, Manage Channels for /honeypot setup).
"""

from __future__ import annotations

import asyncio
import logging
import os
import sqlite3
from collections import defaultdict, deque
from datetime import timedelta
from typing import Callable, Optional

import aiohttp
import discord
from discord import app_commands

import panel_banners
import ui_v2
import staff_logs   # 2026-12-20: alerts go to the staff Discord's raid-logs

log = logging.getLogger("Honeypot")

DEFAULTS = {
    "enabled": 1,
    "channel_id": 0,          # the trap channel; 0 = not set up yet
    "panel_message_id": 0,    # the notice posted in it
    "action": "kick",         # kick | softban | ban
    "dm": 1,                  # tell them why, before they are removed
    "cleanup_minutes": 10,    # also delete what they posted elsewhere in this many minutes (0 = off)
    "log_channel_id": 0,      # alert channel; 0 = a channel named mod-logs or similar, if there is one
    "invite": "",             # invite link put in the DM so a real person can come back
    "caught": 0,              # how many have been removed so far
}
LOG_CHANNEL_NAMES = ("mod-logs", "mod-log", "modlog", "raid-log")
CHANNEL_NAME = "honeypot"
CHANNEL_TOPIC = "Trap for spam bots. Do not type here: anyone who sends a message is removed automatically."
ACTION_WORDS = {"kick": ("kicked", "Kick"), "softban": ("kicked", "Soft-ban"), "ban": ("banned", "Ban")}
PANEL_COLOR = 0xED4245
MAX_TRACKED = 40              # messages remembered per member for the clean-up


BANNER_KEY = "honeypot"       # honeypot.gif in the banner folder goes on top of the notice


def notice_payload(action: str = "kick", dm: bool = True, tickets_id: int = 0, brand: str = "Void") -> dict:
    """The notice that sits in the trap channel, as a raw Components V2 message (like the other panels)."""
    i = ui_v2.icon
    steps = [f"{i('trash')}Your message is deleted"]
    if dm:
        steps.append(f"{i('mail')}You get a DM explaining why")
    steps.append(f"{i('ban')}You are **banned** from the server" if action == "ban"
                 else f"{i('logout')}You are **kicked** from the server")
    real = [f"{i('bell')}Mute this channel and carry on."]
    if tickets_id:
        real.append(f"{i('ticket')}Need help? Open a ticket in <#{tickets_id}>.")
    sections = [
        ("" if panel_banners.has(BANNER_KEY) else f"### {i('warn')}Do not type here\n") +   # the banner has the title
        f"{i('shield')}**This channel is a trap**\n"
        "It is here to catch spam bots and hacked accounts. There is nothing to read, claim or do in it.",

        f"{i('warn')}**Send anything here and this happens**\n" + "\n".join(steps),

        f"{i('eye')}**Real person?**\n" + "\n".join(real),

        f"-# {i('logo')}{brand} security  \u2022  Runs automatically, day and night",
    ]
    body: list = list(panel_banners.gallery(BANNER_KEY))
    for n, text in enumerate(sections):
        if n:
            body.append({"type": 14})
        body.append({"type": 10, "content": text})
    return {"flags": 1 << 15, "allowed_mentions": {"parse": []},
            "components": [{"type": 17, "accent_color": ui_v2.theme_color(PANEL_COLOR), "components": body}]}


def everyone_overwrite() -> discord.PermissionOverwrite:
    """Everybody can see the channel and type in it (that is the trap); nothing else."""
    return discord.PermissionOverwrite(view_channel=True, send_messages=True, read_message_history=True,
                                       add_reactions=False, create_public_threads=False, create_private_threads=False,
                                       send_messages_in_threads=False)


class Honeypot:
    def __init__(self, bot: discord.Client, config: dict, db_path: str,
                 is_staff: Callable[[discord.Interaction], bool], is_admin: Callable[[discord.Interaction], bool],
                 ticket_channel_id: Optional[Callable[[], int]] = None):
        self.bot = bot
        self.ticket_channel_id = ticket_channel_id
        self._drawn = False                                                  # notice redrawn since this start
        self.config = config
        self.db_path = db_path
        self.is_staff = is_staff
        self.is_admin = is_admin
        self.s = dict(DEFAULTS)
        self.recent: dict = defaultdict(lambda: deque(maxlen=MAX_TRACKED))   # member id -> (time, channel id, message id)
        self.busy: set = set()                                               # members being dealt with right now
        self._seen = 0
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
                self.s[k] = rows[k] if isinstance(default, str) else int(rows[k] or 0)

    def update(self, **changes) -> None:
        self.s.update(changes)
        try:
            with self._db() as conn:
                conn.executemany("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
                                 [(k, "" if v is None else str(v)) for k, v in changes.items()])
        except sqlite3.Error as ex:
            log.warning("couldn't save %s: %s", list(changes), ex)

    # ── helpers ──

    @property
    def guild_id(self) -> int:
        return self.config.get("guild_id", 0)

    def _staff_role_ids(self) -> set:
        c = self.config
        return ({c.get("staff_role_id", 0), c.get("admin_role_id", 0)}
                | set(c.get("owner_role_ids") or ()) | set(c.get("ticket_role_ids") or ())) - {0}

    def exempt(self, member: discord.Member) -> bool:
        """Never trapped: bots, staff roles, Manage Messages, Manage Server or Administrator."""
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

    async def alert(self, guild: discord.Guild, card: ui_v2.Card) -> None:
        if staff_logs.enabled("raid"):
            if await staff_logs.send("raid", card, guild_icon=guild.icon.url if guild.icon else None):
                return
        ch = self.log_channel(guild)
        if ch is None:
            log.warning("[alert, no alert channel] %s: %s", card.title, card.description)
            return
        try:
            await ch.send(view=ui_v2.layout(card), allowed_mentions=ui_v2.NO_PINGS)
        except discord.HTTPException as ex:
            log.warning("couldn't post in #%s: %s", getattr(ch, "name", "?"), ex)

    def _in_trap(self, channel) -> bool:
        cid = self.s["channel_id"]
        return bool(cid) and (channel.id == cid or getattr(channel, "parent_id", None) == cid)

    def _remember(self, message: discord.Message) -> None:
        """Keep a short list of what each ordinary member posted lately, for the clean-up after a catch."""
        minutes = self.s["cleanup_minutes"]
        if not minutes:
            return
        self.recent[message.author.id].append((message.created_at, message.channel.id, message.id))
        self._seen += 1
        if self._seen % 500 == 0:                    # now and then, forget members who have gone quiet
            cutoff = discord.utils.utcnow() - timedelta(minutes=minutes)
            for uid in [u for u, q in self.recent.items() if not q or q[-1][0] < cutoff]:
                del self.recent[uid]

    # ── the trap ──

    async def on_message(self, message: discord.Message) -> None:
        if message.guild is None or message.guild.id != self.guild_id or message.webhook_id:
            return
        member = message.author
        if not isinstance(member, discord.Member) or self.exempt(member):
            return
        if self.s["enabled"] and self._in_trap(message.channel):
            await self.catch(member, message)
        else:
            self._remember(message)

    async def catch(self, member: discord.Member, message: discord.Message) -> None:
        guild, channel = member.guild, message.channel
        if member.id in self.busy:                   # a second message while the first is being handled
            await self._delete(message)
            return
        self.busy.add(member.id)
        try:
            action = self.s["action"] if self.s["action"] in ACTION_WORDS else "kick"
            said = (message.content or "").strip()
            files = len(message.attachments)
            await self._delete(message)
            dm = await self._dm(member, guild, channel, action) if self.s["dm"] else None
            problem = await self._remove(member, action, f"Honeypot: posted in #{getattr(channel, 'name', channel.id)}")
            cleaned = await self._cleanup(guild, member.id) if not problem else 0

            if problem:
                card = ui_v2.err_card("Honeypot: couldn't remove a member",
                                      f"{member.mention} (`{member.id}`) posted in {channel.mention}, "
                                      f"but I couldn't {ACTION_WORDS[action][1].lower()} them: {problem}")
                log.warning("couldn't %s %s (%s): %s", action, member, member.id, problem)
            else:
                self.update(caught=self.s["caught"] + 1)
                card = ui_v2.warn_card(f"Honeypot: member {ACTION_WORDS[action][0]}",
                                       f"{member.mention} (`{member.id}`) posted in {channel.mention}.")
                log.info("%s %s (%s) for posting in the honeypot; dm=%s, cleaned=%s", action, member, member.id, dm, cleaned)
            card.add_field(name="Account made", value=discord.utils.format_dt(member.created_at, "R"), inline=True)
            if member.joined_at:
                card.add_field(name="Joined", value=discord.utils.format_dt(member.joined_at, "R"), inline=True)
            # In a code block: scam links aren't clickable for staff reading the alert, and mentions don't ping
            shown = ("```\n" + said.replace("`", "'")[:300] + "\n```") if said else "(no text)"
            if files:
                shown += f"\n-# plus {files} attachment{'s' if files != 1 else ''}"
            card.add_field(name="What they sent", value=shown, inline=False)
            if dm is not None:
                card.add_field(name="DM", value="delivered" if dm else "couldn't be delivered (their DMs are closed)", inline=True)
            if cleaned:
                card.add_field(name="Other messages removed", value=str(cleaned), inline=True)
            await self.alert(guild, card)
        finally:
            self.busy.discard(member.id)

    async def _delete(self, message: discord.Message) -> bool:
        try:
            await message.delete()
            return True
        except discord.HTTPException as ex:
            log.warning("couldn't delete the trap message %s: %s", message.id, ex)
            return False

    def dm_card(self, guild: discord.Guild, channel, action: str) -> ui_v2.Card:
        i = ui_v2.icon
        done = ACTION_WORDS.get(action, ACTION_WORDS["kick"])[0]
        card = ui_v2.warn_card(
            f"You were {done} from {guild.name}",
            f"{i('hash')}You sent a message in **#{getattr(channel, 'name', 'the trap channel')}**.\n"
            f"That channel is a trap: nothing is ever meant to be posted there, so anything that posts in it is "
            f"treated as a spam bot or a hacked account and removed automatically.")
        card.add_text(f"{i('lock')}**If that wasn't you, your account has probably been taken over**\n"
                      f"{i('arrow')}Change your Discord password\n"
                      f"{i('arrow')}Turn on two-factor authentication\n"
                      f"{i('arrow')}Remove apps you don't recognise under User Settings > Authorized Apps")
        if action != "ban":
            invite = (self.s["invite"] or "").strip()
            card.add_text(f"{i('link')}Once your account is safe you can rejoin: {invite}" if invite
                          else f"{i('ok')}Once your account is safe you are welcome to rejoin.")
        return card

    async def _dm(self, member: discord.Member, guild: discord.Guild, channel, action: str) -> bool:
        try:
            await member.send(view=ui_v2.layout(self.dm_card(guild, channel, action)), allowed_mentions=ui_v2.NO_PINGS)
            return True
        except discord.HTTPException as ex:          # DMs closed, or they blocked the bot
            log.info("couldn't DM %s: %s", member.id, ex)
            return False

    async def _remove(self, member: discord.Member, action: str, reason: str) -> Optional[str]:
        """Kick, soft-ban or ban. Returns None when done, or what went wrong."""
        guild = member.guild
        me = guild.me
        if member.id == guild.owner_id:
            return "they own the server."
        if me is not None and member.top_role >= me.top_role:
            return "their highest role is above mine. Move my role higher in Server Settings > Roles."
        try:
            if action == "kick":
                await member.kick(reason=reason)
            else:
                seconds = min(604800, max(60, self.s["cleanup_minutes"] * 60))
                await guild.ban(member, reason=reason, delete_message_seconds=seconds)
                if action == "softban":
                    await guild.unban(member, reason="Honeypot: soft-ban (kick that also clears their messages)")
            return None
        except discord.Forbidden:
            need = "Kick Members" if action == "kick" else "Ban Members"
            return f"I don't have the **{need}** permission."
        except discord.HTTPException as ex:
            return f"Discord refused ({ex.status})."

    async def _cleanup(self, guild: discord.Guild, user_id: int) -> int:
        """Delete what they posted in other channels in the last few minutes. Returns how many went."""
        minutes = self.s["cleanup_minutes"]
        entries = self.recent.pop(user_id, None)
        if not minutes or not entries:
            return 0
        cutoff = discord.utils.utcnow() - timedelta(minutes=minutes)
        by_channel = defaultdict(list)
        for when, cid, mid in entries:
            if when >= cutoff:
                by_channel[cid].append(mid)
        gone = 0
        for cid, ids in by_channel.items():
            ch = guild.get_channel_or_thread(cid)
            if ch is None:
                continue
            try:
                if len(ids) == 1:
                    await ch.get_partial_message(ids[0]).delete()
                else:
                    await ch.delete_messages([discord.Object(id=i) for i in ids], reason="Honeypot clean-up")
                gone += len(ids)
            except discord.HTTPException as ex:
                log.warning("couldn't clean up in %s: %s", cid, ex)
        return gone

    # ── setting it up ──

    def notice(self) -> dict:
        tickets = 0
        if self.ticket_channel_id is not None:
            try:
                tickets = int(self.ticket_channel_id() or 0)
            except Exception:                        # the bot's database isn't open yet
                tickets = 0
        action = self.s["action"] if self.s["action"] in ACTION_WORDS else "kick"
        return notice_payload(action, bool(self.s["dm"]), tickets, self.config.get("brand_name") or "Void")

    async def _rest(self, method: str, path: str, payload: dict) -> Optional[dict]:
        """POST or PATCH the notice (raw components; the banner picture goes up with it)."""
        url = f"https://discord.com/api/v10{path}"
        token = self.config.get("token", "")
        files = panel_banners.files_in(payload)
        if files:
            return await panel_banners.send(method, url, token, dict(payload), files)
        body = dict(payload)
        if method == "PATCH":
            body["attachments"] = []                 # drops a banner the notice had, if its picture is gone
        async with aiohttp.ClientSession() as session:
            async with session.request(method, url, json=body, headers={"Authorization": f"Bot {token}"}) as resp:
                if resp.status not in (200, 201):
                    log.warning("notice %s failed %s: %s", method, resp.status, (await resp.text())[:300])
                    return None
                return await resp.json()

    async def refresh_notice(self, guild: Optional[discord.Guild] = None) -> bool:
        """Redraw the notice where it is; post it again if it was deleted."""
        guild = guild or self.bot.get_guild(self.guild_id)
        ch = guild.get_channel(self.s["channel_id"]) if guild and self.s["channel_id"] else None
        if ch is None:
            return False
        mid = self.s["panel_message_id"]
        if mid:
            try:
                await ch.fetch_message(mid)
            except discord.NotFound:
                mid = 0
            except discord.HTTPException as ex:
                log.warning("couldn't read the notice: %s", ex)
                return False
        if mid:
            return await self._rest("PATCH", f"/channels/{ch.id}/messages/{mid}", self.notice()) is not None
        data = await self._rest("POST", f"/channels/{ch.id}/messages", self.notice())
        if data is None:
            return False
        self.update(panel_message_id=int(data["id"]))
        return True

    async def on_ready(self) -> None:
        if self._drawn:                              # on_ready also fires on reconnects
            return
        self._drawn = True
        for _ in range(60):                          # the bot loads its icons in its own on_ready
            if ui_v2.has_icon("warn"):
                break
            await asyncio.sleep(1)
        try:
            if await self.refresh_notice():
                log.info("notice redrawn in %s", self.s["channel_id"])
        except Exception:
            log.exception("couldn't redraw the notice")

    async def install(self, guild: discord.Guild, channel: Optional[discord.TextChannel] = None) -> discord.TextChannel:
        """Make (or adopt) the trap channel, post the notice in it and remember both."""
        if channel is None:
            channel = await guild.create_text_channel(
                CHANNEL_NAME, topic=CHANNEL_TOPIC, position=0, reason="Honeypot channel",
                overwrites={guild.default_role: everyone_overwrite()})
        else:
            await channel.set_permissions(guild.default_role, overwrite=everyone_overwrite(), reason="Honeypot channel")
        if self.s["channel_id"] != channel.id:
            old_ch = guild.get_channel(self.s["channel_id"]) if self.s["channel_id"] else None
            if old_ch is not None and self.s["panel_message_id"]:   # the notice in the channel that was the trap
                try:
                    await old_ch.get_partial_message(self.s["panel_message_id"]).delete()
                except discord.HTTPException:
                    pass
            self.update(channel_id=channel.id, panel_message_id=0)
        if not await self.refresh_notice(guild):
            raise discord.ClientException("couldn't post the notice")
        log.info("honeypot channel is #%s (%s)", channel.name, channel.id)
        return channel

    def status_card(self, guild: discord.Guild) -> ui_v2.Card:
        s = self.s
        ch = guild.get_channel(s["channel_id"]) if s["channel_id"] else None
        if ch is None:
            card = ui_v2.warn_card("Honeypot isn't set up", "Make the trap channel with `/honeypot setup`.")
        elif not s["enabled"]:
            card = ui_v2.warn_card("Honeypot is off", "Turn it on with `/honeypot settings enabled:True`.")
        else:
            card = ui_v2.ok_card("Honeypot is on", f"Anyone who posts in {ch.mention} is removed.")
        action = s["action"] if s["action"] in ACTION_WORDS else "kick"
        card.add_field(name="Action", value=ACTION_WORDS[action][1], inline=True)
        card.add_field(name="DM first", value="yes" if s["dm"] else "no", inline=True)
        card.add_field(name="Caught so far", value=str(s["caught"]), inline=True)
        card.add_field(name="Clean-up", value=f"their messages from the last {s['cleanup_minutes']} min are deleted"
                       if s["cleanup_minutes"] else "off", inline=False)
        card.add_field(name="Invite in the DM", value=s["invite"] or "none: set one with `/honeypot settings invite:`", inline=False)
        log_ch = self.log_channel(guild)
        card.add_field(name="Alerts", value=log_ch.mention if log_ch else
                       "**nowhere**: set one with `/honeypot settings log_channel:`", inline=False)
        me = guild.me
        if me is not None:
            p = me.guild_permissions
            missing = [name for ok, name in ((p.kick_members, "Kick Members"), (p.manage_messages, "Manage Messages"),
                                            (p.ban_members or action == "kick", "Ban Members")) if not ok]
            if missing:
                card.add_text(f"{ui_v2.icon('warn')}**I'm missing permissions:** {', '.join(missing)}.")
        return card


_hp: Optional[Honeypot] = None

honeypot_group = app_commands.Group(name="honeypot", description="Trap channel that removes spam bots and hacked accounts")


async def _deny(interaction: discord.Interaction, who: str) -> None:
    await ui_v2.reply(interaction, ui_v2.err_card("No Permission", f"{who} only."))


@honeypot_group.command(name="status", description="What the honeypot is set to and how many it has caught")
async def hp_status(interaction: discord.Interaction):
    if not _hp.is_staff(interaction):
        return await _deny(interaction, "Staff")
    await ui_v2.reply(interaction, _hp.status_card(interaction.guild))


@honeypot_group.command(name="setup", description="Make the trap channel (or turn a channel into it) and post the notice (admins)")
@app_commands.describe(channel="Use this channel as the trap. Leave empty to make a new one at the top of the server.")
async def hp_setup(interaction: discord.Interaction, channel: Optional[discord.TextChannel] = None):
    if not _hp.is_admin(interaction):
        return await _deny(interaction, "Admins")
    await interaction.response.defer(ephemeral=True)
    try:
        ch = await _hp.install(interaction.guild, channel)
    except discord.Forbidden:
        return await ui_v2.reply(interaction, ui_v2.err_card(
            "Couldn't set it up", "I need **Manage Channels** to make the channel and **Send Messages** in it."))
    except discord.HTTPException as ex:
        return await ui_v2.reply(interaction, ui_v2.err_card("Couldn't set it up", f"Discord refused ({ex.status})."))
    except discord.ClientException:
        return await ui_v2.reply(interaction, ui_v2.err_card(
            "Couldn't post the notice", "The channel is set, but I couldn't post in it. Check my permissions there."))
    log.info("set up by %s (%s)", interaction.user, interaction.user.id)
    await ui_v2.reply(interaction, ui_v2.ok_card("Honeypot ready", f"{ch.mention} is the trap. Anyone who posts there is removed."))


@honeypot_group.command(name="settings", description="Change honeypot settings (admins)")
@app_commands.describe(
    enabled="Honeypot on or off",
    action="What happens to whoever posts in the trap",
    dm="Send them a DM saying why, before they are removed",
    cleanup_minutes="Also delete what they posted elsewhere in this many minutes (0 = off)",
    log_channel="Where alerts go",
    invite="Invite link put in the DM so a real person can rejoin (type none to clear it)",
)
@app_commands.choices(action=[app_commands.Choice(name="Kick", value="kick"),
                              app_commands.Choice(name="Soft-ban (kick and clear their last messages)", value="softban"),
                              app_commands.Choice(name="Ban", value="ban")])
async def hp_settings(
    interaction: discord.Interaction,
    enabled: Optional[bool] = None,
    action: Optional[str] = None,
    dm: Optional[bool] = None,
    cleanup_minutes: Optional[app_commands.Range[int, 0, 60]] = None,
    log_channel: Optional[discord.TextChannel] = None,
    invite: Optional[str] = None,
):
    if not _hp.is_admin(interaction):
        return await _deny(interaction, "Admins")
    if invite is not None:
        invite = invite.strip()
        if invite.lower() in ("none", "off", "clear", "-"):
            invite = ""
        elif not invite.startswith(("https://discord.gg/", "https://discord.com/invite/")):
            return await ui_v2.reply(interaction, ui_v2.err_card(
                "That isn't an invite link", "It should start with `https://discord.gg/`."))
    given = {
        "enabled": None if enabled is None else int(enabled), "action": action, "dm": None if dm is None else int(dm),
        "cleanup_minutes": cleanup_minutes, "log_channel_id": log_channel.id if log_channel else None, "invite": invite,
    }
    changes = {k: v for k, v in given.items() if v is not None}
    if changes:
        await interaction.response.defer(ephemeral=True)
        _hp.update(**changes)
        log.info("settings changed by %s (%s): %s", interaction.user, interaction.user.id, changes)
        if "action" in changes or "dm" in changes:   # the notice says what happens
            await _hp.refresh_notice(interaction.guild)
    card = _hp.status_card(interaction.guild)
    card.set_footer(text=f"Changed: {', '.join(changes)}" if changes else "Nothing changed. Pick an option to change it.")
    await ui_v2.reply(interaction, card)


def setup(bot: discord.Client, tree: app_commands.CommandTree, *, guild: Optional[discord.abc.Snowflake] = None,
          config: dict, is_staff: Callable[[discord.Interaction], bool],
          is_admin: Callable[[discord.Interaction], bool], db_path: str,
          ticket_channel_id: Optional[Callable[[], int]] = None) -> Honeypot:
    """Add /honeypot and the message listener (before the tree is synced)."""
    global _hp
    _hp = Honeypot(bot, config, db_path, is_staff, is_admin, ticket_channel_id)
    tree.add_command(honeypot_group, guild=guild)
    bot.add_listener(_hp.on_message, "on_message")
    bot.add_listener(_hp.on_ready, "on_ready")
    log.info("/honeypot ready (%s; settings in %s)",
             f"trap channel {_hp.s['channel_id']}" if _hp.s["channel_id"] else "no trap channel yet: /honeypot setup", db_path)
    return _hp
