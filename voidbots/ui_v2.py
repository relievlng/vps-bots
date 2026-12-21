"""Shared Components V2 cards and icon set for all four bots.

Every bot builds its messages with :class:`Card` and decorates text with
:func:`icon`, so the main, customer, staff and void bots render the same way:
one accent-coloured container, a heading with an icon from ``emojis/``, then
fields, then a small footer line.

Icons come in one colour set per bot: ``set_theme(name, color, icons="purple")`` picks
``emojis/themes/<set>/``. The theme only changes the icons; cards look the same as before.

Card is plain data, so it is safe to build anywhere (including the loader's HTTP
thread). Turn it into something Discord accepts at the edge:

* ``card.view(*rows)`` -> ``discord.ui.LayoutView`` for ``send(view=...)``,
  ``edit(view=...)``, interaction responses and followups.
* ``card.payload()`` -> raw JSON body for REST / webhook calls.
* ``post_webhook(url, card)`` -> executes a webhook with the V2 flag set.

Discord rules for V2 messages: no ``content`` and no ``embeds`` on the same
message, at most 40 components and 4000 characters of text in total. Text in a
V2 message pings mentions the way ``content`` does (embeds never did), so
non-ephemeral sends pass ``allowed_mentions=NO_PINGS`` unless a ping is wanted.
"""
from __future__ import annotations

import hashlib
import logging
import os
from datetime import datetime
from typing import Iterable, List, Optional, Sequence, Union
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import aiohttp
import discord

log = logging.getLogger("ui_v2")

FLAG_COMPONENTS_V2 = 1 << 15
TEXT_LIMIT = 4000
NO_PINGS = discord.AllowedMentions.none()

OK_COLOR = 0x2ECC71
ERROR_COLOR = 0xE74C3C
WARN_COLOR = 0xE67E22
INFO_COLOR = 0x5865F2

EMOJI_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "emojis")
THEME_DIR = os.path.join(EMOJI_DIR, "themes")

# ─── THEME ────────────────────────────────────────────────────────────────────

class Theme:
    """Who is talking: footer name, default accent colour and icon set."""

    __slots__ = ("name", "color", "icons", "logo_url")

    def __init__(self) -> None:
        self.name: str = ""
        self.color: Optional[int] = None
        self.icons: str = ""
        self.logo_url: Optional[str] = None


THEME = Theme()
ICON_SETS = ("purple", "pink", "blue", "green")


def set_theme(name: str, color: Colorish = None, icons: str = "", *,
              logo_url: Optional[str] = None) -> Theme:
    """Set this bot's look. Call once at import, before any card is built.

    ``icons`` is a folder in ``emojis/themes`` (purple, pink, blue, green). A
    missing set falls back to the original navy icons.
    """
    THEME.name = name or ""
    THEME.color = _accent(color)
    if icons and not os.path.isdir(os.path.join(THEME_DIR, icons)):
        log.warning("icon set %r not found in %s, using the default icons", icons, THEME_DIR)
        icons = ""
    THEME.icons = icons or ""
    THEME.logo_url = logo_url or None
    return THEME


def theme_color(default: Optional[int] = None) -> Optional[int]:
    """This bot's accent colour (or ``default`` before set_theme)."""
    return THEME.color if THEME.color is not None else default


# ─── ICON SET ─────────────────────────────────────────────────────────────────
# Rounded strokes with a light-to-dark gradient (Lucide shapes). Key -> file stem
# in emojis/ (a .png is used as-is, a .svg is rendered by cairosvg). The themed
# copies in emojis/themes/<set>/ have the same stems.

