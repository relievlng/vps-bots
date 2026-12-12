"""Today's card builder (eyebrow, big titles, sections with buttons, brand footer).

Used by /embed (embed_builder.py) only: every bot's own messages use ui_v2's cards.

Shared Components V2 cards, themes and icon sets for the Void bots.

Every bot builds its messages with :class:`Card` and decorates text with
:func:`icon`, so the void, staff, customer and media bots render the same way:
one accent-coloured container, a heading with an icon, fields with small icon
bullets, buttons inside the card, then a branded footer line.

Each bot calls :func:`set_theme` once at import: its name (footer), its accent
colour (every card without a colour of its own) and its icon set. The icon sets
are the same drawings recoloured per bot (``emojis/themes/<set>/``, made by
``emojis/make_icons.py``) and every bot uploads its own set as application
emojis, so each server sees icons in its own bot's colour. The ok / error /
warning icons stay green / red / amber in every set.

Card is plain data, so it is safe to build anywhere (including the loader's HTTP
thread). Turn it into something Discord accepts at the edge:

* ``card.view(*rows)`` -> ``discord.ui.LayoutView`` for ``send(view=...)``,
  ``edit(view=...)``, interaction responses and followups. Rows passed here
  (ActionRows, buttons, selects) are drawn inside the card, above its footer.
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
from datetime import datetime, timezone
from typing import Iterable, List, Optional, Sequence, Union
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import aiohttp
import discord

log = logging.getLogger("ui_v2")

FLAG_COMPONENTS_V2 = 1 << 15
TEXT_LIMIT = 4000
COMPONENT_LIMIT = 40
NO_PINGS = discord.AllowedMentions.none()

OK_COLOR = 0x2ECC71
ERROR_COLOR = 0xE74C3C
WARN_COLOR = 0xE67E22
INFO_COLOR = 0x5865F2

# Icons, the theme and emoji loading come from ui_v2: one copy of the loaded icons per bot.
import ui_v2 as _base  # noqa: E402
from ui_v2 import (  # noqa: E402,F401
    FLAG_COMPONENTS_V2, TEXT_LIMIT, NO_PINGS, OK_COLOR, ERROR_COLOR, WARN_COLOR, INFO_COLOR,
    Colorish, _accent, _is_blank, Theme, THEME, ICON_SETS, set_theme, theme_color,
    ICON_FILES, ICON_ALIASES, STATUS_ICONS, PRODUCT_ICONS, LOGO_KEY, _stem, icon, has_icon,
    partial_emoji, emoji_obj, status_icon, product_icon, sync_emojis,
)
_loaded = _base._loaded


# ─── TEXT HELPERS ─────────────────────────────────────────────────────────────

def small(text: str) -> str:
    """Subtext (small grey lines)."""
    return "\n".join(f"-# {line}" if line.strip() else line for line in str(text).splitlines())


def quote(text: str) -> str:
    return "\n".join(f"> {line}" for line in str(text).splitlines())


def code(text: str, lang: str = "") -> str:
    return f"```{lang}\n{text}\n```"


def kv(name: str, value, key: Optional[str] = None) -> str:
    """One "icon **Name:** value" line."""
    return f"{icon(key or 'dot')}**{name}:** {value}"


def bar(value: float, total: float, width: int = 10) -> str:
    """Progress bar like ▰▰▰▰▱▱▱▱▱▱."""
    try:
        frac = max(0.0, min(1.0, float(value) / float(total))) if total else 0.0
    except (TypeError, ValueError):
        frac = 0.0
    filled = round(frac * width)
    return "▰" * filled + "▱" * (width - filled)


def ts(when, style: str = "R") -> str:
    """Discord timestamp markup from a datetime, unix seconds or ISO text ("" if unknown)."""
    if when is None or when == "":
        return ""
    try:
        if isinstance(when, datetime):
            dt = when
        elif isinstance(when, (int, float)):
            dt = datetime.fromtimestamp(float(when), tz=timezone.utc)
        else:
            dt = datetime.fromisoformat(str(when).replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return discord.utils.format_dt(dt, style)
    except Exception:
        return str(when)


def _has_lead_icon(s: str) -> bool:
    """True if the text already starts with an emoji (custom or unicode)."""
    s = s.lstrip()
    if s.startswith(("<:", "<a:")):
        return True
    return bool(s) and not s[0].isalnum() and ord(s[0]) > 0x2100


# ─── BUTTONS (plain data) ─────────────────────────────────────────────────────

_STYLES = {"primary": 1, "blurple": 1, "secondary": 2, "grey": 2, "gray": 2,
           "success": 3, "green": 3, "danger": 4, "red": 4, "link": 5}


class Button:
    """A button as plain data, for rows and section accessories inside a card.

    Give ``url`` for a link button; otherwise ``custom_id`` (the bot must handle
    that id itself, e.g. in ``on_interaction`` or a persistent view). ``icon`` is
    an icon key from this file; ``emoji`` is any emoji text.
    """

    __slots__ = ("label", "custom_id", "url", "style", "icon", "emoji", "disabled")

    def __init__(self, label: Optional[str] = None, *, custom_id: Optional[str] = None,
                 url: Optional[str] = None, style: str = "secondary", icon: Optional[str] = None,
                 emoji: Optional[str] = None, disabled: bool = False) -> None:
        self.label = label
        self.custom_id = custom_id
        self.url = url
        self.style = "link" if url else (style or "secondary")
        self.icon = icon
        self.emoji = emoji
        self.disabled = disabled

    def _emoji(self) -> Optional[discord.PartialEmoji]:
        if self.icon:
            pe = partial_emoji(self.icon)
            if pe is not None:
                return pe
        if self.emoji:
            return discord.PartialEmoji.from_str(self.emoji) if isinstance(self.emoji, str) else self.emoji
        return None

    def _style_value(self) -> int:
        return 5 if self.url else _STYLES.get(str(self.style).lower(), 2)

    def ui(self) -> discord.ui.Button:
        return discord.ui.Button(
            label=(str(self.label)[:80] if self.label else None),
            style=discord.ButtonStyle(self._style_value()),
            custom_id=None if self.url else self.custom_id,
            url=self.url,
            emoji=self._emoji(),
            disabled=self.disabled,
        )

    def json(self) -> dict:
        out: dict = {"type": 2, "style": self._style_value()}
        if self.label:
            out["label"] = str(self.label)[:80]
        if self.url:
            out["url"] = self.url
        else:
            out["custom_id"] = self.custom_id
        em = self._emoji()
        if em is not None:
            out["emoji"] = ({"id": str(em.id), "name": em.name, "animated": em.animated}
                            if em.id else {"name": em.name})
        if self.disabled:
            out["disabled"] = True
        return out


# ─── CARD ─────────────────────────────────────────────────────────────────────

class Card:
    """An embed-shaped message rendered as one Components V2 container.

    Mirrors the Embed calls the bots already used (``add_field``,
    ``set_footer``, ``set_thumbnail``, ``set_image``, ``set_author``,
    ``timestamp``) and adds:

    * ``icon`` for the heading, ``big=True`` for a larger heading (panels),
      ``eyebrow`` for a small line above the heading;
    * ``add_text`` / ``add_small`` paragraphs, ``add_section`` (text with a
      button or picture on the right), ``add_buttons`` (a row inside the card),
      ``add_gallery`` (up to 10 pictures) and ``add_separator``, drawn in the
      order they are added, after the fields;
    * a footer line that starts with the bot's avatar and name. It shows on
      cards with a title and more than a description, or a footer/timestamp;
      ``brand=True/False`` forces it on or off.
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
        big: bool = False,
        brand: Optional[bool] = None,
        eyebrow: Optional[str] = None,
    ) -> None:
        self.title = title
        self.description = description
        self.color = color if color is not None else colour
        self.icon = icon
        self.url = url
        self.timestamp = timestamp
        self.big = big
        self.brand = brand
        self.fields: List[list] = []
        self.footer: Optional[str] = None
        self.thumbnail: Optional[str] = None
        self.image: Optional[str] = None
        self.author: Optional[str] = eyebrow
        self.body: List[list] = []
        self.files: List[str] = []

    @property
    def colour(self) -> Colorish:
        return self.color

    @colour.setter
    def colour(self, value: Colorish) -> None:
        self.color = value

    @property
    def texts(self) -> List[str]:
        return [b[1] for b in self.body if b[0] == "text"]

    # ── building ──

    def add_field(self, *, name: str, value: str, inline: bool = False, icon: Optional[str] = None) -> "Card":
        self.fields.append([name, value, inline, icon])
        return self

    def insert_field_at(self, index: int, *, name: str, value: str, inline: bool = False,
                        icon: Optional[str] = None) -> "Card":
        self.fields.insert(index, [name, value, inline, icon])
        return self

    def clear_fields(self) -> "Card":
        self.fields.clear()
        return self

    def add_text(self, text: str) -> "Card":
        """Add a free paragraph after the fields."""
        if not _is_blank(text):
            self.body.append(["text", str(text)])
        return self

    def add_small(self, text: str) -> "Card":
        """Add a paragraph of small grey text."""
        return self.add_text(small(text)) if not _is_blank(text) else self

    def add_section(self, text: str, *, button: Optional[Button] = None,
                    thumbnail: Optional[str] = None) -> "Card":
        """Text with a button (or a small picture) on its right."""
        if _is_blank(text):
            return self
        if button is None and not thumbnail:
            return self.add_text(text)
        acc = ("button", button) if button is not None else ("thumb", str(thumbnail))
        self.body.append(["section", str(text), acc])
        return self

    def add_buttons(self, *buttons) -> "Card":
        """Buttons in rows of up to 5, inside the card (Button specs or discord.ui items)."""
        btns = [b for b in buttons if b is not None]
        for i in range(0, len(btns), 5):
            self.body.append(["row", btns[i:i + 5]])
        return self

    def add_gallery(self, *urls: str) -> "Card":
        items = [str(u) for u in urls if u][:10]
        if items:
            self.body.append(["gallery", items])
        return self

    def add_separator(self, *, large: bool = False, divider: bool = True) -> "Card":
        self.body.append(["sep", large, divider])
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

    def _accent_value(self) -> Optional[int]:
        return _accent(self.color if self.color is not None else THEME.color)

    def _fields_text(self) -> str:
        lines: List[str] = []
        for f in self.fields:
            name, value, inline = f[0], f[1], f[2]
            key = f[3] if len(f) > 3 else None
            name = "" if _is_blank(name) else str(name).strip()
            value = "" if value is None else str(value)
            if not name and _is_blank(value):
                continue  # embed spacer field
            if inline and "\n" not in value and not value.startswith("```"):
                lead = "" if (name and _has_lead_icon(name)) else icon(key or "dot")
                lines.append(f"{lead}**{name}:** {value}" if name else f"{lead}{value}")
                continue
            if lines and lines[-1] != "":
                lines.append("")
            if name:
                lead = "" if _has_lead_icon(name) else icon(key or "arrow")
                lines.append(f"{lead}**{name}**")
            lines.append(value)
            lines.append("")
        while lines and lines[-1] == "":
            lines.pop()
        return "\n".join(lines)

    def _show_brand(self, has_fields: bool) -> bool:
        if not THEME.name:
            return False
        if self.brand is not None:
            return bool(self.brand)
        rich = bool(self.title) and (has_fields or bool(self.body) or bool(self.image))
        return rich or not _is_blank(self.footer) or bool(self.timestamp)

    def _blocks(self) -> List[list]:
        """Card as ordered blocks.

        ["head"|"text"|"foot", str], ["sep", large, divider], ["section", str, accessory],
        ["row", [buttons]], ["gallery", [urls]], ["file", url], ["rows"] (where the
        rows given to view()/layout() go).
        """
        head: List[str] = []
        if self.author:
            head.append(f"-# {self.author}")
        if self.title:
            title = f"[{self.title}]({self.url})" if self.url else str(self.title)
            lead = "" if _has_lead_icon(title) else icon(self.icon)
            head.append(f"{'##' if self.big else '###'} {lead}{title}")
        if not _is_blank(self.description):
            lead = "" if (self.title or _has_lead_icon(str(self.description))) else icon(self.icon)
            head.append(f"{lead}{self.description}")

        blocks: List[list] = []
        if head:
            blocks.append(["head", "\n".join(head)])
        fields = self._fields_text()
        if fields:
            if blocks:
                blocks.append(["sep", self.big, True])
            blocks.append(["text", fields])
        blocks.extend([list(b) for b in self.body])  # copies: _fit edits text in place
        if self.image:
            blocks.append(["gallery", [self.image]])
        for f in self.files:
            blocks.append(["file", f])
        blocks.append(["rows"])

        foot = []
        if self._show_brand(bool(fields)):
            foot.append(f"{icon('logo')}**{THEME.name}**")
        if not _is_blank(self.footer):
            foot.append(str(self.footer))
        if self.timestamp:
            foot.append(discord.utils.format_dt(self.timestamp, "f"))
        if foot:
            blocks.append(["sep", False, True])
            blocks.append(["foot", "-# " + " • ".join(foot)])
        if not any(b[0] in ("head", "text", "section", "gallery", "file", "foot") for b in blocks):
            blocks.insert(0, ["text", "​"])
        return blocks

    def container(self, blocks: Optional[List[list]] = None, rows: Sequence = ()) -> discord.ui.Container:
        items: list = []
        for b in blocks if blocks is not None else _fit([self._blocks()])[0]:
            kind = b[0]
            if kind == "head" and self.thumbnail:
                items.append(discord.ui.Section(
                    discord.ui.TextDisplay(b[1]), accessory=discord.ui.Thumbnail(self.thumbnail)))
            elif kind in ("head", "text", "foot"):
                items.append(discord.ui.TextDisplay(b[1]))
            elif kind == "section":
                acc = b[2]
                accessory = acc[1].ui() if acc[0] == "button" else discord.ui.Thumbnail(acc[1])
                items.append(discord.ui.Section(discord.ui.TextDisplay(b[1]), accessory=accessory))
            elif kind == "sep":
                large = len(b) > 1 and bool(b[1])
                visible = b[2] if len(b) > 2 else True
                items.append(discord.ui.Separator(
                    visible=visible,
                    spacing=discord.SeparatorSpacing.large if large else discord.SeparatorSpacing.small))
            elif kind == "row":
                items.append(discord.ui.ActionRow(*[x.ui() if isinstance(x, Button) else x for x in b[1]]))
            elif kind in ("gallery", "image"):
                urls = b[1] if isinstance(b[1], list) else [b[1]]
                items.append(discord.ui.MediaGallery(*[discord.MediaGalleryItem(u) for u in urls]))
            elif kind == "file":
                items.append(discord.ui.File(b[1]))
            elif kind == "rows":
                items.extend(_as_row(r) for r in rows)
        return discord.ui.Container(*items, accent_colour=self._accent_value())

    def to_component(self, blocks: Optional[List[list]] = None) -> dict:
        comps: list = []
        for b in blocks if blocks is not None else _fit([self._blocks()])[0]:
            kind = b[0]
            if kind == "head" and self.thumbnail:
                comps.append({"type": 9, "components": [{"type": 10, "content": b[1]}],
                              "accessory": {"type": 11, "media": {"url": self.thumbnail}}})
            elif kind in ("head", "text", "foot"):
                comps.append({"type": 10, "content": b[1]})
            elif kind == "section":
                acc = b[2]
                accessory = (acc[1].json() if acc[0] == "button"
                             else {"type": 11, "media": {"url": acc[1]}})
                comps.append({"type": 9, "components": [{"type": 10, "content": b[1]}], "accessory": accessory})
            elif kind == "sep":
                large = len(b) > 1 and bool(b[1])
                visible = b[2] if len(b) > 2 else True
                comps.append({"type": 14, "divider": bool(visible), "spacing": 2 if large else 1})
            elif kind == "row":
                comps.append({"type": 1, "components": [
                    x.json() if isinstance(x, Button) else x.to_component_dict() for x in b[1]]})
            elif kind in ("gallery", "image"):
                urls = b[1] if isinstance(b[1], list) else [b[1]]
                comps.append({"type": 12, "items": [{"media": {"url": u}} for u in urls]})
            elif kind == "file":
                comps.append({"type": 13, "file": {"url": b[1]}})
        out = {"type": 17, "components": comps}
        accent = self._accent_value()
        if accent is not None:
            out["accent_color"] = accent
        return out

    def view(self, *rows, timeout: Optional[float] = None, mention: Optional[str] = None) -> discord.ui.LayoutView:
        """LayoutView with this card; ``rows`` (ActionRows, buttons, selects) go inside it."""
        return layout(self, *rows, timeout=timeout, mention=mention)

    def payload(self) -> dict:
        return payload(self)


