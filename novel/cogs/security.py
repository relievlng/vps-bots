"""Security log: joins (with the invite used and trust score), leaves, name and avatar changes and bans.

Raid alerts and raid mode are in cogs/protection.py.

Everything is saved to member_events so staff can see an account's history later. Posts go to the server's
security log channel. Nothing here ever includes an IP address or fingerprint.
"""
import json
import logging
from datetime import timedelta

import discord
from discord.ext import commands

from database.db import db
from utils import icons, plans, trust
from utils.ui import card

log = logging.getLogger("security")


def _dur(delta: timedelta) -> str:
    s = int(delta.total_seconds())
    if s < 3600:
        return f"{max(1, s // 60)} min"
    if s < 172800:
        return f"{s // 3600} hours"
    if s < 60 * 86400:
        return f"{s // 86400} days"
    return f"{s // (30 * 86400)} months" if s < 730 * 86400 else f"{s // (365 * 86400)} years"


async def record(guild_id: int | None, user_id: int, kind: str, **detail):
    try:
        await db.execute("INSERT INTO member_events (guild_id, user_id, kind, detail) VALUES (%s, %s, %s, %s)",
                         guild_id, user_id, kind, json.dumps(detail, default=str) if detail else None)
    except Exception:
        log.exception("Could not record member event")


