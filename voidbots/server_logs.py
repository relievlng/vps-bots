"""Server logs for the Void bot (added 2026-12-12).

Five logs, each posted to its own channel (`/logs setup` makes them in a staff-only Logs category):
  messages  deleted messages (with their text, if the bot saw them) and edited messages (before / after),
            bulk deletes (the text of the ones it saw comes as a file)
  members   joins (account age), leaves (roles they had), nicknames, roles given/taken, name and avatar changes
  mod       bans, unbans, kicks, timeouts, server mutes/deafens, prunes, bots added (anti-raid alerts go here
            too: it posts in a channel named mod-logs when it has no alert channel of its own)
  server    channels, roles, channel permissions, server settings, invites, webhooks, emojis, stickers
  voice     voice joins, leaves and moves

Who did a moderation action or server change comes from Discord's audit log (needs View Audit Log).
Left out on purpose: anything this bot did itself (ticket channels, verify roles, /roleall, anti-raid kicks
and spam timeouts: those have their own messages), messages by bots, messages in the log channels, and
channel/role reordering. While anti-raid's raid mode is on, joins and leaves aren't logged one by one:
anti-raid posts a summary.
Messages sent before the bot last started aren't in its memory, so a deleted one is logged without its text.
"""

from __future__ import annotations

import asyncio
import io
import logging
import os
import sqlite3
from collections import defaultdict
from datetime import datetime, timedelta
from typing import Callable, Optional

import discord
from discord import app_commands

import ui_v2
import staff_logs   # 2026-12-20: logs go to the staff Discord's MAIN SERVER LOGS

log = logging.getLogger("ServerLogs")

KINDS = {
    "messages": ("message-logs", "Deleted and edited messages"),
    "members":  ("member-logs",  "Joins, leaves, nicknames, roles, names and avatars"),
    "mod":      ("mod-logs",     "Bans, kicks, timeouts, bots added, anti-raid alerts"),
    "server":   ("server-logs",  "Channels, roles, permissions, settings, invites, webhooks"),
    "voice":    ("voice-logs",   "Voice joins, leaves and moves"),
}
CATEGORY_NAME = "Logs"

RED, ORANGE, GREEN, BLUE, GREY = 0xED4245, 0xE67E22, 0x2ECC71, 0x5865F2, 0x99AAB5
PER_MESSAGE = 3          # log cards grouped into one message when they come in bursts
NEW_ACCOUNT_DAYS = 7
SKIP_ATTRS = {"position", "id", "type", "flags", "available_tags", "applied_tags", "default_reaction_emoji",
              "guild", "app_command_permissions", "integration_type"}

A = discord.AuditLogAction


def _cut(text: Optional[str], n: int) -> str:
    text = text or ""
    return text if len(text) <= n else text[: n - 1] + "…"


def _quote(text: Optional[str], n: int = 1000) -> str:
    text = _cut(text, n)
    return "\n".join("> " + line for line in text.splitlines()) if text.strip() else "*(no text)*"


def _who(user_id: Optional[int]) -> str:
    return f"<@{user_id}>" if user_id else "someone"


def _val(v) -> str:
    if v is None:
        return "none"
    if isinstance(v, bool):
        return "yes" if v else "no"
    if isinstance(getattr(v, "mention", None), str):   # roles, channels, threads, members, users
        return v.mention
    if isinstance(v, discord.Colour):
        return str(v)
    if isinstance(v, datetime):
        return discord.utils.format_dt(v, "f")
    if isinstance(v, discord.Asset):
        return f"[image]({v.url})"
    if isinstance(v, discord.Object):
        return f"`{v.id}`"
    if type(v).__module__ == "discord.enums":          # discord.py enum values (VerificationLevel.high, ...)
        return str(getattr(v, "name", v)).replace("_", " ")
    if isinstance(v, (list, tuple, set)):
        return ", ".join(_val(x) for x in v) or "none"
    if isinstance(v, timedelta):
        return f"{int(v.total_seconds())}s"
    return _cut(str(v), 200)


def _perm_names(p: Optional[discord.Permissions]) -> set:
    return {name for name, on in (p or discord.Permissions.none()) if on}


