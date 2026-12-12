import discord
from discord import app_commands
from discord.ext import commands

import config
from database.db import db
from utils import icons
from utils.ui import card, link, notice, row

ALT_ACTIONS = {"flag": "flag & let them in", "review": "hold for staff review", "block": "block verification"}


def _fmt(guild: discord.Guild, kind: str, value) -> str:
    if not value:
        return "*not set*"
    if kind == "channel":
        ch = guild.get_channel(value)
        return ch.mention if ch else f"*missing ({value})*"
    if kind == "role":
        role = guild.get_role(value)
        return role.mention if role else f"*missing ({value})*"
    return str(value)


@app_commands.guild_only()
@app_commands.default_permissions(manage_guild=True)
class Setup(commands.GroupCog, group_name="setup", group_description="Configure Novel for this server"):

    @app_commands.command(name="view", description="Show the current configuration")
    async def view(self, interaction: discord.Interaction):
        g = interaction.guild
        await db.ensure_guild(g.id, g.name)
        s = await db.get_guild(g.id)
        cats = await db.get_categories(g.id)
        types = ", ".join(f"{c['emoji']} {c['name']}" for c in cats) or "*None yet, so members get a General option*"
        alts = (f"On. Score of **{s['alt_threshold']}** or more: {ALT_ACTIONS.get(s['alt_action'], s['alt_action'])}\n"
                f"Reports: {_fmt(g, 'channel', s['alt_log_channel'] or s['mod_log_channel'])}"
                if s["alt_detection"] else "Off")
        fields = [
            (f"{icons.t('shield')} Verification", f"Channel: {_fmt(g, 'channel', s['verify_channel'])}\n"
                                f"Role: {_fmt(g, 'role', s['verified_role'])}\n"
                                f"Method: `{s['verify_method']}` · Min account age: {s['min_account_age']} days"),
            (f"{icons.t('eye')} Alt detection", alts),
            (f"{icons.t('ticket')} Tickets", f"Handled in: {'the website' if s.get('ticket_mode') == 'web' else 'Discord'}\n"
                          f"Category: {_fmt(g, 'channel', s['ticket_category'])}\n"
                          f"Log channel: {_fmt(g, 'channel', s['ticket_log_chan'])}\n"
                          f"Support role: {_fmt(g, 'role', s['support_role'])}\n"
                          f"Ticket types: {types}"),
            (f"{icons.t('ban')} Moderation", f"Mod log: {_fmt(g, 'channel', s['mod_log_channel'])}"),
        ]
        await interaction.response.send_message(view=card(
            f"Configuration for {g.name}", None, color=config.EMBED_COLOR,
            thumbnail=g.icon.url if g.icon else None, fields=fields,
            rows=[row(link("Edit settings", f"{config.SITE_URL}/servers/{g.id}", icons.e("settings")),
                      link("Ticket inbox", f"{config.SITE_URL}/servers/{g.id}#inbox", icons.e("ticket")))]),
            ephemeral=True, allowed_mentions=discord.AllowedMentions.none())

    @app_commands.command(name="verification", description="Configure member verification")
    @app_commands.describe(
        channel="Channel where the verify panel will be posted",
        role="Role given to verified members",
        method="button = one click, captcha = type a code, web = sign in on the website (best alt detection)",
    )
    @app_commands.choices(method=[
        app_commands.Choice(name="Button (one click)", value="button"),
        app_commands.Choice(name="Captcha (type a code)", value="captcha"),
        app_commands.Choice(name="Web (sign in on the website, also catches alts by network)", value="web"),
    ])
    async def verification(self, interaction: discord.Interaction, channel: discord.TextChannel,
                           role: discord.Role, method: app_commands.Choice[str] | None = None):
        g = interaction.guild
        if role >= g.me.top_role:
            return await interaction.response.send_message(
                view=notice(f"{role.mention} is above my highest role. Move my role above it first.", "bad"),
                ephemeral=True)
        await db.ensure_guild(g.id, g.name)
        await db.update_guild(g.id, verify_channel=channel.id, verified_role=role.id,
                              verify_method=method.value if method else "button")
        verify_cog = interaction.client.get_cog("Verification")
        await verify_cog.post_panel(channel)
        await interaction.response.send_message(view=notice(
            f"Verification set up. Panel posted in {channel.mention}; verified members get {role.mention}.\n"
            "-# Tip: hide your other channels from `@everyone` and allow them for the verified role.", "ok"),
            ephemeral=True)

    @app_commands.command(name="tickets", description="Configure the ticket system")
    @app_commands.describe(
        category="Discord category new ticket channels are created in",
        support_role="Staff role that can see and manage all tickets",
        log_channel="Channel that receives transcripts when tickets close",
    )
    async def tickets(self, interaction: discord.Interaction, category: discord.CategoryChannel,
                      support_role: discord.Role, log_channel: discord.TextChannel | None = None):
        g = interaction.guild
        await db.ensure_guild(g.id, g.name)
        await db.update_guild(g.id, ticket_category=category.id, support_role=support_role.id,
                              ticket_log_chan=log_channel.id if log_channel else None)
        await interaction.response.send_message(view=notice(
            f"Tickets will open in **{category.name}**, visible to {support_role.mention}.\n"
            "-# Next: add ticket types with `/ticketadmin addtype`, then post a panel with `/ticketadmin panel`.",
            "ok"), ephemeral=True)

    @app_commands.command(name="modlog", description="Set the moderation log channel")
    async def modlog(self, interaction: discord.Interaction, channel: discord.TextChannel):
        g = interaction.guild
        await db.ensure_guild(g.id, g.name)
        await db.update_guild(g.id, mod_log_channel=channel.id)
        await interaction.response.send_message(
            view=notice(f"Moderation actions will be logged in {channel.mention}.", "ok"), ephemeral=True)

    @app_commands.command(name="altdetection", description="Configure alt-account detection")
    @app_commands.describe(
        enabled="Scan members for signs of being an alt account",
        action="What happens when someone scores at or above the threshold",
        threshold="Risk score (10-100) that triggers the action. 50 is a good start",
        log_channel="Where alt reports are posted (defaults to the mod log)",
    )
    @app_commands.choices(action=[app_commands.Choice(name=v.capitalize(), value=k) for k, v in ALT_ACTIONS.items()])
    async def altdetection(self, interaction: discord.Interaction, enabled: bool,
                           action: app_commands.Choice[str] | None = None,
                           threshold: app_commands.Range[int, 10, 100] | None = None,
                           log_channel: discord.TextChannel | None = None):
        g = interaction.guild
        await db.ensure_guild(g.id, g.name)
        changes = {"alt_detection": int(enabled)}
        if action:
            changes["alt_action"] = action.value
        if threshold is not None:
            changes["alt_threshold"] = threshold
        if log_channel:
            changes["alt_log_channel"] = log_channel.id
        await db.update_guild(g.id, **changes)
        s = await db.get_guild(g.id)
        text = (f"Alt detection is **on**. Members scoring **{s['alt_threshold']}** or more: "
                f"{ALT_ACTIONS[s['alt_action']]}." if enabled else "Alt detection is **off**.")
        if enabled and not (s["alt_log_channel"] or s["mod_log_channel"]):
            text += "\n-# No report channel is set. Pass `log_channel` so staff can see reports."
        await interaction.response.send_message(view=notice(text, "ok"), ephemeral=True)


async def setup(bot: commands.Bot):
    await bot.add_cog(Setup(bot))
