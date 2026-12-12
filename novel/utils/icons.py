"""The bot's icon set (application emojis built by tools/build_icons.py).

    icons.t("check")   -> "<:i_check:123>" for use inside message text
    icons.e("check_w") -> emoji object for a button (use the _w white versions on coloured buttons)
"""
import logging

import discord

log = logging.getLogger("icons")
PREFIX = "i_"

# Used if the emojis haven't been uploaded (or the bot isn't logged in, e.g. a one-off script)
FALLBACK = {
    "check": "✓", "cross": "✕", "alert": "!", "info": "i", "star": "★",
    "dot_low": "🟢", "dot_normal": "🔵", "dot_high": "🟠", "dot_urgent": "🔴",
}

_emojis: dict[str, discord.Emoji] = {}


async def load(client: discord.Client):
    try:
        emojis = await client.fetch_application_emojis()
    except discord.HTTPException as e:
        log.warning("Couldn't load application emojis, using plain symbols: %s", e)
        return
    _emojis.clear()
    _emojis.update({x.name[len(PREFIX):]: x for x in emojis if x.name.startswith(PREFIX)})
    log.info("Loaded %s icons", len(_emojis))


def t(name: str) -> str:
    """Icon for message text. Empty string if there's no icon or fallback."""
    emoji = _emojis.get(name) or _emojis.get(name.removesuffix("_w"))
    return str(emoji) if emoji else FALLBACK.get(name.removesuffix("_w"), "")


def e(name: str) -> discord.Emoji | str | None:
    """Icon for a button or select option."""
    return _emojis.get(name) or _emojis.get(name.removesuffix("_w")) or FALLBACK.get(name.removesuffix("_w"))