def _nice(name: str) -> str:
    return name.replace("_", " ")


def _diff_lines(entry: discord.AuditLogEntry) -> list:
    """What an audit-log entry changed, one line per setting."""
    before, after = dict(iter(entry.changes.before)), dict(iter(entry.changes.after))
    cat = entry.category
    lines = []
    for k in sorted(set(before) | set(after)):
        if k in SKIP_ATTRS:
            continue
        b, a = before.get(k), after.get(k)
        if isinstance(a, discord.Permissions) or isinstance(b, discord.Permissions):
            added, removed = _perm_names(a) - _perm_names(b), _perm_names(b) - _perm_names(a)
            if cat == discord.AuditLogActionCategory.delete:
                added, removed = set(), set()
            if added:
                lines.append(f"**{_nice(k)}** + {', '.join(sorted(_nice(p) for p in added))}")
            if removed:
                lines.append(f"**{_nice(k)}** − {', '.join(sorted(_nice(p) for p in removed))}")
            continue
        if k == "overwrites":
            lines.append("**permissions** set for specific roles or members")
            continue
        if cat == discord.AuditLogActionCategory.create:
            lines.append(f"**{_nice(k)}:** {_val(a)}")
        elif cat == discord.AuditLogActionCategory.delete:
            lines.append(f"**{_nice(k)}:** {_val(b)}")
        else:
            lines.append(f"**{_nice(k)}:** {_val(b)} → {_val(a)}")
    return lines


def _only_moved(entry: discord.AuditLogEntry) -> bool:
    keys = {k for k, _ in entry.changes.before} | {k for k, _ in entry.changes.after}
    return bool(keys) and keys <= {"position"}


def _target(entry: discord.AuditLogEntry) -> str:
    t = entry.target
    if isinstance(t, discord.Object) or t is None:
        name = getattr(entry.before, "name", None) or getattr(entry.after, "name", None)
        if entry.action in (A.channel_create, A.channel_delete, A.channel_update) and name:
            return f"#{name} (`{getattr(t, 'id', '?')}`)"
        if name:
            return f"**{name}** (`{getattr(t, 'id', '?')}`)"
        if entry.action in (A.kick, A.ban, A.unban, A.member_update, A.member_role_update, A.bot_add):
            return f"<@{t.id}> (`{t.id}`)" if t is not None else "someone"
        return f"`{t.id}`" if t is not None else "-"
    if isinstance(t, (discord.Member, discord.User)):
        return f"{t.mention} `{t}` (`{t.id}`)"
    if isinstance(getattr(t, "code", None), str):      # invites
        return f"`{t.code}`"
    mention = getattr(t, "mention", None)
    return mention or f"**{getattr(t, 'name', t)}**"


# What each audit-log action is called and where it goes. Actions not here aren't logged.
AUDIT = {
    A.kick:               ("mod",    "Member kicked", RED),
    A.ban:                ("mod",    "Member banned", RED),
    A.unban:              ("mod",    "Member unbanned", GREEN),
    A.member_prune:       ("mod",    "Members pruned", RED),
    A.bot_add:            ("mod",    "Bot added", ORANGE),
    A.channel_create:     ("server", "Channel created", GREEN),
    A.channel_delete:     ("server", "Channel deleted", RED),
    A.channel_update:     ("server", "Channel changed", BLUE),
    A.overwrite_create:   ("server", "Channel permissions added", BLUE),
    A.overwrite_update:   ("server", "Channel permissions changed", BLUE),
    A.overwrite_delete:   ("server", "Channel permissions removed", BLUE),
    A.role_create:        ("server", "Role created", GREEN),
    A.role_delete:        ("server", "Role deleted", RED),
    A.role_update:        ("server", "Role changed", BLUE),
    A.guild_update:       ("server", "Server settings changed", ORANGE),
    A.invite_create:      ("server", "Invite created", BLUE),
    A.invite_delete:      ("server", "Invite deleted", GREY),
    A.webhook_create:     ("server", "Webhook created", ORANGE),
    A.webhook_update:     ("server", "Webhook changed", ORANGE),
    A.webhook_delete:     ("server", "Webhook deleted", GREY),
    A.emoji_create:       ("server", "Emoji added", GREEN),
    A.emoji_update:       ("server", "Emoji changed", BLUE),
    A.emoji_delete:       ("server", "Emoji deleted", RED),
    A.sticker_create:     ("server", "Sticker added", GREEN),
    A.sticker_update:     ("server", "Sticker changed", BLUE),
    A.sticker_delete:     ("server", "Sticker deleted", RED),
    A.integration_create: ("server", "Integration added", ORANGE),
    A.integration_delete: ("server", "Integration removed", RED),
}


