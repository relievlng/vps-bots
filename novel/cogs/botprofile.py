"""/botprofile: Novel's name, avatar and bio in this server. The settings site's Bot profile page does the same."""
import discord
from discord import app_commands
from discord.ext import commands
from discord.utils import MISSING

import config
from utils import icons, profile
from utils.ui import card, link, notice, row


def _view(p: dict, gid: int, title: str = "Bot profile") -> discord.ui.LayoutView:
    return card(title, f"**{p['display']}**\n{p['full_bio']}", color=config.EMBED_COLOR, thumbnail=p["avatar"],
                fields=[("Name", p["nick"] or f"{p['username']} (normal)"),
                        ("Avatar", "Custom for this server" if p["custom_avatar"] else "Normal")],
                footer="Only this server sees these. The status is the same in every server.",
                rows=[row(link("Edit on the website", f"{config.SITE_URL}/servers/{gid}#profile", icons.e("settings")))])


@app_commands.guild_only()
@app_commands.default_permissions(manage_guild=True)
class BotProfile(commands.GroupCog, group_name="botprofile",
                 group_description="Change Novel's name, avatar and bio in this server"):
    def __init__(self, bot: commands.Bot):
        self.bot = bot

    @app_commands.command(name="view", description="Show Novel's name, avatar and bio in this server")
    async def view(self, interaction: discord.Interaction):
        p = await profile.get(interaction.guild)
        await interaction.response.send_message(view=_view(p, interaction.guild_id), ephemeral=True)

    @app_commands.command(name="set", description="Change Novel's name, avatar or bio in this server")
    @app_commands.describe(name="Novel's name in this server (up to 32 characters)",
                           avatar="A PNG, JPEG, GIF or WebP image, up to 8 MB",
                           bio=f"Shown above \"{profile.CREDIT}\" (up to {profile.CUSTOM_MAX} characters)")
    async def set_profile(self, interaction: discord.Interaction, name: app_commands.Range[str, 1, 32] | None = None,
                  avatar: discord.Attachment | None = None,
                  bio: app_commands.Range[str, 1, profile.CUSTOM_MAX] | None = None):
        if name is None and avatar is None and bio is None:
            await interaction.response.send_message(
                view=notice("Give a name, an avatar or a bio to change.", "warn"), ephemeral=True)
            return
        await interaction.response.defer(ephemeral=True, thinking=True)
        image = MISSING
        if avatar is not None:
            if avatar.size > profile.IMAGE_MAX:
                await interaction.followup.send(view=notice("Images can be up to 8 MB.", "bad"), ephemeral=True)
                return
            image = await avatar.read()
        try:
            p = await profile.apply(interaction.guild, nick=name if name is not None else MISSING,
                                    bio=bio if bio is not None else MISSING, avatar=image,
                                    actor=str(interaction.user))
        except ValueError as e:
            await interaction.followup.send(view=notice(str(e), "bad"), ephemeral=True)
            return
        except discord.HTTPException as e:
            await interaction.followup.send(view=notice(f"Discord refused that: {e.text or e.status}", "bad"),
                                            ephemeral=True)
            return
        await interaction.followup.send(view=_view(p, interaction.guild_id, "Bot profile updated"),
                                        ephemeral=True)

    @app_commands.command(name="reset", description="Put Novel's name, avatar and bio back to normal in this server")
    async def reset(self, interaction: discord.Interaction):
        await interaction.response.defer(ephemeral=True, thinking=True)
        try:
            p = await profile.reset(interaction.guild, actor=str(interaction.user))
        except discord.HTTPException as e:
            await interaction.followup.send(view=notice(f"Discord refused that: {e.text or e.status}", "bad"),
                                            ephemeral=True)
            return
        await interaction.followup.send(view=_view(p, interaction.guild_id, "Bot profile reset"), ephemeral=True)


async def setup(bot: commands.Bot):
    await bot.add_cog(BotProfile(bot))