ICON_FILES = {
    # feedback (green / red / amber in every set)
    "ok":        "yes",
    "error":     "no",
    "warn":      "triangle",
    "info":      "info",
    # layout
    "dot":       "dotblue",
    "arrow":     "arrow",
    "list":      "list",
    "link":      "link",
    "pin":       "pin",
    # licensing / security
    "key":       "key",
    "lock":      "lock",
    "shield":    "shield",
    "verify":    "verify",
    "alert":     "ac",
    "ban":       "ban",
    "chip":      "chip",
    "globe":     "globe",
    "user":      "user",
    "eye":       "eye",
    # tickets / staff
    "ticket":    "support",
    "chat":      "clash",
    "card":      "card",
    "refresh":   "refresh",
    "bell":      "bell",
    "gear":      "gear",
    "rules":     "rules",
    "note":      "edit",
    "file":      "description",
    "trash":     "trash",
    "bolt":      "bolt",
    "logout":    "logout",
    "chart":     "vpn",
    "bug":       "bug",
    # misc
    "clock":     "clock",
    "calendar":  "calendar",
    "crown":     "crown",
    "camera":    "camera",
    "wave":      "wave",
    "handshake": "handshake",
    "heart":     "heath",
    "angry":     "angry",
    # added 2026-12: media spaces, /embed, panels
    "hash":      "hash",
    "mic":       "mic",
    "folder":    "folder",
    "tag":       "tag",
    "plus":      "plus",
    "image":     "image",
    "send":      "send",
    "sparkles":  "sparkles",
    "megaphone": "megaphone",
    "star":      "star",
    "palette":   "palette",
    "users":     "users",
    "package":   "package",
    "download":  "download",
    "mail":      "mail",
    # added 2026-12-13: product panels
    "view":      "view",
    "crosshair": "crosshair",
    "target":    "target",
    "car":       "car",
    "move":      "move",
}

# Other names for the same icons (older panel code uses some of these).
ICON_ALIASES = {
    "yes": "ok", "no": "error", "cross": "error", "triangle": "warn", "warning": "warn",
    "support": "ticket", "description": "file", "ac": "alert", "vpn": "chart",
    "heath": "heart", "clash": "chat", "edit": "note", "dotblue": "dot",
    "voice": "mic", "channel": "hash", "text": "hash", "category": "folder", "role": "tag",
    "add": "plus", "picture": "image", "announce": "megaphone", "announcement": "megaphone",
    "sparkle": "sparkles", "members": "users", "product": "package", "loader": "download",
    "dm": "mail", "email": "mail", "settings": "gear", "stats": "chart", "time": "clock",
}

STATUS_ICONS = {"active": "ok", "banned": "ban", "revoked": "error", "expired": "clock"}
PRODUCT_ICONS = {"private": "lock", "public": "globe", "lifetime": "crown", "trial": "clock"}

LOGO_KEY = "__logo__"       # the bot's own avatar, uploaded as an emoji for footers
_loaded: dict = {}          # file stem -> "<:name:id>"
_warned: set = set()


def _stem(key: str) -> Optional[str]:
    key = ICON_ALIASES.get(key, key)
    stem = ICON_FILES.get(key)
    if stem is None and key not in _warned:
        _warned.add(key)
        log.warning("unknown icon key %r", key)
    return stem


def icon(key: Optional[str], sep: str = " ") -> str:
    """Return the icon's emoji markup followed by ``sep``, or "" if it isn't uploaded yet.

    ``icon("logo")`` is the bot's own avatar (falls back to the dot icon).
    """
    if not key:
        return ""
    if key == "logo":
        em = _loaded.get(LOGO_KEY)
        return f"{em}{sep}" if em else icon("dot", sep)
    stem = _stem(key)
    em = _loaded.get(stem) if stem else None
    return f"{em}{sep}" if em else ""


def has_icon(key: Optional[str]) -> bool:
    return bool(icon(key, sep=""))


def partial_emoji(key: Optional[str]) -> Optional[discord.PartialEmoji]:
    """Icon as a PartialEmoji for buttons and select options (None if not uploaded)."""
    em = icon(key, sep="")
    return discord.PartialEmoji.from_str(em) if em else None


def emoji_obj(key: Optional[str]) -> Optional[dict]:
    """Icon as a raw API emoji object for hand-built component JSON."""
    pe = partial_emoji(key)
    if pe is None or pe.id is None:
        return None
    return {"id": str(pe.id), "name": pe.name, "animated": pe.animated}


def status_icon(status: str, sep: str = " ") -> str:
    return icon(STATUS_ICONS.get(status, "info"), sep)


