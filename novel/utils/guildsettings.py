import discord

import config


def color(settings: dict | None) -> discord.Color:
    return discord.Color(settings["embed_color"] if settings else config.EMBED_COLOR)


def render(template: str, member: discord.Member) -> str:
    """Fill {user} {mention} {server} {count} placeholders in admin-written messages."""
    return (template
            .replace("{mention}", member.mention)
            .replace("{user}", member.display_name)
            .replace("{server}", member.guild.name)
            .replace("{count}", str(member.guild.member_count)))