class ServerLogs:
    def __init__(self, bot: discord.Client, config: dict, db_path: str,
                 raid_active: Optional[Callable[[], bool]] = None):
        self.bot = bot
        self.config = config
        self.db_path = db_path
        self.raid_active = raid_active or (lambda: False)
        self.channels: dict = {}                     # kind -> channel id
        self.pending: dict = defaultdict(list)       # channel id -> cards waiting to go out
        self._flusher: Optional[asyncio.Task] = None
        self._load()

    # ── storage ──

    def _db(self) -> sqlite3.Connection:
        os.makedirs(os.path.dirname(os.path.abspath(self.db_path)), exist_ok=True)
        conn = sqlite3.connect(self.db_path, timeout=10)
        conn.execute("CREATE TABLE IF NOT EXISTS channels (kind TEXT PRIMARY KEY, channel_id INTEGER)")
        return conn

    def _load(self) -> None:
        try:
            with self._db() as conn:
                self.channels = {k: int(c) for k, c in conn.execute("SELECT kind, channel_id FROM channels") if c}
        except sqlite3.Error as ex:
            log.warning("couldn't read %s: %s", self.db_path, ex)

    def set_channel(self, kind: str, channel_id: Optional[int]) -> None:
        if channel_id:
            self.channels[kind] = channel_id
        else:
            self.channels.pop(kind, None)
        try:
            with self._db() as conn:
                if channel_id:
                    conn.execute("INSERT OR REPLACE INTO channels (kind, channel_id) VALUES (?, ?)", (kind, channel_id))
                else:
                    conn.execute("DELETE FROM channels WHERE kind = ?", (kind,))
        except sqlite3.Error as ex:
            log.warning("couldn't save the %s log channel: %s", kind, ex)

    # ── sending ──

    @property
    def guild_id(self) -> int:
        return self.config.get("guild_id", 0)

    def _mine(self, guild_id: Optional[int]) -> bool:
        return bool(guild_id) and guild_id == self.guild_id

    def post(self, kind: str, card: ui_v2.Card) -> None:
        """Queue a card for a log; bursts go out a few cards per message."""
        cid = f"staff:{kind}" if staff_logs.enabled(kind) else self.channels.get(kind)
        if not cid:
            return
        self.pending[cid].append(card)
        if self._flusher is None or self._flusher.done():
            self._flusher = asyncio.create_task(self._flush())

    async def _flush(self) -> None:
        await asyncio.sleep(0.5)          # let a burst gather
        while self.pending:
            for cid in list(self.pending):
                cards = self.pending.pop(cid)
                chunk, rest = cards[:PER_MESSAGE], cards[PER_MESSAGE:]
                if rest:
                    self.pending[cid] = rest
                if isinstance(cid, str):            # staff Discord webhook
                    g = self.bot.get_guild(self.guild_id)
                    await staff_logs.send(cid.split(":", 1)[1], *chunk,
                                          guild_icon=g.icon.url if g and g.icon else None)
                    continue
                ch = self.bot.get_channel(cid)
                if ch is None:
                    continue
                try:
                    await ch.send(view=ui_v2.stack(*chunk), allowed_mentions=ui_v2.NO_PINGS)
                except discord.HTTPException as ex:
                    log.warning("couldn't post in log channel %s: %s", cid, ex)
            if self.pending:
                await asyncio.sleep(1)

    async def post_file(self, kind: str, card: ui_v2.Card, filename: str, data: bytes) -> None:
        if staff_logs.enabled(kind):
            card.add_file(filename)
            g = self.bot.get_guild(self.guild_id)
            await staff_logs.send(kind, card, file=(filename, data), guild_icon=g.icon.url if g and g.icon else None)
            return
        ch = self.bot.get_channel(self.channels.get(kind) or 0)
        if ch is None:
            return
        card.add_file(filename)
        try:
            await ch.send(view=ui_v2.layout(card), file=discord.File(io.BytesIO(data), filename=filename),
                          allowed_mentions=ui_v2.NO_PINGS)
        except discord.HTTPException as ex:
            log.warning("couldn't post a file in log channel %s: %s", ch.id, ex)

    def _is_log_channel(self, channel_id: int) -> bool:
        return channel_id in self.channels.values()

    # ── messages ──

    async def on_raw_message_delete(self, p: discord.RawMessageDeleteEvent) -> None:
        if not self._mine(p.guild_id) or self._is_log_channel(p.channel_id):
            return
        m = p.cached_message
        if m is not None:
            if m.author.bot:
                return
            card = ui_v2.Card("Message deleted", f"Sent by {m.author.mention} in {m.channel.mention}, "
                              f"{discord.utils.format_dt(m.created_at, 'R')}", color=RED, icon="trash")
            card.add_text(_quote(m.content))
            if m.attachments:
                card.add_text("**Attachments:** " + ", ".join(f"`{a.filename}`" for a in m.attachments))
            if m.stickers:
                card.add_text("**Stickers:** " + ", ".join(s.name for s in m.stickers))
            card.set_footer(text=f"User {m.author.id} • Message {m.id}")
        else:
            card = ui_v2.Card("Message deleted", f"In <#{p.channel_id}>. It was sent before I last started, "
                              "so I don't have its text or author.", color=RED, icon="trash")
            card.set_footer(text=f"Message {p.message_id}")
        self.post("messages", card)

    async def on_raw_bulk_message_delete(self, p: discord.RawBulkMessageDeleteEvent) -> None:
        if not self._mine(p.guild_id) or self._is_log_channel(p.channel_id):
            return
        seen = sorted(p.cached_messages, key=lambda m: m.created_at)
        card = ui_v2.Card(f"{len(p.message_ids)} messages bulk-deleted", f"In <#{p.channel_id}>.", color=RED, icon="trash")
        if not seen:
            card.add_text("None of them were in my memory, so I don't have their text.")
            self.post("messages", card)
            return
        if len(seen) < len(p.message_ids):
            card.add_text(f"I had the text of {len(seen)} of them: it's in the file.")
        lines = [f"[{m.created_at:%Y-%m-%d %H:%M:%S} UTC] {m.author} ({m.author.id}): {m.content}"
                 + (f"  [attachments: {', '.join(a.filename for a in m.attachments)}]" if m.attachments else "")
                 for m in seen]
        await self.post_file("messages", card, "deleted-messages.txt", "\n".join(lines).encode("utf-8"))

    async def on_message_edit(self, before: discord.Message, after: discord.Message) -> None:
        if (before.guild is None or not self._mine(before.guild.id) or before.author.bot
                or before.content == after.content or self._is_log_channel(before.channel.id)):
            return
        card = ui_v2.Card("Message edited", f"By {after.author.mention} in {after.channel.mention}. "
                          f"[Jump to it]({after.jump_url})", color=ORANGE, icon="edit")
        card.add_field(name="Before", value=_quote(before.content, 900))
        card.add_field(name="After", value=_quote(after.content, 900))
        card.set_footer(text=f"User {after.author.id} • Message {after.id}")
        self.post("messages", card)

    # ── members ──

    async def on_member_join(self, member: discord.Member) -> None:
        if not self._mine(member.guild.id) or self.raid_active():
            return
        age = discord.utils.utcnow() - member.created_at
        card = ui_v2.Card("Bot joined" if member.bot else "Member joined",
                          f"{member.mention} `{member}` (`{member.id}`)", color=GREEN, icon="plus")
        card.set_thumbnail(url=member.display_avatar.url)
        card.add_field(name="Account made", value=discord.utils.format_dt(member.created_at, "R"), inline=True)
        card.add_field(name="Members", value=f"{member.guild.member_count:,}", inline=True)
        if age < timedelta(days=NEW_ACCOUNT_DAYS) and not member.bot:
            card.add_text(f"{ui_v2.icon('warn')}**New account** (under {NEW_ACCOUNT_DAYS} days old)")
        self.post("members", card)

    async def on_member_remove(self, member: discord.Member) -> None:
        if not self._mine(member.guild.id) or self.raid_active():
            return
        card = ui_v2.Card("Member left", f"{member.mention} `{member}` (`{member.id}`)", color=GREY, icon="logout")
        card.set_thumbnail(url=member.display_avatar.url)
        if member.joined_at:
            card.add_field(name="Joined", value=discord.utils.format_dt(member.joined_at, "R"), inline=True)
        card.add_field(name="Members", value=f"{member.guild.member_count:,}", inline=True)
        roles = [r.mention for r in reversed(member.roles) if not r.is_default()]
        if roles:
            card.add_field(name="Roles", value=_cut(" ".join(roles), 900))
        self.post("members", card)

    async def on_user_update(self, before: discord.User, after: discord.User) -> None:
        guild = self.bot.get_guild(self.guild_id)
        if guild is None or guild.get_member(after.id) is None or after.bot:
            return
        changes = []
        if before.name != after.name:
            changes.append(f"**Username:** `{before.name}` → `{after.name}`")
        if before.global_name != after.global_name:
            changes.append(f"**Display name:** {_val(before.global_name)} → {_val(after.global_name)}")
        avatar = before.avatar != after.avatar
        if avatar:
            changes.append("**Avatar** changed")
        if not changes:
            return
        card = ui_v2.Card("Profile changed", f"{after.mention} (`{after.id}`)", color=BLUE, icon="user")
        card.add_text("\n".join(changes))
        if avatar:
            card.set_thumbnail(url=after.display_avatar.url)
        self.post("members", card)

    # ── voice ──

    async def on_voice_state_update(self, member: discord.Member, before: discord.VoiceState,
                                    after: discord.VoiceState) -> None:
        if not self._mine(member.guild.id) or before.channel == after.channel:
            return
        if before.channel is None:
            card = ui_v2.Card("Joined voice", f"{member.mention} joined {after.channel.mention}", color=GREEN, icon="mic")
        elif after.channel is None:
            card = ui_v2.Card("Left voice", f"{member.mention} left {before.channel.mention}", color=GREY, icon="mic")
        else:
            card = ui_v2.Card("Moved voice", f"{member.mention}: {before.channel.mention} → {after.channel.mention}",
                              color=BLUE, icon="mic")
        card.set_footer(text=f"User {member.id}")
        self.post("voice", card)

    # ── audit log: who did what ──

    async def on_audit_log_entry_create(self, entry: discord.AuditLogEntry) -> None:
        if not self._mine(entry.guild.id):
            return
        if self.bot.user is not None and entry.user_id == self.bot.user.id:
            return                                    # this bot's own actions have their own messages
        try:
            card_kind = self._audit_card(entry)
        except Exception:
            log.exception("couldn't read audit-log entry %s (%s)", entry.id, entry.action)
            return
        if card_kind:
            card, kind = card_kind
            self.post(kind, card)

    def _audit_card(self, entry: discord.AuditLogEntry):
        by, reason = _who(entry.user_id), entry.reason

        if entry.action == A.member_role_update:
            added = [r for r in (getattr(entry.after, "roles", None) or [])]
            removed = [r for r in (getattr(entry.before, "roles", None) or [])]
            card = ui_v2.Card("Roles changed", f"{_target(entry)}, by {by}", color=BLUE, icon="shield")
            if added:
                card.add_field(name="Given", value=_val(added), inline=True)
            if removed:
                card.add_field(name="Taken", value=_val(removed), inline=True)
            return self._with_reason(card, reason), "members"

        if entry.action == A.member_update:
            before, after = dict(iter(entry.changes.before)), dict(iter(entry.changes.after))
            if "timed_out_until" in before or "timed_out_until" in after:
                until = after.get("timed_out_until")
                if until:
                    card = ui_v2.Card("Member timed out", f"{_target(entry)}, by {by}", color=ORANGE, icon="clock")
                    card.add_field(name="Until", value=f"{discord.utils.format_dt(until, 'f')} "
                                                       f"({discord.utils.format_dt(until, 'R')})")
                else:
                    card = ui_v2.Card("Timeout removed", f"{_target(entry)}, by {by}", color=GREEN, icon="clock")
                return self._with_reason(card, reason), "mod"
            if "nick" in before or "nick" in after:
                self_change = entry.target is not None and entry.user_id == entry.target.id
                card = ui_v2.Card("Nickname changed", _target(entry) + ("" if self_change else f", by {by}"),
                                  color=BLUE, icon="user")
                card.add_text(f"{_val(before.get('nick'))} → {_val(after.get('nick'))}")
                return card, "members"
            if "mute" in after or "deaf" in after:
                what = []
                if "mute" in after:
                    what.append("server muted" if after["mute"] else "server unmuted")
                if "deaf" in after:
                    what.append("server deafened" if after["deaf"] else "server undeafened")
                card = ui_v2.Card("Voice moderation", f"{_target(entry)} {' and '.join(what)}, by {by}",
                                  color=ORANGE, icon="mic")
                return self._with_reason(card, reason), "mod"
            return None

        spec = AUDIT.get(entry.action)
        if spec is None:
            return None
        kind, title, color = spec
        if entry.action in (A.channel_update, A.role_update) and _only_moved(entry):
            return None                                   # reordering channels/roles: one entry per item moved
        card = ui_v2.Card(title, f"{_target(entry)}, by {by}", color=color, icon="info")

        if entry.action in (A.overwrite_create, A.overwrite_update, A.overwrite_delete):
            card.add_text(f"**For:** {_val(entry.extra)}")
        elif entry.action == A.member_prune and entry.extra is not None:
            card.add_text(f"**Removed:** {entry.extra.members_removed} members inactive for "
                          f"{entry.extra.delete_member_days} days")
        elif entry.action == A.bot_add:
            card.description = f"{_target(entry)}, added by {by}"
        elif entry.action in (A.kick, A.ban, A.unban):
            card.description = f"{_target(entry)}, by {by}"

        lines = _diff_lines(entry)
        if lines:
            card.add_text(_cut("\n".join(lines), 1500))
        return self._with_reason(card, reason), kind

    @staticmethod
    def _with_reason(card: ui_v2.Card, reason: Optional[str]) -> ui_v2.Card:
        if reason:
            card.add_field(name="Reason", value=_cut(reason, 500))
        return card

    # ── /logs setup ──

    async def make_channels(self, guild: discord.Guild) -> list:
        """A staff-only Logs category with one channel per log. Reuses channels that already have the names."""
        ow = {guild.default_role: discord.PermissionOverwrite(view_channel=False)}
        c = self.config
        for rid in {c.get("staff_role_id", 0), c.get("admin_role_id", 0), *(c.get("owner_role_ids") or ())} - {0}:
            role = guild.get_role(rid)
            if role is not None:
                ow[role] = discord.PermissionOverwrite(view_channel=True, read_message_history=True, send_messages=False)
        if guild.me is not None:
            ow[guild.me] = discord.PermissionOverwrite(view_channel=True, send_messages=True, embed_links=True,
                                                       attach_files=True, read_message_history=True)
        cat = discord.utils.find(lambda x: x.name.lower() == CATEGORY_NAME.lower(), guild.categories)
        if cat is None:
            cat = await guild.create_category(CATEGORY_NAME, overwrites=ow, reason="Server logs (/logs setup)")
        made = []
        for kind, (name, topic) in KINDS.items():
            ch = discord.utils.get(guild.text_channels, name=name)
            new = ch is None
            if new:
                ch = await guild.create_text_channel(name, category=cat, overwrites=ow, topic=topic,
                                                     reason="Server logs (/logs setup)")
            self.set_channel(kind, ch.id)
            made.append((kind, ch, new))
        return made

    def status_card(self, guild: discord.Guild) -> ui_v2.Card:
        card = ui_v2.info_card("Server logs")
        for kind, (name, what) in KINDS.items():
            ch = guild.get_channel(self.channels.get(kind) or 0)
            card.add_field(name=kind.capitalize(), value=f"{ch.mention if ch else '**off**'}: {what}")
        if not self.channels:
            card.add_text("Nothing is logged yet. Run `/logs setup` to make the log channels.")
        return card


