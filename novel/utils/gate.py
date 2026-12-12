"""Discord side of subscriptions: lock messages and the checks commands and buttons run before doing anything."""
import discord

import config
from utils import icons, plans
from utils.ui import card, link, row

LOCK_COLOR = discord.Color.from_rgb(250, 166, 26)

# Slash command (qualified name, or its first word) -> feature it needs. Anything not listed is free.
COMMAND_FEATURES = {
    "ticket": "tickets", "ticketadmin": "tickets", "setup tickets": "tickets",
    "setup verification": "verification", "verifypanel": "verification", "verify": "verification",
    "unverify": "verification",
    "setup altdetection": "alt_detection", "altcheck": "alt_detection",
    "setup modlog": "moderation",
    "botprofile": "bot_profile", "raidmode": "anti_raid", "trust": "trust",
    **{c: "moderation" for c in ("warn", "warnings", "clearwarnings", "timeout", "untimeout", "kick", "ban", "unban",
                                 "purge", "lock", "unlock", "slowmode", "userinfo", "serverinfo", "role")},
}


def feature_for(command_name: str) -> str | None:
    return COMMAND_FEATURES.get(command_name) or COMMAND_FEATURES.get(command_name.split(" ", 1)[0])


def plan_buttons() -> list[discord.ui.Button]:
    buttons = [link("View plans", f"{config.SITE_URL}/pricing", icons.e("star"))]
    if config.STORE_URL:
        buttons.append(link("Get a key", config.STORE_URL, icons.e("link")))
    return buttons


def plan_links() -> discord.ui.ActionRow:
    return row(*plan_buttons())


def locked_view(feature: str, st: dict) -> discord.ui.LayoutView:
    need = plans.TIER_NAMES[plans.needed_tier(feature)]
    title = f"Novel {need} needed" if st["tier"] or not st["ended"] else "Subscription ended"
    return card(f"{icons.t('lock')} {title}",
                plans.lock_message(feature, st) + "\nServer admins can redeem a key with **/subscription**.",
                color=LOCK_COLOR, rows=[plan_links()])


async def allowed(interaction: discord.Interaction, feature: str) -> bool:
    """True if the server's plan includes the feature. Otherwise tells the user why (ephemeral) and returns False."""
    if await plans.has(interaction.guild_id, feature):
        return True
    view = locked_view(feature, await plans.status(interaction.guild_id))
    if interaction.response.is_done():
        await interaction.followup.send(view=view, ephemeral=True)
    else:
        await interaction.response.send_message(view=view, ephemeral=True)
    return False


class GatedTree(discord.app_commands.CommandTree):
    async def interaction_check(self, interaction: discord.Interaction) -> bool:
        if interaction.type != discord.InteractionType.application_command or not interaction.guild_id:
            return True
        try:
            command = interaction.command
        except Exception:  # unknown command; let the tree report it
            return True
        feature = feature_for(command.qualified_name) if command else None
        return True if feature is None else await allowed(interaction, feature)
