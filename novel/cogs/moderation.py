from datetime import timedelta

import discord
from discord import app_commands
from discord.ext import commands

import config
from database.db import db
from utils import icons
from utils.ui import card, notice

NO_PINGS = discord.AllowedMentions.none()
DURATIONS = {
    "60s": timedelta(seconds=60), "5m": timedelta(minutes=5), "10m": timedelta(minutes=10),
    "1h": timedelta(hours=1), "6h": timedelta(hours=6), "1d": timedelta(days=1), "7d": timedelta(days=7),
    "28d": timedelta(days=28),
}
DURATION_CHOICES = [app_commands.Choice(name=k, value=k) for k in DURATIONS]


def can_act(actor: discord.Member, target: discord.Member) -> str | None:
    if target == actor:
        return "You can't do that to yourself."
    if target == target.guild.owner:
        return "You can't do that to the server owner."
    if target.top_role >= actor.top_role and actor != actor.guild.owner:
        return "That member's top role is equal to or higher than yours."
    if target.top_role >= target.guild.me.top_role:
        return "That member's top role is equal to or higher than mine."
    return None


async def mod_log(guild: discord.Guild, action: str, target: discord.abc.User, moderator: discord.abc.User,
                  reason: str | None, color: discord.Color, extra: str = ""):
    settings = await db.get_guild(guild.id)
    channel = guild.get_channel(settings["mod_log_channel"] or 0) if settings else None
    if not channel:
        return
    fields = [("Moderator", moderator.mention), ("Reason", reason or "No reason given")]
    if extra:
        fields.append(("Details", extra))
    view = card(action, f"{target.mention} · **{target}** · `{target.id}`", color=color,
                thumbnail=target.display_avatar.url, fields=fields,
                footer=discord.utils.format_dt(discord.utils.utcnow(), "f"))
    try:
        await channel.send(view=view, allowed_mentions=NO_PINGS)
    except discord.HTTPException:
        pass


async def try_dm(guild: discord.Guild, user: discord.abc.User, text: str, kind: str = "warn"):
    settings = await db.get_guild(guild.id)
    if settings and not settings["dm_on_action"]:
        return
    try:
        await user.send(view=notice(text, kind))
    except discord.HTTPException:
        pass


async def apply_warn_punishment(member: discord.Member, count: int) -> str:
    """Escalate based on the server's thresholds (0 disables a step). Returns a description or ''."""
    s = await db.get_guild(member.guild.id)
    reason = f"Reached {count} warnings"
    if s["warn_ban_at"] and count >= s["warn_ban_at"]:
        await member.ban(reason=reason)
        return f"Auto-banned ({count} warnings)"
    if s["warn_kick_at"] and count >= s["warn_kick_at"]:
        await member.kick(reason=reason)
        return f"Auto-kicked ({count} warnings)"
    if s["warn_timeout_at"] and count >= s["warn_timeout_at"]:
        minutes = max(1, min(s["warn_timeout_minutes"], 40320))
        await member.timeout(timedelta(minutes=minutes), reason=reason)
        return f"Auto-timed out for {minutes} minutes ({count} warnings)"
    return ""


async def reply(interaction: discord.Interaction, text: str, kind: str = "ok", icon: str | None = None,
                ephemeral: bool = False):
    view = notice(text, kind, icon=icon) if icon else notice(text, kind)
    await interaction.response.send_message(view=view, ephemeral=ephemeral, allowed_mentions=NO_PINGS)