_sl: Optional[ServerLogs] = None
_perm: dict = {}

logs_group = app_commands.Group(name="logs", description="Server logs: messages, members, moderation, server, voice")
_KIND_CHOICES = [app_commands.Choice(name=f"{k.capitalize()}: {what}", value=k) for k, (_, what) in KINDS.items()]


@logs_group.command(name="setup", description="Make a staff-only Logs category with a channel for each log (admins)")
async def logs_setup(interaction: discord.Interaction):
    if not _perm["is_admin"](interaction):
        return await ui_v2.reply(interaction, ui_v2.err_card("No Permission", "Admins only."))
    await interaction.response.defer(ephemeral=True)
    try:
        made = await _sl.make_channels(interaction.guild)
    except discord.Forbidden:
        return await ui_v2.reply(interaction, ui_v2.err_card("Can't Make Channels", "I need **Manage Channels**."))
    log.info("/logs setup by %s (%s)", interaction.user, interaction.user.id)
    card = ui_v2.ok_card("Logs set up", "Only the staff, admin and owner roles can see these channels.")
    card.add_text("\n".join(f"**{k.capitalize()}:** {ch.mention}{'' if new else ' (already there)'}" for k, ch, new in made))
    card.add_text("Anti-raid alerts go to the mod log too, unless `/antiraid settings log_channel` says otherwise.")
    await ui_v2.reply(interaction, card)


