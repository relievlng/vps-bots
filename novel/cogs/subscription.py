"""/subscription (plan status and key redemption) and reminder DMs before and after a plan ends."""
import logging

import discord
from discord import app_commands, ui
from discord.ext import commands, tasks

import config
from database.db import db
from utils import icons, plans
from utils.gate import LOCK_COLOR, plan_buttons, plan_links
from utils.ui import card, notice, row

log = logging.getLogger("subscription")
REMIND_DAYS = 3  # paid plans get a reminder this many days before they end (trials: 1 day)


def status_view(guild: discord.Guild, st: dict) -> ui.LayoutView:
    feats = {f: plans.tier_rank(st["tier"]) >= plans.tier_rank(t) for f, t in plans.FEATURES.items()}
    lines = "\n".join(f"{icons.t('check') if on else icons.t('lock')} {plans.FEATURE_NAMES[f]}"
                      for f, on in feats.items())
    when = ""
    if st["active"] and not st["lifetime"]:
        when = f"\nEnds {discord.utils.format_dt(st['expires_at'].astimezone(), 'R')}"
    elif st["ended"]:
        when = f"\nEnded {discord.utils.format_dt(st['expires_at'].astimezone(), 'R')}"
    redeem = ui.Button(label="Redeem key", style=discord.ButtonStyle.success, emoji=icons.e("plus"))

    async def open_modal(interaction: discord.Interaction):
        await interaction.response.send_modal(RedeemModal())
    redeem.callback = open_modal
    return card(f"Novel subscription · {guild.name}", f"**{plans.describe(st)}**{when}",
                color=discord.Color.green() if st["active"] else LOCK_COLOR,
                thumbnail=guild.icon.url if guild.icon else None, fields=[("Features", lines)],
                rows=[row(redeem, *plan_buttons())], timeout=600)


class RedeemModal(ui.Modal, title="Redeem a Novel key"):
    code = ui.TextInput(label="Key", placeholder="NOVEL-XXXX-XXXX-XXXX", min_length=12, max_length=40)

    async def on_submit(self, interaction: discord.Interaction):
        ok, message = await plans.redeem(interaction.guild_id, self.code.value, interaction.user.id)
        if ok:
            log.info("%s redeemed a key on %s", interaction.user, interaction.guild)
        await interaction.response.send_message(view=notice(message, "ok" if ok else "bad"), ephemeral=True)


class Subscription(commands.Cog):
    def __init__(self, bot: commands.Bot):
        self.bot = bot

    async def cog_load(self):
        self.reminders.start()

    async def cog_unload(self):
        self.reminders.cancel()

    @app_commands.command(name="subscription", description="See this server's Novel plan or redeem a key")
    @app_commands.guild_only()
    @app_commands.default_permissions(manage_guild=True)
    async def subscription(self, interaction: discord.Interaction, key: str | None = None):
        if key:
            ok, message = await plans.redeem(interaction.guild_id, key, interaction.user.id)
            return await interaction.response.send_message(view=notice(message, "ok" if ok else "bad"), ephemeral=True)
        st = await plans.status(interaction.guild_id, fresh=True)
        await interaction.response.send_message(view=status_view(interaction.guild, st), ephemeral=True)

    # ─── Reminders ─────────────────────────────────────────────────────────
    async def _contact(self, guild_id: int) -> discord.abc.User | None:
        row = await db.fetchone("SELECT invited_by FROM bot_invites WHERE guild_id = %s", guild_id)
        guild = self.bot.get_guild(guild_id)
        uid = (row or {}).get("invited_by") or (guild.owner_id if guild else None)
        if not uid:
            return None
        try:
            return self.bot.get_user(uid) or await self.bot.fetch_user(uid)
        except discord.HTTPException:
            return None

    async def _dm(self, guild_id: int, title: str, body: str):
        user = await self._contact(guild_id)
        guild = self.bot.get_guild(guild_id)
        if not user or not guild:
            return
        try:
            await user.send(view=card(title, body, color=LOCK_COLOR, thumbnail=guild.icon.url if guild.icon else None,
                                      rows=[plan_links()]))
        except discord.HTTPException:
            pass

    @tasks.loop(minutes=30)
    async def reminders(self):
        soon = await db.fetchall(
            "SELECT guild_id, tier, source, expires_at FROM subscriptions WHERE reminded = 0 AND expires_at > NOW() "
            "AND expires_at < NOW() + INTERVAL IF(source = 'trial', 1, %s) DAY", REMIND_DAYS)
        for s in soon:
            await db.execute("UPDATE subscriptions SET reminded = 1 WHERE guild_id = %s", s["guild_id"])
            guild = self.bot.get_guild(s["guild_id"])
            if not guild:
                continue
            what = "free trial" if s["source"] == "trial" else f"{plans.TIER_NAMES[s['tier']]} plan"
            await self._dm(s["guild_id"], f"Your Novel {what} ends soon",
                           f"Novel's {what} on **{guild.name}** ends "
                           f"{discord.utils.format_dt(s['expires_at'].astimezone(), 'R')}. After that its features "
                           "lock until a key is redeemed with **/subscription** in the server.")
        ended = await db.fetchall("SELECT guild_id, tier, source FROM subscriptions WHERE ended_notice = 0 "
                                  "AND expires_at <= NOW()")
        for s in ended:
            await db.execute("UPDATE subscriptions SET ended_notice = 1 WHERE guild_id = %s", s["guild_id"])
            plans.invalidate(s["guild_id"])
            guild = self.bot.get_guild(s["guild_id"])
            if not guild:
                continue
            what = "free trial" if s["source"] == "trial" else f"{plans.TIER_NAMES[s['tier']]} plan"
            log.info("Plan ended for %s (%s)", guild.name, guild.id)
            await self._dm(s["guild_id"], f"Your Novel {what} has ended",
                           f"Novel's features on **{guild.name}** are now locked. Your settings are kept, so "
                           "everything comes back as soon as you redeem a key with **/subscription**.")

    @reminders.before_loop
    async def _wait(self):
        await self.bot.wait_until_ready()


async def setup(bot: commands.Bot):
    await bot.add_cog(Subscription(bot))