class Security(commands.Cog):
    def __init__(self, bot: commands.Bot):
        self.bot = bot
        self.invites: dict[int, dict[str, int]] = {}

    # ─── Helpers ───────────────────────────────────────────────────────────
    async def _settings(self, guild: discord.Guild) -> dict | None:
        return await db.get_guild(guild.id)

    async def _post(self, guild: discord.Guild, s: dict | None, view):
        if not await plans.has(guild.id, "security_log"):
            return
        channel = guild.get_channel((s or {}).get("security_log_channel") or 0)
        if not channel:
            return
        try:
            await channel.send(view=view, allowed_mentions=discord.AllowedMentions.none())
        except discord.HTTPException:
            pass

    async def _cache_invites(self, guild: discord.Guild):
        if not guild.me.guild_permissions.manage_guild:
            return
        try:
            invites = await guild.invites()
            cache = {i.code: i.uses or 0 for i in invites}
            if "VANITY_URL" in guild.features:
                try:
                    vanity = await guild.vanity_invite()
                    if vanity:
                        cache["vanity"] = vanity.uses or 0
                except discord.HTTPException:
                    pass
            self.invites[guild.id] = cache
        except discord.HTTPException:
            pass

    async def _used_invite(self, guild: discord.Guild) -> tuple[str | None, discord.abc.User | None]:
        """Work out which invite a new member used by seeing whose use count went up."""
        before = self.invites.get(guild.id)
        if before is None or not guild.me.guild_permissions.manage_guild:
            return None, None
        try:
            invites = await guild.invites()
        except discord.HTTPException:
            return None, None
        used = None
        for inv in invites:
            if (inv.uses or 0) > before.get(inv.code, 0):
                used = inv
                break
        after = {i.code: i.uses or 0 for i in invites}
        if not used and "vanity" in before:
            try:
                vanity = await guild.vanity_invite()
                if vanity and (vanity.uses or 0) > before["vanity"]:
                    after["vanity"] = vanity.uses or 0
                    self.invites[guild.id] = after
                    return "vanity URL", None
                if vanity:
                    after["vanity"] = vanity.uses or 0
            except discord.HTTPException:
                pass
        self.invites[guild.id] = after
        if used:
            return used.code, used.inviter
        # A one-use invite disappears once used, so it's the one missing from the new list
        gone = [c for c in before if c not in after and c != "vanity"]
        return (gone[0] if len(gone) == 1 else None), None

    # ─── Startup / invite tracking ─────────────────────────────────────────
    @commands.Cog.listener()
    async def on_ready(self):
        for guild in self.bot.guilds:
            await self._cache_invites(guild)

    @commands.Cog.listener()
    async def on_guild_join(self, guild: discord.Guild):
        await self._cache_invites(guild)

    @commands.Cog.listener()
    async def on_invite_create(self, invite: discord.Invite):
        if invite.guild:
            self.invites.setdefault(invite.guild.id, {})[invite.code] = invite.uses or 0

    @commands.Cog.listener()
    async def on_invite_delete(self, invite: discord.Invite):
        # Don't drop it yet: a one-use invite is deleted right as someone joins with it
        pass

    # ─── Joins ─────────────────────────────────────────────────────────────
    @commands.Cog.listener()
    async def on_member_join(self, member: discord.Member):
        guild = member.guild
        s = await self._settings(guild)
        code, inviter = await self._used_invite(guild)
        age = discord.utils.utcnow() - member.created_at
        prior = await db.fetchone("SELECT COUNT(*) AS n FROM member_events WHERE guild_id = %s AND user_id = %s "
                                  "AND kind = 'join'", guild.id, member.id)
        rejoins = prior["n"] if prior else 0
        await record(guild.id, member.id, "join", name=str(member), invite=code,
                     inviter=inviter.id if inviter else None, account_age_days=age.days, bot=member.bot)
        if not s or not s["log_joins"]:
            return

        new = age < timedelta(days=s["new_account_days"] or 0)
        fields = [("Account age", f"{_dur(age)}" + (f"  {icons.t('alert')} new account" if new else "")),
                  ("Created", discord.utils.format_dt(member.created_at, "f"))]
        if code:
            who = f" from {inviter.mention}" if inviter else ""
            fields.append(("Invite", f"`{code}`{who}"))
        if rejoins:
            fields.append(("Rejoined", f"{rejoins} time(s) before"))
        linked = await db.fetchall(
            "SELECT DISTINCT b.user_id FROM verification_log a JOIN verification_log b "
            "ON b.device_id = a.device_id AND b.user_id != a.user_id AND b.guild_id = a.guild_id "
            "WHERE a.guild_id = %s AND a.user_id = %s AND a.device_id IS NOT NULL LIMIT 5", guild.id, member.id)
        if linked:
            fields.append(("Same device as", ", ".join(f"<@{x['user_id']}>" for x in linked)))
        flags = []
        if member.public_flags.spammer:
            flags.append("Flagged by Discord as a likely spammer")
        if member.avatar is None:
            flags.append("No profile picture")
        if member.bot:
            flags.append("This is a bot")
        if flags:
            fields.append(("Notes", "\n".join(f"• {f}" for f in flags)))
        risky = False
        if not member.bot and await plans.has(guild.id, "trust"):
            t = await trust.score(member, guild.id)
            fields.append(("Trust score", trust.summary(t)))
            risky = t["level"] in ("warn", "bad")
        color = discord.Color.red() if (new or member.public_flags.spammer or linked or risky) else discord.Color.green()
        await self._post(guild, s, card(
            "Member joined", f"{member.mention} · **{member}** · `{member.id}`", color=color,
            thumbnail=member.display_avatar.url, fields=fields,
            footer=f"Member #{guild.member_count:,}" if guild.member_count else None))

    # ─── Leaves / bans ─────────────────────────────────────────────────────
    @commands.Cog.listener()
    async def on_member_remove(self, member: discord.Member):
        guild = member.guild
        stayed = discord.utils.utcnow() - member.joined_at if member.joined_at else None
        roles = [r for r in member.roles if not r.is_default()]
        await record(guild.id, member.id, "leave", name=str(member),
                     stayed_hours=int(stayed.total_seconds() // 3600) if stayed else None,
                     roles=[r.name for r in roles][:20])
        s = await self._settings(guild)
        if not s or not s["log_leaves"]:
            return
        fields = [("Time in server", _dur(stayed) if stayed else "Unknown")]
        if roles:
            fields.append(("Roles", " ".join(r.mention for r in sorted(roles, reverse=True)[:15])))
        await self._post(guild, s, card(
            "Member left", f"{member.mention} · **{member}** · `{member.id}`", color=discord.Color.dark_grey(),
            thumbnail=member.display_avatar.url, fields=fields))

    @commands.Cog.listener()
    async def on_member_ban(self, guild: discord.Guild, user: discord.User):
        await record(guild.id, user.id, "ban", name=str(user))

    @commands.Cog.listener()
    async def on_member_unban(self, guild: discord.Guild, user: discord.User):
        await record(guild.id, user.id, "unban", name=str(user))

    # ─── Profile changes ───────────────────────────────────────────────────
    @commands.Cog.listener()
    async def on_member_update(self, before: discord.Member, after: discord.Member):
        if before.nick == after.nick:
            return
        await record(after.guild.id, after.id, "nick", old=before.nick, new=after.nick)
        s = await self._settings(after.guild)
        if s and s["log_profile"]:
            await self._post(after.guild, s, card(
                "Nickname changed", f"{after.mention} · `{after.id}`", color=discord.Color.blurple(),
                fields=[("Before", before.nick or "*none*"), ("After", after.nick or "*none*")]))

    @commands.Cog.listener()
    async def on_user_update(self, before: discord.User, after: discord.User):
        changes = []
        if before.name != after.name:
            changes.append(("Username", before.name, after.name))
        if before.global_name != after.global_name:
            changes.append(("Display name", before.global_name or "*none*", after.global_name or "*none*"))
        avatar = before.avatar != after.avatar
        if not changes and not avatar:
            return
        detail = {k.lower().replace(" ", "_"): {"old": o, "new": n} for k, o, n in changes}
        if avatar:
            detail["avatar"] = after.avatar.url if after.avatar else None
        for guild in after.mutual_guilds:
            await record(guild.id, after.id, "profile", **detail)
            s = await self._settings(guild)
            if not s or not s["log_profile"]:
                continue
            fields = [(name, f"~~{old}~~  {new}") for name, old, new in changes]
            if avatar:
                fields.append(("Avatar", "Changed" if after.avatar else "Removed"))
            await self._post(guild, s, card(
                "Profile updated", f"<@{after.id}> · **{after}** · `{after.id}`", color=discord.Color.blurple(),
                thumbnail=after.display_avatar.url, fields=fields))


async def setup(bot: commands.Bot):
    await bot.add_cog(Security(bot))