@logs_group.command(name="set", description="Choose the channel for one log, or turn that log off (admins)")
@app_commands.describe(log_type="Which log", channel="Where it goes (leave out to turn this log off)")
@app_commands.choices(log_type=_KIND_CHOICES)
async def logs_set(interaction: discord.Interaction, log_type: str, channel: Optional[discord.TextChannel] = None):
    if not _perm["is_admin"](interaction):
        return await ui_v2.reply(interaction, ui_v2.err_card("No Permission", "Admins only."))
    _sl.set_channel(log_type, channel.id if channel else None)
    log.info("/logs set %s -> %s by %s", log_type, channel.id if channel else "off", interaction.user.id)
    await ui_v2.reply(interaction, _sl.status_card(interaction.guild))


@logs_group.command(name="status", description="Where each log goes")
async def logs_status(interaction: discord.Interaction):
    if not _perm["is_staff"](interaction):
        return await ui_v2.reply(interaction, ui_v2.err_card("No Permission", "Staff only."))
    await ui_v2.reply(interaction, _sl.status_card(interaction.guild))


def setup(bot: discord.Client, tree: app_commands.CommandTree, *, guild: Optional[discord.abc.Snowflake] = None,
          config: dict, is_staff: Callable[[discord.Interaction], bool], is_admin: Callable[[discord.Interaction], bool],
          db_path: str, raid_active: Optional[Callable[[], bool]] = None) -> ServerLogs:
    """Add /logs and the event listeners (before the tree is synced)."""
    global _sl
    _sl = ServerLogs(bot, config, db_path, raid_active)
    _perm.update(is_staff=is_staff, is_admin=is_admin)
    tree.add_command(logs_group, guild=guild)
    for name in ("on_raw_message_delete", "on_raw_bulk_message_delete", "on_message_edit", "on_member_join",
                 "on_member_remove", "on_user_update", "on_voice_state_update", "on_audit_log_entry_create"):
        bot.add_listener(getattr(_sl, name), name)
    if not bot.intents.message_content:
        log.warning("message content intent is off: deleted and edited messages will be logged without their text")
    log.info("/logs ready (%s)", ", ".join(f"{k} -> {v}" for k, v in _sl.channels.items()) or "no log channels yet")
    return _sl