_TEXT_KINDS = ("head", "text", "section", "foot")


def _fit(block_lists: List[List[list]], limit: int = TEXT_LIMIT) -> List[List[list]]:
    """Trim the longest text blocks until all cards together fit Discord's text cap."""
    texts = [b for blocks in block_lists for b in blocks if b[0] in _TEXT_KINDS]
    over = sum(len(b[1]) for b in texts) - limit
    trimmable = [b for b in texts if b[0] != "foot"]
    while over > 0 and trimmable:
        big = max(trimmable, key=lambda b: len(b[1]))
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


def _is_row(p) -> bool:
    if isinstance(p, (list, tuple, Button, discord.ui.ActionRow)):
        return True
    return isinstance(p, discord.ui.Item) and getattr(p, "type", None) in _ROW_TYPES


def _as_row(p):
    if isinstance(p, discord.ui.ActionRow):
        return p
    if isinstance(p, Button):
        return discord.ui.ActionRow(p.ui())
    if isinstance(p, (list, tuple)):
        return discord.ui.ActionRow(*[x.ui() if isinstance(x, Button) else x for x in p])
    if isinstance(p, discord.ui.Item) and getattr(p, "type", None) in _ROW_TYPES:
        return discord.ui.ActionRow(p)
    return p


def layout(*parts, timeout: Optional[float] = None, mention: Optional[str] = None) -> discord.ui.LayoutView:
    """Build one LayoutView from cards and interactive parts, in order.

    ``parts`` may be Cards, ActionRows (or ActionRow subclasses), bare
    buttons/selects, lists of buttons (one row), Button specs, or any other
    top-level V2 item. Rows that come right after a card are drawn inside that
    card, above its footer; rows with no card before them stand on their own.
    ``mention`` puts a ping line above everything, the way ``content=`` used to
    sit above an embed.
    """
    groups: List[list] = []
    for p in parts:
        if p is None:
            continue
        if isinstance(p, Card):
            groups.append([p, []])
        elif _is_row(p) and groups and isinstance(groups[-1][0], Card):
            groups[-1][1].append(p)
        else:
            groups.append([p, None])
    cards = [g[0] for g in groups if isinstance(g[0], Card)]
    fitted = iter(_fit([c._blocks() for c in cards]))
    view = discord.ui.LayoutView(timeout=timeout)
    if mention:
        view.add_item(discord.ui.TextDisplay(mention))
    for item, rows in groups:
        if isinstance(item, Card):
            view.add_item(item.container(next(fitted), rows))
        else:
            view.add_item(_as_row(item))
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
    return Card(title, description, color=theme_color(INFO_COLOR), icon="info")


def brand_card(title: Optional[str] = None, description: Optional[str] = None, *,
               icon: Optional[str] = None, big: bool = False) -> Card:
    """A card in this bot's own colour."""
    return Card(title, description, color=theme_color(INFO_COLOR), icon=icon, big=big)
