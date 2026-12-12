"""Anti-spam, anti-raid and the on-join trust check, plus /trust and /raidmode.

Anti-spam watches every message from members without Manage Messages: floods, the same message over and over (in
any channels), mass mentions, invites to other servers, and links from accounts that only just joined. It deletes
the spam and then deletes / warns / times out / kicks / bans, as the server chose.

Anti-raid counts joins. When raid_threshold accounts join within RAID_WINDOW seconds, raid mode starts for
raid_minutes: staff are alerted, and (if the server chose kick or ban) the raid accounts and anyone else who joins
during raid mode are removed, optionally only accounts younger than raid_account_days. Invites can be paused for
the same time (Discord's own "pause invites"). Admins can start or end raid mode with /raidmode or on the website.

Everything that's done is posted to the security log channel (or the mod log if there isn't one) and recorded in
member_events, which feeds trust scores.
"""
import logging
import re
import time
from collections import defaultdict, deque
from datetime import timedelta

import discord
from discord import app_commands
from discord.ext import commands, tasks

from cogs.moderation import apply_warn_punishment, try_dm
from cogs.security import record
from database.db import db
from utils import icons, plans, trust
from utils.ui import card, notice

log = logging.getLogger("protection")

NO_PINGS = discord.AllowedMentions.none()
SETTINGS_SECONDS = 30      # how long a server's settings are cached for anti-spam (every message reads them)
FLOOD_WINDOW = 5           # seconds: spam_rate messages within this
DUP_WINDOW = 30            # seconds: spam_duplicates copies within this
SPAM_COOLDOWN = 20         # seconds: don't punish the same member twice for one burst
RAID_WINDOW = 60           # seconds: raid_threshold joins within this
INVITE_RE = re.compile(r"(?:https?://)?(?:www\.)?(?:discord(?:app)?\.com/invite|discord\.gg)/([a-z0-9-]+)", re.I)
LINK_RE = re.compile(r"https?://\S+|(?:www\.)?[a-z0-9-]+\.(?:com|net|org|gg|io|xyz|ru|link|site|shop|app)/\S*", re.I)
SPAM_VERB = {"delete": "had their messages removed", "warn": "was warned", "timeout": "was timed out",
             "kick": "was kicked", "ban": "was banned"}
RAID_ACTIONS = {"alert": "Alert staff only", "kick": "Kick the raid accounts", "ban": "Ban the raid accounts"}


def _norm(text: str) -> str:
    return " ".join(text.lower().split())


