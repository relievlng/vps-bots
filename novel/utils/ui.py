"""Components V2 message builders. Every bot message uses these instead of embeds."""
from typing import Iterable, Sequence

import discord
from discord import ui

from utils import icons


def _fields(fields: Iterable[tuple[str, object]]) -> str:
    lines = []
    for name, value in fields:
        value = str(value)
        lines.append(f"**{name}** · {value}" if len(value) <= 48 and "\n" not in value else f"**{name}**\n{value}")
    return "\n".join(lines)


def container(
    title: str | None = None,
    body: str | None = None,
    *,
    color: discord.Color | int | None = None,
    thumbnail: str | None = None,
    fields: Sequence[tuple[str, object]] | None = None,
    extra: Sequence[ui.Item] = (),
    footer: str | None = None,
    rows: Sequence[ui.ActionRow] = (),
) -> ui.Container:
    c = ui.Container(accent_colour=color)
    head = "\n".join(x for x in (f"### {title}" if title else None, body) if x)
    if head:
        if thumbnail:
            c.add_item(ui.Section(ui.TextDisplay(head[:3900]), accessory=ui.Thumbnail(thumbnail)))
        else:
            c.add_item(ui.TextDisplay(head[:3900]))
    if fields:
        c.add_item(ui.Separator())
        c.add_item(ui.TextDisplay(_fields(fields)[:3000]))
    for item in extra:
        c.add_item(item)
    if footer:
        c.add_item(ui.Separator(visible=False))
        c.add_item(ui.TextDisplay(f"-# {footer}"))
    for row in rows:
        c.add_item(row)
    return c


def card(title: str | None = None, body: str | None = None, *, top: str | None = None,
         timeout: float | None = None, **kwargs) -> ui.LayoutView:
    """A single-container message. `top` is plain text above the card (e.g. pings)."""
    view = ui.LayoutView(timeout=timeout)
    if top:
        view.add_item(ui.TextDisplay(top))
    view.add_item(container(title, body, **kwargs))
    return view


NOTICE_COLORS = {"ok": discord.Color.green(), "warn": discord.Color.orange(), "bad": discord.Color.red(),
                 "info": discord.Color.blurple()}


NOTICE_ICONS = {"ok": "check", "warn": "alert", "bad": "cross", "info": None}
_DEFAULT = object()


def notice(text: str, kind: str = "info", icon: str | None = _DEFAULT, **kwargs) -> ui.LayoutView:
    """A one-line status card used for bot replies. Starts with the kind's icon unless `icon` is given."""
    name = NOTICE_ICONS[kind] if icon is _DEFAULT else icon
    mark = icons.t(name) if name else ""
    return card(body=f"{mark} {text}" if mark else text, color=NOTICE_COLORS[kind], **kwargs)


def attachment(file: discord.File) -> ui.File:
    """Show an uploaded file inside a V2 message (send the file itself with `file=`)."""
    return ui.File(f"attachment://{file.filename}")


def row(*items: ui.Item) -> ui.ActionRow:
    return ui.ActionRow(*items)


def link(label: str, url: str, emoji: str | None = None) -> ui.Button:
    return ui.Button(label=label, url=url, emoji=emoji, style=discord.ButtonStyle.link)
