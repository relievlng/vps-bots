import asyncio
import logging
import os
import sys

# Embedded Python builds (python3xx._pth) don't add the script's folder to the import path
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import discord
from discord import app_commands
from discord.ext import commands

import config
from database.db import db
from utils import banlists, icons, plans, profile
from utils.gate import GatedTree
from utils.ui import card, link, notice, row
from web.internal import apply_presence, start_internal
from web.server import start_web

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
log = logging.getLogger("bot")

COGS = ["cogs.setup", "cogs.verification", "cogs.moderation", "cogs.tickets", "cogs.security", "cogs.subscription",
        "cogs.protection", "cogs.botprofile", "cogs.payment"]  # payment: last, so it can pause the others' jobs


class Bot(commands.Bot):
    def __init__(self):
        intents = discord.Intents.default()
        intents.members = True
        intents.message_content = True
        super().__init__(command_prefix=commands.when_mentioned, intents=intents, help_command=None,
                         tree_cls=GatedTree)
        self.web_runner = None
        self.internal_runner = None
        self.credit_checked = False

    async def setup_hook(self):
        await db.connect()
        log.info("Connected to MariaDB")
        await icons.load(self)
        for cog in COGS:
            await self.load_extension(cog)
        if config.DEV_GUILD_ID:
            # Remove guild-scoped copies from older versions so commands don't show twice
            guild = discord.Object(id=config.DEV_GUILD_ID)
            self.tree.clear_commands(guild=guild)
            await self.tree.sync(guild=guild)
        await self.tree.sync()
        self.web_runner = await start_web(self)
        log.info("Old ticket site on %s now redirects to %s", config.PUBLIC_URL, config.SITE_URL)
        self.internal_runner = await start_internal(self)
        log.info("Internal API on 127.0.0.1:%s", config.INTERNAL_PORT)

    async def close(self):
        for runner in (self.web_runner, self.internal_runner):
            if runner:
                await runner.cleanup()
        await banlists.close()
        await db.close()
        await super().close()

    async def on_ready(self):
        log.info("Logged in as %s (%s) in %d servers", self.user, self.user.id, len(self.guilds))
        for guild in self.guilds:
            await self.sync_guild(guild)
        await apply_presence(self)
        if not self.credit_checked:
            self.credit_checked = True
            await profile.ensure_credit(self)  # "Made by ..." in the bot's About Me

    async def sync_guild(self, guild: discord.Guild):
        await db.ensure_guild(guild.id, guild.name)
        await plans.start_trial(guild.id)
        await db.sync_members(guild.id, [(m.id, str(m)) for m in guild.members if not m.bot])

    async def on_guild_join(self, guild: discord.Guild):
        await self.sync_guild(guild)
        inviter = None
        try:
            async for entry in guild.audit_logs(limit=5, action=discord.AuditLogAction.bot_add):
                if entry.target and entry.target.id == self.user.id:
                    inviter = entry.user
                    break
        except discord.Forbidden:
            pass
        if inviter:
            await db.record_invite(guild.id, inviter.id)
            st = await plans.status(guild.id, fresh=True)
            plan = (f"\n\nYou're on a free **{plans.describe(st)}**. Redeem a key with **/subscription** to keep "
                    "everything unlocked after that." if st["trial"] else
                    f"\n\nPlan: **{plans.describe(st)}**." if st["active"] else
                    "\n\nThis server doesn't have a subscription yet. Redeem a key with **/subscription** to unlock "
                    "Novel's features.")
            try:
                await inviter.send(view=card(
                    f"Thanks for adding me to {guild.name}!",
                    "Set up verification, alt detection, tickets and moderation on the settings site, "
                    "or run **/setup** in your server." + plan,
                    color=config.EMBED_COLOR, thumbnail=guild.icon.url if guild.icon else None,
                    rows=[row(link("Open settings", f"{config.SITE_URL}/servers/{guild.id}", icons.e("settings")),
                              link("Your servers", f"{config.SITE_URL}/servers", icons.e("ticket")))]))
            except discord.HTTPException:
                pass
        log.info("Joined guild %s (%s), invited by %s", guild.name, guild.id, inviter)

    async def on_guild_update(self, before: discord.Guild, after: discord.Guild):
        if before.name != after.name:
            await db.ensure_guild(after.id, after.name)

    async def on_member_join(self, member: discord.Member):
        if not member.bot:
            await db.ensure_member(member.id, member.guild.id, str(member))


bot = Bot()


@bot.tree.error
async def on_app_command_error(interaction: discord.Interaction, error: app_commands.AppCommandError):
    if isinstance(error, app_commands.MissingPermissions):
        msg = "You don't have permission to use this command."
    elif isinstance(error, app_commands.BotMissingPermissions):
        msg = f"I'm missing permissions: {', '.join(error.missing_permissions)}"
    elif isinstance(error, app_commands.CheckFailure):
        msg = "You can't use this command here."
    else:
        log.exception("Command error", exc_info=error)
        msg = "Something went wrong running that command."
    if interaction.response.is_done():
        await interaction.followup.send(view=notice(msg, "bad"), ephemeral=True)
    else:
        await interaction.response.send_message(view=notice(msg, "bad"), ephemeral=True)


@bot.tree.command(name="invite", description="Get a link to add Novel to your own server")
async def invite(interaction: discord.Interaction):
    await interaction.response.send_message(view=card(
        "Add me to your server",
        "Verification with alt detection, tickets with transcripts and a web dashboard, and moderation tools.",
        color=config.EMBED_COLOR, thumbnail=interaction.client.user.display_avatar.url,
        rows=[row(link("Invite", config.INVITE_URL, icons.e("plus")), link("Settings", config.SITE_URL, icons.e("settings")),
                  link("My tickets", f"{config.SITE_URL}/tickets", icons.e("ticket")))]), ephemeral=True)


async def main():
    async with bot:
        await bot.start(config.DISCORD_TOKEN)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