def product_icon(product: Optional[str], sep: str = " ") -> str:
    return icon(PRODUCT_ICONS.get(product or "", "key"), sep)


def _icon_path(stem: str) -> Optional[str]:
    if THEME.icons:
        themed = os.path.join(THEME_DIR, THEME.icons, f"{stem}.png")
        if os.path.isfile(themed):
            return themed
    base = os.path.join(EMOJI_DIR, f"{stem}.png")
    return base if os.path.isfile(base) else None


def _icon_source(stem: str) -> Optional[tuple]:
    """(source bytes for hashing, png bytes for upload) for one icon file."""
    png_path = _icon_path(stem)
    if png_path:
        with open(png_path, "rb") as fh:
            data = fh.read()
        return data, data
    svg_path = os.path.join(EMOJI_DIR, f"{stem}.svg")
    if not os.path.isfile(svg_path):
        log.warning("no %s.png or %s.svg in %s", stem, stem, EMOJI_DIR)
        return None
    with open(svg_path, "rb") as fh:
        src = fh.read()
    try:
        import cairosvg
    except Exception as ex:  # cairosvg or the native cairo library is missing
        if "cairosvg" not in _warned:
            _warned.add("cairosvg")
            log.warning("cairosvg unavailable, SVG icons skipped (add a .png instead): %s",
                        str(ex).splitlines()[0])
        return None
    try:
        png = cairosvg.svg2png(bytestring=src, output_width=128, output_height=128)
    except Exception as ex:
        log.warning("could not render %s.svg: %s", stem, ex)
        return None
    return src, png


async def _avatar_png(client: discord.Client) -> Optional[bytes]:
    user = client.user
    if user is None:
        return None
    asset = user.display_avatar
    try:
        asset = asset.replace(size=128, format="png")
    except Exception:
        pass
    return await asset.read()


async def sync_emojis(client: discord.Client) -> tuple:
    """Make sure this bot's application owns every icon, then load them.

    Each bot is its own application and can only use its own application emojis,
    so every bot runs this once at startup. Names carry a short hash of the
    file (``key_1a2b3c``): a changed icon or icon set uploads a fresh copy on the
    next boot, and unchanged icons cost one list call. Old copies are kept, so
    messages posted before still show their icons. The bot's avatar is uploaded
    too, for the footer brand line. Returns ``(loaded, created)``.
    """
    try:
        existing = {e.name: e for e in await client.fetch_application_emojis()}
    except Exception as ex:
        log.warning("could not list application emojis: %s", ex)
        return 0, 0

    created = 0
    todo = []
    for stem in sorted(set(ICON_FILES.values())):
        src = _icon_source(stem)
        if src is None:
            continue
        name = f"{stem}_{hashlib.sha1(src[0]).hexdigest()[:6]}"
        em = existing.get(name)
        if em is None:
            todo.append((stem, name, src[1]))
            # Until the new copy is up (or if uploading fails), use an older copy of the same icon.
            older = [e for n, e in existing.items() if n.startswith(stem + "_") and len(n) == len(stem) + 7]
            if older:
                _loaded[stem] = f"<:{stem}:{older[0].id}>"
            continue
        # Discord draws custom emoji by id; the short name keeps hover text clean
        # and saves characters against the 4000-char message cap.
        _loaded[stem] = f"<:{stem}:{em.id}>"
    for stem, name, png in todo:
        try:
            em = await client.create_application_emoji(name=name, image=png)
            created += 1
            _loaded[stem] = f"<:{stem}:{em.id}>"
        except discord.HTTPException as ex:
            log.warning("could not upload icon %s: %s", name, ex)

    try:
        # Named after the avatar's id, not the picture bytes: Discord's CDN can send the same avatar
        # re-encoded, and a bytes hash would upload a new copy on every restart.
        avatar = client.user.display_avatar if client.user else None
        key = getattr(avatar, "key", None)
        name = f"logo_{hashlib.sha1(str(key).encode()).hexdigest()[:6]}" if key else None
        em = existing.get(name) if name else None
        if em is None:
            data = await _avatar_png(client)
            if data and len(data) < 256_000:
                name = name or f"logo_{hashlib.sha1(data).hexdigest()[:6]}"
                em = await client.create_application_emoji(name=name, image=data)
                created += 1
        if em is not None:
            _loaded[LOGO_KEY] = f"<:logo:{em.id}>"
    except Exception as ex:
        log.warning("could not load the bot's avatar as an icon: %s", ex)

    log.info("icons ready: %d loaded, %d uploaded (set: %s)", len(_loaded), created, THEME.icons or "default")
    return len(_loaded), created