class Protection(commands.Cog):
    def __init__(self, bot: commands.Bot):
        self.bot = bot
        self._settings: dict[int, tuple[float, dict | None]] = {}
        # (guild, user) -> recent messages: (time, channel id, message id, normalized text)
        self.recent: dict[tuple[int, int], deque] = defaultdict(lambda: deque(maxlen=40))
        self.punished: dict[tuple[int, int], float] = {}
        self.joins: dict[int, deque] = defaultdict(lambda: deque(maxlen=500))
        self.raid_until: dict[int, float] = {}
        self.raid_removed: dict[int, int] = defaultdict(int)
        self.raid_paused: set[int] = set()
        self.raid_armed: set[int] = set()     # raid mode with anti-raid on (gets an "ended" message)
        self.housekeeping.start()

    def cog_unload(self):
        self.housekeeping.cancel()

    # ─── Helpers ───────────────────────────────────────────────────────────
    async def settings(self, guild_id: int, fresh: bool = False) -> dict | None:
        hit = self._settings.get(guild_id)
        if hit and not fresh and time.monotonic() - hit[0] < SETTINGS_SECONDS:
            return hit[1]
        s = await db.get_guild(guild_id)
        self._settings[guild_id] = (time.monotonic(), s)
        return s

    async def post(self, guild: discord.Guild, s: dict | None, view: discord.ui.LayoutView):
        s = s or {}
        channel = guild.get_channel(s.get("security_log_channel") or 0) or guild.get_channel(s.get("mod_log_channel") or 0)
        if not channel:
            return
        try:
            await channel.send(view=view, allowed_mentions=NO_PINGS)
        except discord.HTTPException:
            pass

    @staticmethod
    def _can_remove(member: discord.Member, ban: bool) -> bool:
        me = member.guild.me
        perms = me.guild_permissions
        return (perms.ban_members if ban else perms.kick_members) and member.top_role < me.top_role \
            and member != member.guild.owner

    def raid_active(self, guild_id: int) -> bool:
        return self.raid_until.get(guild_id, 0) > time.time()

    @tasks.loop(seconds=20)
    async def housekeeping(self):
        now = time.time()
        for gid, until in list(self.raid_until.items()):
            if until <= now:
                guild = self.bot.get_guild(gid)
                if guild:
                    await self.end_raid(guild)
                else:
                    self.raid_until.pop(gid, None)
        mono = time.monotonic()
        for key, q in list(self.recent.items()):
            if not q or mono - q[-1][0] > DUP_WINDOW:
                self.recent.pop(key, None)
        for key, t in list(self.punished.items()):
            if mono - t > SPAM_COOLDOWN:
                self.punished.pop(key, None)

    @housekeeping.before_loop
    async def _wait(self):
        await self.bot.wait_until_ready()

    # ─── Anti-spam ─────────────────────────────────────────────────────────
    @commands.Cog.listener()
    async def on_message(self, message: discord.Message):
        if not message.guild or message.author.bot or not isinstance(message.author, discord.Member):
            return
        s = await self.settings(message.guild.id)
        if not s or not s["spam_enabled"]:
            return
        member = message.author
        p = member.guild_permissions
        if p.administrator or p.manage_messages or p.manage_guild:
            return
        if s["spam_ignore_role"] and member.get_role(s["spam_ignore_role"]):
            return
        if not await plans.has(message.guild.id, "anti_spam"):
            return

        now = time.monotonic()
        key = (message.guild.id, member.id)
        q = self.recent[key]
        text = _norm(message.content)
        q.append((now, message.channel.id, message.id, text))
        while q and now - q[0][0] > DUP_WINDOW:
            q.popleft()

        reason, burst = self._spam_reason(message, member, s, q, now, text)
        if reason:
            await self._punish(message, member, s, reason, burst)

    def _spam_reason(self, message: discord.Message, member: discord.Member, s: dict, q: deque, now: float,
                     text: str) -> tuple[str | None, list]:
        recent = [m for m in q if now - m[0] <= FLOOD_WINDOW]
        if s["spam_rate"] and len(recent) >= s["spam_rate"]:
            return f"Sent {len(recent)} messages in {FLOOD_WINDOW} seconds", recent
        if s["spam_duplicates"] and text:
            same = [m for m in q if m[3] == text]
            if len(same) >= s["spam_duplicates"]:
                where = len({m[1] for m in same})
                return (f"Sent the same message {len(same)} times"
                        + (f" in {where} channels" if where > 1 else "")), same
        if s["spam_mentions"]:
            pings = len(set(message.raw_mentions) - {member.id}) + len(set(message.raw_role_mentions))
            if pings >= s["spam_mentions"]:
                return f"Pinged {pings} people or roles in one message", [q[-1]]
        if s["spam_invites"]:
            codes = {c.lower() for c in INVITE_RE.findall(message.content)}
            if codes:
                sec = self.bot.get_cog("Security")
                own = {c.lower() for c in ((sec.invites.get(message.guild.id) or {}) if sec else {})}
                if message.guild.vanity_url_code:
                    own.add(message.guild.vanity_url_code.lower())
                if codes - own:
                    return "Posted an invite to another server", [q[-1]]
        if s["spam_link_minutes"] and member.joined_at and LINK_RE.search(message.content):
            joined = discord.utils.utcnow() - member.joined_at
            if joined < timedelta(minutes=s["spam_link_minutes"]):
                mins = max(1, int(joined.total_seconds() // 60))
                return f"Posted a link {mins} minute{'s' if mins != 1 else ''} after joining", [q[-1]]
        return None, []

    async def _delete(self, guild: discord.Guild, burst: list):
        by_channel: dict[int, list[int]] = defaultdict(list)
        for _, channel_id, message_id, _ in burst:
            by_channel[channel_id].append(message_id)
        for channel_id, ids in by_channel.items():
            channel = guild.get_channel_or_thread(channel_id)
            if not channel:
                continue
            try:
                if len(ids) == 1:
                    await channel.get_partial_message(ids[0]).delete()
                else:
                    await channel.delete_messages([discord.Object(i) for i in ids[:100]], reason="Anti-spam")
            except discord.HTTPException:
                pass

    async def _punish(self, message: discord.Message, member: discord.Member, s: dict, reason: str, burst: list):
        guild = message.guild
        key = (guild.id, member.id)
        await self._delete(guild, burst)
        if time.monotonic() - self.punished.get(key, 0) < SPAM_COOLDOWN:
            return  # already dealt with this burst; just keep cleaning up
        self.punished[key] = time.monotonic()
        self.recent.pop(key, None)

        action = s["spam_action"] if s["spam_action"] in SPAM_VERB else "timeout"
        done = action
        why = f"Anti-spam: {reason}"
        try:
            if action == "warn":
                count = await db.add_warning(member.id, guild.id, self.bot.user.id, why)
                extra = await apply_warn_punishment(member, count)
                done = "warn" + (f" ({extra})" if extra else "")
            elif action == "timeout":
                minutes = max(1, min(s["spam_timeout_minutes"] or 10, 40320))
                await member.timeout(timedelta(minutes=minutes), reason=why)
                done = f"timeout ({minutes} min)"
            elif action in ("kick", "ban"):
                if not self._can_remove(member, action == "ban"):
                    done = "delete (couldn't " + action + ": missing permission or role too high)"
                else:
                    await try_dm(guild, member, f"You were {SPAM_VERB[action].split(' ', 1)[1]} from "
                                                f"**{guild.name}** for spam: {reason.lower()}.", "bad")
                    if action == "ban":
                        await member.ban(reason=why, delete_message_seconds=3600)
                    else:
                        await member.kick(reason=why)
        except discord.HTTPException as e:
            done = f"delete (the {action} failed: {e.text or e.status})"

        if action in ("warn", "timeout"):
            await try_dm(guild, member, f"Your messages in **{guild.name}** were removed for spam: {reason.lower()}.")
        await record(guild.id, member.id, "spam", reason=reason, action=done, channel=message.channel.id)
        trust.forget(member.id)
        log.info("Anti-spam in %s: %s (%s) -> %s", guild.name, member, reason, done)
        try:
            await message.channel.send(view=notice(f"{member.mention} {SPAM_VERB[action]} for spamming.", "warn"),
                                       delete_after=8, allowed_mentions=NO_PINGS)
        except discord.HTTPException:
            pass
        await self.post(guild, s, card(
            f"{icons.t('shield')} Spam stopped", f"{member.mention} · **{member}** · `{member.id}`",
            color=discord.Color.orange(), thumbnail=member.display_avatar.url,
            fields=[("Why", reason), ("Action", done.capitalize()), ("Channel", message.channel.mention),
                    ("Message", (message.content[:300] or "*no text*").replace("`", "'"))]))

    # ─── Anti-raid ─────────────────────────────────────────────────────────
    @commands.Cog.listener()
    async def on_member_join(self, member: discord.Member):
        guild = member.guild
        s = await self.settings(guild.id, fresh=True)
        if not s:
            return
        if self.raid_active(guild.id):
            if await self._raid_remove(member, s):
                return
        else:
            await self._detect_raid(member, s)
        await self._trust_check(member, s)

    async def _detect_raid(self, member: discord.Member, s: dict):
        threshold = s["raid_threshold"] or 0
        if threshold < 2:
            return
        now = time.time()
        q = self.joins[member.guild.id]
        q.append((now, member.id))
        while q and now - q[0][0] > RAID_WINDOW:
            q.popleft()
        if len(q) < threshold:
            return
        joined = [uid for _, uid in q]
        q.clear()
        await self.start_raid(member.guild, s, joined=joined)

    async def _raid_remove(self, member: discord.Member, s: dict) -> bool:
        """Kick or ban someone who joined during raid mode, if the server chose that. True if removed."""
        guild = member.guild
        action = s["raid_action"]
        if member.bot or action not in ("kick", "ban") or not await plans.has(guild.id, "anti_raid"):
            return False
        days = s["raid_account_days"] or 0
        if days and discord.utils.utcnow() - member.created_at >= timedelta(days=days):
            return False
        if not self._can_remove(member, action == "ban"):
            return False
        why = "Anti-raid: joined during a raid"
        try:
            if action == "ban":
                await member.ban(reason=why, delete_message_seconds=3600)
            else:
                try:
                    await member.send(view=notice(
                        f"**{guild.name}** is stopping a raid right now, so new accounts can't join for a few "
                        "minutes. Please try again later.", "warn"))
                except discord.HTTPException:
                    pass
                await member.kick(reason=why)
        except discord.HTTPException:
            return False
        self.raid_removed[guild.id] += 1
        await record(guild.id, member.id, "raid_removed", action=action)
        trust.forget(member.id)
        return True

    async def start_raid(self, guild: discord.Guild, s: dict | None = None, *, joined: list[int] = (),
                         by: discord.abc.User | None = None) -> float:
        """Turn on raid mode. Returns when it ends (unix time)."""
        s = s or await self.settings(guild.id, fresh=True) or {}
        armed = await plans.has(guild.id, "anti_raid")
        minutes = max(1, min(s.get("raid_minutes") or 10, 1440))
        until = time.time() + minutes * 60
        # Without anti-raid this is only an alert, and raid_until just stops one raid sending many alerts
        if not self.raid_active(guild.id):
            self.raid_removed[guild.id] = 0
        self.raid_until[guild.id] = max(until, self.raid_until.get(guild.id, 0))
        if armed:
            self.raid_armed.add(guild.id)

        paused = None
        if armed and s.get("raid_pause_invites"):
            if guild.me.guild_permissions.manage_guild:
                try:
                    await guild.edit(invites_disabled_until=discord.utils.utcnow() + timedelta(minutes=minutes),
                                     reason="Anti-raid: raid mode")
                    self.raid_paused.add(guild.id)
                    paused = f"Paused until {discord.utils.format_dt(discord.utils.utcnow() + timedelta(minutes=minutes), 't')}"
                except discord.HTTPException as e:
                    paused = f"Couldn't pause them: {e.text or e.status}"
            else:
                paused = "Couldn't pause them: Novel needs the Manage Server permission"

        removed = 0
        if armed:
            for uid in joined:
                m = guild.get_member(uid)
                if m and await self._raid_remove(m, s):
                    removed += 1

        members = [guild.get_member(uid) for uid in joined]
        young = sum(1 for m in members if m and discord.utils.utcnow() - m.created_at < timedelta(days=7))
        await record(guild.id, by.id if by else (joined[-1] if joined else 0), "raid",
                     joins=len(joined), window=RAID_WINDOW, manual=bool(by))
        log.warning("Raid mode in %s: %s joins, by %s", guild.name, len(joined), by)
        if not armed and not await plans.has(guild.id, "security_log"):
            return 0
        if by:
            title, body = f"{icons.t('shield')} Raid mode on", f"Turned on by {by.mention}."
        else:
            title = f"{icons.t('alert')} Raid detected"
            body = (f"**{len(joined)} accounts joined in the last {RAID_WINDOW} seconds.** "
                    f"{young} of them are under a week old.")
        fields = []
        if armed:
            action = s.get("raid_action") or "alert"
            days = s.get("raid_account_days") or 0
            fields.append(("Raid mode", f"On until {discord.utils.format_dt(discord.utils.utcnow() + timedelta(minutes=minutes), 't')}"
                                        f" ({minutes} min). End it early with **/raidmode off**."))
            fields.append(("Action", RAID_ACTIONS.get(action, action)
                           + (f", accounts under {days} days old" if action != "alert" and days else "")))
            if action != "alert" and joined:
                fields.append(("Removed so far", str(removed)))
            if paused:
                fields.append(("Invites", paused))
        if joined:
            fields.append(("Recent joins", " ".join(f"<@{uid}>" for uid in joined[-20:])))
        if not armed or s.get("raid_action") == "alert":
            fields.append(("What to do", "Pause invites, raise the verification level, or ban the accounts above."))
        await self.post(guild, s, card(title, body, color=discord.Color.dark_red(), fields=fields))
        return self.raid_until.get(guild.id, 0)

    async def end_raid(self, guild: discord.Guild, by: discord.abc.User | None = None):
        if guild.id not in self.raid_until:
            return
        self.raid_until.pop(guild.id, None)
        removed = self.raid_removed.pop(guild.id, 0)
        if guild.id not in self.raid_armed:
            return
        self.raid_armed.discard(guild.id)
        if guild.id in self.raid_paused:
            self.raid_paused.discard(guild.id)
            if by:  # ended early: let people in again now instead of when the pause runs out
                try:
                    await guild.edit(invites_disabled_until=None, reason="Anti-raid: raid mode ended")
                except discord.HTTPException:
                    pass
        s = await self.settings(guild.id)
        await self.post(guild, s, card(
            f"{icons.t('check')} Raid mode ended",
            (f"Ended by {by.mention}." if by else "No more raid joins; it ran its time.")
            + (f" {removed} account{'s were' if removed != 1 else ' was'} removed while it was on." if removed else ""),
            color=discord.Color.green()))

    # ─── Trust check on join ───────────────────────────────────────────────
    async def _trust_check(self, member: discord.Member, s: dict):
        if member.bot or not s["trust_min"] or not await plans.has(member.guild.id, "trust"):
            return
        t = await trust.score(member, member.guild.id)
        if t["score"] >= s["trust_min"]:
            return
        guild = member.guild
        action = s["trust_action"]
        done = "Flagged for staff"
        if action in ("kick", "ban"):
            why = f"Trust score {t['score']}/100 is under this server's minimum of {s['trust_min']}"
            if not self._can_remove(member, action == "ban"):
                done = f"Flagged (couldn't {action}: missing permission or role too high)"
            else:
                try:
                    if action == "ban":
                        await member.ban(reason=why, delete_message_seconds=0)
                        done = "Banned"
                    else:
                        await member.kick(reason=why)
                        done = "Kicked"
                    await record(guild.id, member.id, "trust_removed", action=action, score=t["score"])
                except discord.HTTPException as e:
                    done = f"Flagged ({action} failed: {e.text or e.status})"
        color = discord.Color.red() if t["level"] == "bad" else discord.Color.orange()
        await self.post(guild, s, card(
            f"{icons.t('alert')} Low trust score", f"{member.mention} · **{member}** · `{member.id}`", color=color,
            thumbnail=member.display_avatar.url,
            fields=[("Score", f"**{t['score']}/100** · {t['band']} (this server's minimum is {s['trust_min']})"),
                    ("Why", trust.lines(t)), ("Action", done)]))

    # ─── Commands ──────────────────────────────────────────────────────────
    @app_commands.command(name="trust", description="Show an account's trust score")
    @app_commands.describe(user="The member or user ID to check")
    @app_commands.default_permissions(moderate_members=True)
    @app_commands.guild_only()
    async def trust_cmd(self, interaction: discord.Interaction, user: discord.User):
        await interaction.response.defer(ephemeral=True, thinking=True)
        t = await trust.score(user, interaction.guild_id)
        fields = [("Why", trust.lines(t))]
        if t.get("anticheats"):
            fields.append(("FiveM anticheats", "\n".join(
                f"{a['name']}: **banned**" + (" here" if a["here"] else "")
                + (f", {a['others']} other server{'s' if a['others'] != 1 else ''}" if a["others"] else "")
                + (", global ban list" if a["global"] else "") + (f" ({a['reason']})" if a["reason"] else "")
                for a in t["anticheats"])))
        if t["external"]:
            fields.append(("Outside ban lists", "\n".join(
                f"{o['name']}: " + (f"**listed**" + (f" ({o['reason']})" if o["reason"] else "") if o["banned"]
                                    else "not listed") for o in t["external"])))
        colors = {"ok": discord.Color.green(), "info": discord.Color.blurple(), "warn": discord.Color.orange(),
                  "bad": discord.Color.red()}
        await interaction.followup.send(view=card(
            f"Trust score: {t['score']}/100 · {t['band']}", f"{user.mention} · **{user}** · `{user.id}`",
            color=colors[t["level"]], thumbnail=user.display_avatar.url, fields=fields,
            footer="Bans in other servers are only counted, never named."), ephemeral=True)

    @app_commands.command(name="raidmode", description="Turn raid mode on or off, or see whether it's on")
    @app_commands.describe(mode="On starts raid mode now, off ends it")
    @app_commands.choices(mode=[app_commands.Choice(name="Status", value="status"),
                                app_commands.Choice(name="On", value="on"),
                                app_commands.Choice(name="Off", value="off")])
    @app_commands.default_permissions(manage_guild=True)
    @app_commands.guild_only()
    async def raidmode(self, interaction: discord.Interaction, mode: str = "status"):
        guild = interaction.guild
        if mode == "on":
            await interaction.response.defer(ephemeral=True, thinking=True)
            until = await self.start_raid(guild, by=interaction.user)
            await interaction.followup.send(view=notice(
                f"Raid mode is on until <t:{int(until)}:t>. Details are in the security log.", "ok"), ephemeral=True)
        elif mode == "off":
            if not self.raid_active(guild.id):
                await interaction.response.send_message(view=notice("Raid mode isn't on.", "info"), ephemeral=True)
                return
            await interaction.response.defer(ephemeral=True, thinking=True)
            await self.end_raid(guild, by=interaction.user)
            await interaction.followup.send(view=notice("Raid mode is off.", "ok"), ephemeral=True)
        else:
            text = (f"Raid mode is **on** until <t:{int(self.raid_until[guild.id])}:t>."
                    if self.raid_active(guild.id) else "Raid mode is **off**.")
            await interaction.response.send_message(view=notice(text, "info"), ephemeral=True)


async def setup(bot: commands.Bot):
    await bot.add_cog(Protection(bot))
