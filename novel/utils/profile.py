"""Novel's name, avatar and bio in one server (Discord's per-server bot profile), and the credit line.

Server admins change these on the settings site (Bot profile) or with /botprofile. Whatever they write, the bio
always ends with CREDIT, and the bot's global About Me (the application description) gets it too on every start.
The status is not here: Discord gives a bot one status for every server, so only the bot owner sets it (Bot page).
"""
import base64
import binascii
import logging

import discord
from discord.utils import MISSING

from database.db import db

log = logging.getLogger("profile")

CREDIT = "Made by wink & coop"
OLD_CREDITS = ("Made by @wjnq & @pxml",)        # earlier wording: swapped for CREDIT wherever it's found
SEP = "\n\n"
BIO_MAX = 190                                   # Discord's limit for a server profile bio
CUSTOM_MAX = BIO_MAX - len(SEP) - len(CREDIT)   # what's left for the server's own text
NICK_MAX = 32
ABOUT_MAX = 400                                 # Discord's limit for the application description
IMAGE_MAX = 8 * 1024 * 1024


def full_bio(custom: str | None) -> str:
    """The server's own text (if any), then the credit line."""
    custom = (custom or "").strip()[:CUSTOM_MAX].strip()
    return f"{custom}{SEP}{CREDIT}" if custom else CREDIT


def _strip_credits(text: str) -> str:
    for credit in (CREDIT, *OLD_CREDITS):
        text = text.replace(credit, "")
    return text.strip()


def clean_custom(custom: str | None) -> str | None:
    """Drop a credit line people pasted in themselves, so it isn't shown twice."""
    return _strip_credits(custom or "")[:CUSTOM_MAX].strip() or None


def image_kind(data: bytes) -> str | None:
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if data[:3] == b"\xff\xd8\xff":
        return "jpeg"
    if data[:4] == b"GIF8":
        return "gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return None


def check_image(data: bytes) -> bytes:
    """Raises ValueError with a message for people if Discord wouldn't take it as an avatar."""
    if len(data) > IMAGE_MAX:
        raise ValueError("Images can be up to 8 MB.")
    if not image_kind(data):
        raise ValueError("Use a PNG, JPEG, GIF or WebP image.")
    return data


def decode_image(value: str) -> bytes:
    """A data: URL (or bare base64) from the settings site -> image bytes."""
    if value.startswith("data:") and "," in value:
        value = value.split(",", 1)[1]
    try:
        data = base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError):
        raise ValueError("That image couldn't be read.")
    return check_image(data)


async def get(guild: discord.Guild) -> dict:
    me = guild.me
    row = await db.fetchone("SELECT bot_bio FROM guilds WHERE guild_id = %s", guild.id)
    custom = (row or {}).get("bot_bio") or ""
    return {
        "username": me.name,
        "nick": me.nick,
        "display": me.display_name,
        "avatar": me.display_avatar.url,
        "custom_avatar": bool(me.guild_avatar),
        "default_avatar": me._user.display_avatar.url,
        "bio": custom,
        "full_bio": full_bio(custom),
        "credit": CREDIT,
        "bio_max": CUSTOM_MAX,
        "nick_max": NICK_MAX,
    }


async def apply(guild: discord.Guild, *, nick: str | None = MISSING, bio: str | None = MISSING,
                avatar: bytes | None = MISSING, actor: str | None = None) -> dict:
    """Change the profile in one server. nick/bio None = back to normal; avatar None = the normal avatar.
    The bio sent to Discord is always the server's text plus the credit line."""
    fields = {}
    if nick is not MISSING:
        fields["nick"] = (nick or "").strip()[:NICK_MAX] or None
    if bio is not MISSING:
        bio = clean_custom(bio)
        fields["bio"] = full_bio(bio)
    if avatar is not MISSING:
        fields["avatar"] = check_image(avatar) if avatar is not None else None
    if fields:
        await guild.me.edit(reason=f"Bot profile changed by {actor}" if actor else "Bot profile changed", **fields)
    if bio is not MISSING:
        await db.execute("UPDATE guilds SET bot_bio = %s WHERE guild_id = %s", bio, guild.id)
    return await get(guild)


async def reset(guild: discord.Guild, actor: str | None = None) -> dict:
    """Back to the normal name, avatar and bio (the global About Me, which carries the credit)."""
    await guild.me.edit(nick=None, avatar=None, bio=None,
                        reason=f"Bot profile reset by {actor}" if actor else "Bot profile reset")
    await db.execute("UPDATE guilds SET bot_bio = NULL WHERE guild_id = %s", guild.id)
    return await get(guild)


async def ensure_credit(bot: discord.Client):
    """Make sure the bot's global About Me ends with the credit line. Adds it once, swaps an older wording for the
    current one, and leaves the rest of the About Me alone."""
    try:
        info = await bot.application_info()
        desc = (info.description or "").strip()
        if desc.endswith(CREDIT) and not any(old in desc for old in OLD_CREDITS):
            return
        rest = _strip_credits(desc)
        keep = ABOUT_MAX - len(SEP) - len(CREDIT)
        new = f"{rest[:keep].rstrip()}{SEP}{CREDIT}" if rest else CREDIT
        await info.edit(description=new)
        log.info("Set the credit line in the bot's About Me")
    except discord.HTTPException as e:
        log.warning("Couldn't add the credit line to the bot's About Me: %s", e)