# ─── CARD ─────────────────────────────────────────────────────────────────────

Colorish = Union[discord.Colour, int, None]


def _accent(color: Colorish) -> Optional[int]:
    if color is None:
        return None
    return color.value if isinstance(color, discord.Colour) else int(color)


def _is_blank(s: Optional[str]) -> bool:
    return not s or not str(s).replace("​", "").strip()


class Card:
    """An embed-shaped message rendered as one Components V2 container.

    Mirrors the Embed calls the bots already used (``add_field``,
    ``set_footer``, ``set_thumbnail``, ``set_image``, ``set_author``,
    ``timestamp``) and adds ``icon`` for the heading and ``add_text`` for
    extra paragraphs after the fields.
    """

    def __init__(
        self,
        title: Optional[str] = None,
        description: Optional[str] = None,
        *,
        color: Colorish = None,
        colour: Colorish = None,
        icon: Optional[str] = None,
        url: Optional[str] = None,
        timestamp: Optional[datetime] = None,
    ) -> None:
        self.title = title
        self.description = description
        self.color = color if color is not None else colour
        self.icon = icon
        self.url = url
        self.timestamp = timestamp
        self.fields: List[list] = []
        self.footer: Optional[str] = None
        self.thumbnail: Optional[str] = None
        self.image: Optional[str] = None
        self.author: Optional[str] = None
        self.texts: List[str] = []
        self.files: List[str] = []

    @property
    def colour(self) -> Colorish:
        return self.color

    @colour.setter
    def colour(self, value: Colorish) -> None:
        self.color = value

    def add_field(self, *, name: str, value: str, inline: bool = False) -> "Card":
        self.fields.append([name, value, inline])
        return self

    def insert_field_at(self, index: int, *, name: str, value: str, inline: bool = False) -> "Card":
        self.fields.insert(index, [name, value, inline])
        return self

    def clear_fields(self) -> "Card":
        self.fields.clear()
        return self

    def add_text(self, text: str) -> "Card":
        """Add a free paragraph after the fields."""
        if not _is_blank(text):
            self.texts.append(str(text))
        return self

    def add_file(self, filename: str) -> "Card":
        """Show an uploaded attachment (pass the same ``discord.File`` to send).

        V2 messages only display attachments that a component points at.
        """
        self.files.append(f"attachment://{filename}")
        return self

    def set_footer(self, *, text: Optional[str] = None, icon_url: Optional[str] = None) -> "Card":
        self.footer = text
        return self

    def set_thumbnail(self, *, url: Optional[str]) -> "Card":
        self.thumbnail = str(url) if url else None
        return self

    def set_image(self, *, url: Optional[str]) -> "Card":
        self.image = str(url) if url else None
        return self

    def set_author(self, *, name: str, url: Optional[str] = None, icon_url: Optional[str] = None) -> "Card":
        self.author = name
        return self

    # ── rendering ──

    def _fields_text(self) -> str:
        lines: List[str] = []
        for name, value, inline in self.fields:
            name = "" if _is_blank(name) else str(name).strip()
            value = "" if value is None else str(value)
            if not name and _is_blank(value):
                continue  # embed spacer field
            if inline and "\n" not in value and not value.startswith("```"):
                lines.append(f"**{name}:** {value}" if name else value)
                continue
            if lines and lines[-1] != "":
                lines.append("")
            if name:
                lines.append(f"**{name}**")
            lines.append(value)
            lines.append("")
        while lines and lines[-1] == "":
            lines.pop()
        return "\n".join(lines)

    def _blocks(self) -> List[list]:
        """Card as ordered blocks: ["head"|"text", str], ["sep"], ["image", url]."""
        head: List[str] = []
        if self.author:
            head.append(f"-# {self.author}")
        if self.title:
            title = f"[{self.title}]({self.url})" if self.url else str(self.title)
            head.append(f"### {icon(self.icon)}{title}")
        if not _is_blank(self.description):
            lead = "" if self.title else icon(self.icon)
            head.append(f"{lead}{self.description}")

        blocks: List[list] = []
        if head:
            blocks.append(["head", "\n".join(head)])
        fields = self._fields_text()
        if fields:
            if blocks:
                blocks.append(["sep"])
            blocks.append(["text", fields])
        for t in self.texts:
            blocks.append(["text", t])
        if self.image:
            blocks.append(["image", self.image])
        for f in self.files:
            blocks.append(["file", f])

        foot = []
        if not _is_blank(self.footer):
            foot.append(str(self.footer))
        if self.timestamp:
            foot.append(discord.utils.format_dt(self.timestamp, "f"))
        if foot:
            blocks.append(["sep"])
            blocks.append(["text", "-# " + " • ".join(foot)])
        if not blocks:
            blocks.append(["text", "​"])
        return blocks

    def container(self, blocks: Optional[List[list]] = None) -> discord.ui.Container:
        items: list = []
        for b in blocks if blocks is not None else _fit([self._blocks()])[0]:
            kind = b[0]
            if kind == "head" and self.thumbnail:
                items.append(discord.ui.Section(
                    discord.ui.TextDisplay(b[1]), accessory=discord.ui.Thumbnail(self.thumbnail)))
            elif kind in ("head", "text"):
                items.append(discord.ui.TextDisplay(b[1]))
            elif kind == "sep":
                items.append(discord.ui.Separator(spacing=discord.SeparatorSpacing.small))
            elif kind == "image":
                items.append(discord.ui.MediaGallery(discord.MediaGalleryItem(b[1])))
            elif kind == "file":
                items.append(discord.ui.File(b[1]))
        return discord.ui.Container(*items, accent_colour=_accent(self.color))

    def to_component(self, blocks: Optional[List[list]] = None) -> dict:
        comps: list = []
        for b in blocks if blocks is not None else _fit([self._blocks()])[0]:
            kind = b[0]
            if kind == "head" and self.thumbnail:
                comps.append({"type": 9, "components": [{"type": 10, "content": b[1]}],
                              "accessory": {"type": 11, "media": {"url": self.thumbnail}}})
            elif kind in ("head", "text"):
                comps.append({"type": 10, "content": b[1]})
            elif kind == "sep":
                comps.append({"type": 14, "divider": True, "spacing": 1})
            elif kind == "image":
                comps.append({"type": 12, "items": [{"media": {"url": b[1]}}]})
            elif kind == "file":
                comps.append({"type": 13, "file": {"url": b[1]}})
        out = {"type": 17, "components": comps}
        accent = _accent(self.color)
        if accent is not None:
            out["accent_color"] = accent
        return out

    def view(self, *rows, timeout: Optional[float] = None, mention: Optional[str] = None) -> discord.ui.LayoutView:
        """LayoutView with this card, then ``rows`` (ActionRows, buttons, selects)."""
        return layout(self, *rows, timeout=timeout, mention=mention)

    def payload(self) -> dict:
        return payload(self)