class Moderation(commands.Cog):
    def __init__(self, bot: commands.Bot):
        self.bot = bot

    async def interaction_check(self, interaction: discord.Interaction) -> bool:
        return interaction.guild is not None

    # ─── Warnings ───────────────────────────────────────────────────────────
    @app_commands.command(name="warn", description="Warn a member")
    @app_commands.default_permissions(moderate_members=True)
    async def warn(self, interaction: discord.Interaction, member: discord.Member, reason: str):
        if err := can_act(interaction.user, member):
            return await reply(interaction, err, "bad", ephemeral=True)
        await db.ensure_member(member.id, interaction.guild_id, str(member))
        count = await db.add_warning(member.id, interaction.guild_id, interaction.user.id, reason)
        await try_dm(interaction.guild, member,
                     f"You were warned in **{interaction.guild.name}**: {reason}\n-# Total warnings: {count}")
        auto = await apply_warn_punishment(member, count)

        await mod_log(interaction.guild, "Member warned", member, interaction.user, reason,
                      discord.Color.yellow(), f"Warning #{count}" + (f"\n{auto}" if auto else ""))
        await reply(interaction, f"Warned {member.mention} (warning #{count})." + (f"\n{auto}." if auto else ""),
                    "warn")

    @app_commands.command(name="warnings", description="List a member's warnings")
    @app_commands.default_permissions(moderate_members=True)
    async def warnings(self, interaction: discord.Interaction, member: discord.Member):
        rows = await db.get_warnings(member.id, interaction.guild_id)
        lines = [f"**#{w['id']}** · {discord.utils.format_dt(w['created_at'], 'R')} · by <@{w['moderator_id']}>\n"
                 f"{w['reason']}" for w in rows[:15]]
        await interaction.response.send_message(view=card(
            f"Warnings for {member}", "\n\n".join(lines) or "No warnings.",
            color=discord.Color.yellow() if rows else discord.Color.green(), thumbnail=member.display_avatar.url,
            footer=f"Showing 15 of {len(rows)}" if len(rows) > 15 else f"{len(rows)} total"),
            ephemeral=True, allowed_mentions=NO_PINGS)

    @app_commands.command(name="clearwarnings", description="Clear all of a member's warnings")
    @app_commands.default_permissions(moderate_members=True)
    async def clearwarnings(self, interaction: discord.Interaction, member: discord.Member):
        await db.clear_warnings(member.id, interaction.guild_id)
        await mod_log(interaction.guild, "Warnings cleared", member, interaction.user, None, discord.Color.blurple())
        await reply(interaction, f"Cleared warnings for {member.mention}.", ephemeral=True)

    # ─── Timeouts ───────────────────────────────────────────────────────────
    @app_commands.command(name="timeout", description="Time out (mute) a member")
    @app_commands.default_permissions(moderate_members=True)
    @app_commands.choices(duration=DURATION_CHOICES)
    async def timeout(self, interaction: discord.Interaction, member: discord.Member,
                      duration: app_commands.Choice[str], reason: str | None = None):
        if err := can_act(interaction.user, member):
            return await reply(interaction, err, "bad", ephemeral=True)
        await member.timeout(DURATIONS[duration.value], reason=reason)
        await db.ensure_member(member.id, interaction.guild_id, str(member))
        await db.execute(
            "UPDATE members SET is_muted = 1, mute_expires = NOW() + INTERVAL %s SECOND "
            "WHERE user_id = %s AND guild_id = %s",
            int(DURATIONS[duration.value].total_seconds()), member.id, interaction.guild_id,
        )
        await try_dm(interaction.guild, member, f"You were timed out in **{interaction.guild.name}** for "
                     f"{duration.value}." + (f"\nReason: {reason}" if reason else ""))
        await mod_log(interaction.guild, "Member timed out", member, interaction.user, reason,
                      discord.Color.orange(), f"Duration: {duration.value}")
        await reply(interaction, f"Timed out {member.mention} for {duration.value}.", "warn", "mute")

    @app_commands.command(name="untimeout", description="Remove a member's timeout")
    @app_commands.default_permissions(moderate_members=True)
    async def untimeout(self, interaction: discord.Interaction, member: discord.Member):
        await member.timeout(None, reason=f"Removed by {interaction.user}")
        await db.execute("UPDATE members SET is_muted = 0, mute_expires = NULL WHERE user_id = %s AND guild_id = %s",
                         member.id, interaction.guild_id)
        await mod_log(interaction.guild, "Timeout removed", member, interaction.user, None, discord.Color.green())
        await reply(interaction, f"Removed timeout for {member.mention}.", icon="unmute")

    # ─── Kick / ban ─────────────────────────────────────────────────────────
    @app_commands.command(name="kick", description="Kick a member")
    @app_commands.default_permissions(kick_members=True)
    async def kick(self, interaction: discord.Interaction, member: discord.Member, reason: str | None = None):
        if err := can_act(interaction.user, member):
            return await reply(interaction, err, "bad", ephemeral=True)
        await try_dm(interaction.guild, member, f"You were kicked from **{interaction.guild.name}**."
                     + (f"\nReason: {reason}" if reason else ""), "bad")
        await member.kick(reason=reason)
        await mod_log(interaction.guild, "Member kicked", member, interaction.user, reason, discord.Color.red())
        await reply(interaction, f"Kicked **{member}**.", "bad", "kick")

    @app_commands.command(name="ban", description="Ban a member")
    @app_commands.default_permissions(ban_members=True)
    @app_commands.describe(delete_days="Delete this many days of their messages (0-7)")
    async def ban(self, interaction: discord.Interaction, member: discord.Member, reason: str | None = None,
                  delete_days: app_commands.Range[int, 0, 7] = 0):
        if err := can_act(interaction.user, member):
            return await reply(interaction, err, "bad", ephemeral=True)
        await try_dm(interaction.guild, member, f"You were banned from **{interaction.guild.name}**."
                     + (f"\nReason: {reason}" if reason else ""), "bad")
        await member.ban(reason=reason, delete_message_seconds=delete_days * 86400)
        await mod_log(interaction.guild, "Member banned", member, interaction.user, reason, discord.Color.dark_red())
        await reply(interaction, f"Banned **{member}**.", "bad", "ban")

    @app_commands.command(name="unban", description="Unban a user by ID")
    @app_commands.default_permissions(ban_members=True)
    async def unban(self, interaction: discord.Interaction, user_id: str, reason: str | None = None):
        if not user_id.isdigit():
            return await reply(interaction, "That's not a valid user ID.", "bad", ephemeral=True)
        try:
            await interaction.guild.unban(discord.Object(id=int(user_id)), reason=reason)
        except discord.NotFound:
            return await reply(interaction, "That user isn't banned.", "bad", ephemeral=True)
        target = await self.bot.fetch_user(int(user_id))
        await mod_log(interaction.guild, "Member unbanned", target, interaction.user, reason, discord.Color.green())
        await reply(interaction, f"Unbanned **{target}**.")

    # ─── Utility ────────────────────────────────────────────────────────────
    @app_commands.command(name="purge", description="Bulk delete recent messages")
    @app_commands.default_permissions(manage_messages=True)
    @app_commands.describe(amount="How many messages (1-100)", member="Only delete messages from this member")
    async def purge(self, interaction: discord.Interaction, amount: app_commands.Range[int, 1, 100],
                    member: discord.Member | None = None):
        await interaction.response.defer(ephemeral=True)
        check = (lambda m: m.author == member) if member else (lambda m: True)
        deleted = await interaction.channel.purge(limit=amount, check=check)
        await interaction.followup.send(view=notice(f"Deleted {len(deleted)} messages.", "ok", icon="trash"), ephemeral=True)

    @app_commands.command(name="lock", description="Stop @everyone from talking in this channel")
    @app_commands.default_permissions(manage_channels=True)
    async def lock(self, interaction: discord.Interaction):
        await interaction.channel.set_permissions(interaction.guild.default_role, send_messages=False)
        await reply(interaction, "Channel locked.", "warn", "lock")

    @app_commands.command(name="unlock", description="Let @everyone talk in this channel again")
    @app_commands.default_permissions(manage_channels=True)
    async def unlock(self, interaction: discord.Interaction):
        await interaction.channel.set_permissions(interaction.guild.default_role, send_messages=None)
        await reply(interaction, "Channel unlocked.", icon="unlock")

    @app_commands.command(name="slowmode", description="Set slowmode for this channel (0 to disable)")
    @app_commands.default_permissions(manage_channels=True)
    async def slowmode(self, interaction: discord.Interaction, seconds: app_commands.Range[int, 0, 21600]):
        await interaction.channel.edit(slowmode_delay=seconds)
        await reply(interaction, f"Slowmode set to {seconds}s." if seconds else "Slowmode disabled.", "info", "clock")

    @app_commands.command(name="userinfo", description="Show information about a member")
    async def userinfo(self, interaction: discord.Interaction, member: discord.Member | None = None):
        member = member or interaction.user
        row = await db.get_member(member.id, interaction.guild_id)
        roles = [r.mention for r in reversed(member.roles) if r != interaction.guild.default_role]
        fields = [
            ("ID", f"`{member.id}`"),
            ("Created", discord.utils.format_dt(member.created_at, "R")),
            ("Joined", discord.utils.format_dt(member.joined_at, "R") if member.joined_at else "?"),
            ("Verified", f"{icons.t('check')} Yes" if row and row["is_verified"] else f"{icons.t('cross')} No"),
            ("Warnings", row["total_warnings"] if row else 0),
            ("Timed out", discord.utils.format_dt(member.timed_out_until, "R") if member.is_timed_out() else "No"),
            (f"Roles ({len(roles)})", " ".join(roles[:20]) or "None"),
        ]
        await interaction.response.send_message(view=card(
            str(member), member.mention, color=member.color if member.color.value else config.EMBED_COLOR,
            thumbnail=member.display_avatar.url, fields=fields), ephemeral=True, allowed_mentions=NO_PINGS)

    @app_commands.command(name="serverinfo", description="Show server statistics")
    async def serverinfo(self, interaction: discord.Interaction):
        g = interaction.guild
        verified = await db.fetchone(
            "SELECT COUNT(*) AS c FROM members WHERE guild_id = %s AND is_verified = 1", g.id)
        stats = await db.ticket_stats(g.id)
        fields = [
            ("Members", f"{g.member_count:,}"), ("Verified", verified["c"]),
            ("Created", discord.utils.format_dt(g.created_at, "R")),
            ("Open tickets", int(stats["open_count"]) + int(stats["pending_count"])),
            ("Closed tickets", int(stats["closed_count"])), ("Boosts", g.premium_subscription_count),
        ]
        await interaction.response.send_message(view=card(
            g.name, g.description, color=config.EMBED_COLOR, thumbnail=g.icon.url if g.icon else None, fields=fields))

    @app_commands.command(name="role", description="Add or remove a role from a member")
    @app_commands.default_permissions(manage_roles=True)
    @app_commands.choices(action=[app_commands.Choice(name="add", value="add"),
                                  app_commands.Choice(name="remove", value="remove")])
    async def role(self, interaction: discord.Interaction, action: app_commands.Choice[str],
                   member: discord.Member, role: discord.Role):
        if role >= interaction.user.top_role and interaction.user != interaction.guild.owner:
            return await reply(interaction, "That role is above your highest role.", "bad", ephemeral=True)
        if role >= interaction.guild.me.top_role or role.managed:
            return await reply(interaction, "I can't manage that role.", "bad", ephemeral=True)
        if action.value == "add":
            await member.add_roles(role, reason=f"By {interaction.user}")
            await reply(interaction, f"Added {role.mention} to {member.mention}.", ephemeral=True)
        else:
            await member.remove_roles(role, reason=f"By {interaction.user}")
            await reply(interaction, f"Removed {role.mention} from {member.mention}.", ephemeral=True)


async def setup(bot: commands.Bot):
    await bot.add_cog(Moderation(bot))