def _fit(block_lists: List[List[list]], limit: int = TEXT_LIMIT) -> List[List[list]]:
    """Trim the longest text blocks until all cards together fit Discord's text cap."""
    texts = [b for blocks in block_lists for b in blocks if b[0] in ("head", "text")]
    over = sum(len(b[1]) for b in texts) - limit
    while over > 0 and texts:
        big = max(texts, key=lambda b: len(b[1]))
        if len(big[1]) <= 20:
            break
        keep = max(10, len(big[1]) - over - 8)
        cut = big[1][:keep].rstrip()
        if cut.count("```") % 2:
            cut += "\n```"
        big[1] = cut + "\n…"
        over = sum(len(b[1]) for b in texts) - limit
    return block_lists


_ROW_TYPES = {
    discord.ComponentType.button,
    discord.ComponentType.select,
    discord.ComponentType.user_select,
    discord.ComponentType.role_select,
    discord.ComponentType.mentionable_select,
    discord.ComponentType.channel_select,
}


def layout(*parts, timeout: Optional[float] = None, mention: Optional[str] = None) -> discord.ui.LayoutView:
    """Build one LayoutView from cards and interactive parts, in order.

    ``parts`` may be Cards, ActionRows (or ActionRow subclasses), bare
    buttons/selects (wrapped in their own row), lists of buttons (one row), or
    any other top-level V2 item. ``mention`` puts a ping line above everything,
    the way ``content=`` used to sit above an embed.
    """
    cards = [p for p in parts if isinstance(p, Card)]
    fitted = iter(_fit([c._blocks() for c in cards]))
    view = discord.ui.LayoutView(timeout=timeout)
    if mention:
        view.add_item(discord.ui.TextDisplay(mention))
    for p in parts:
        if p is None:
            continue
        if isinstance(p, Card):
            view.add_item(p.container(next(fitted)))
        elif isinstance(p, (list, tuple)):
            view.add_item(discord.ui.ActionRow(*p))
        elif isinstance(p, discord.ui.Item) and p.type in _ROW_TYPES:
            view.add_item(discord.ui.ActionRow(p))
        else:
            view.add_item(p)
    return view


def stack(*cards: Card, timeout: Optional[float] = None) -> discord.ui.LayoutView:
    """Several cards in one message (what ``embeds=[...]`` used to do)."""
    return layout(*cards, timeout=timeout)


def payload(*cards: Card) -> dict:
    """Raw message body (REST / webhooks) for one or more cards."""
    fitted = _fit([c._blocks() for c in cards])
    return {
        "flags": FLAG_COMPONENTS_V2,
        "components": [c.to_component(b) for c, b in zip(cards, fitted)],
        "allowed_mentions": {"parse": []},
    }


def with_components(url: str) -> str:
    """Webhooks ignore components unless the URL asks for them."""
    parts = urlsplit(url)
    query = dict(parse_qsl(parts.query))
    query["with_components"] = "true"
    return urlunsplit(parts._replace(query=urlencode(query)))


async def post_webhook(url: Optional[str], *cards: Card, username: Optional[str] = None,
                       avatar_url: Optional[str] = None) -> bool:
    """Execute a webhook with one or more cards. Returns True on success."""
    if not url or not cards:
        return False
    body = payload(*cards)
    if username:
        body["username"] = username
    if avatar_url:
        body["avatar_url"] = avatar_url
    try:
        async with aiohttp.ClientSession() as session:
            async with session.post(with_components(url), json=body) as resp:
                if resp.status in (200, 204):
                    return True
                log.warning("webhook post failed %s: %s", resp.status, (await resp.text())[:300])
    except Exception as ex:
        log.warning("webhook post failed: %s", ex)
    return False


async def reply(interaction: discord.Interaction, *parts, ephemeral: bool = True,
                allowed_mentions: Optional[discord.AllowedMentions] = None) -> None:
    """Send cards as the interaction's response, or as a followup if already answered."""
    view = layout(*parts)
    am = allowed_mentions or NO_PINGS
    if interaction.response.is_done():
        await interaction.followup.send(view=view, ephemeral=ephemeral, allowed_mentions=am)
    else:
        await interaction.response.send_message(view=view, ephemeral=ephemeral, allowed_mentions=am)


# ─── STANDARD CARDS ───────────────────────────────────────────────────────────

def ok_card(title: str, description: Optional[str] = None) -> Card:
    return Card(title, description, color=OK_COLOR, icon="ok")


def err_card(title: str, description: Optional[str] = None) -> Card:
    return Card(title, description, color=ERROR_COLOR, icon="error")


def warn_card(title: str, description: Optional[str] = None) -> Card:
    return Card(title, description, color=WARN_COLOR, icon="warn")


def info_card(title: str, description: Optional[str] = None) -> Card:
    return Card(title, description, color=INFO_COLOR, icon="info")
