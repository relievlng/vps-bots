"""/embed for the main Void bot: staff build a custom card and post it (Components V2, same look as the bots).

    /embed create [channel] [template] [ping]
        Opens a form (title, text, footer). Then a private builder shows a live preview with controls:
        Text, Field, Pictures, Button (link), Style (colour, small top line, big heading), a heading icon picker,
        Undo, Send and Cancel. Send posts it in the channel (with the ping above it, if one was picked).
    /embed edit message:<link or id>
        Loads a card that /embed posted back into the builder; Send then edits that message in place.

Posted cards are saved (spec as JSON) in their own small SQLite file, so they can be edited later. Staff only:
the bot's own staff check, and the command is hidden from members without Manage Messages.

Wiring (void_bot.py, after `tree` and `_is_staff` exist):
    import embed_builder
    embed_builder.setup(bot, tree, guild=_guild_obj(), is_staff=_is_staff, db_path=...)
Made 2026-12-10.
"""
from __future__ import annotations

import copy
import json
import logging
import os
import re
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from typing import Callable, Optional

import discord
from discord import app_commands

import ui_cards as ui_v2  # today's card builder (the bots themselves use ui_v2)
from ui_cards import Card, icon

log = logging.getLogger("EmbedBuilder")

MAX_FIELDS = 10
MAX_BUTTONS = 5
BUILDER_TIMEOUT = 900  # seconds of no clicks before the builder stops answering

_state = {"db_path": None, "is_staff": None}

# Heading icons offered in the picker (25 max in a select, one is "No icon")
ICON_CHOICES = [
    ("megaphone", "Megaphone"), ("sparkles", "Sparkles"), ("star", "Star"), ("info", "Info"), ("rules", "Rules"),
    ("calendar", "Calendar"), ("bell", "Bell"), ("crown", "Crown"), ("heart", "Heart"), ("shield", "Shield"),
    ("key", "Key"), ("lock", "Lock"), ("package", "Package"), ("download", "Download"), ("ticket", "Ticket"),
    ("chat", "Chat"), ("link", "Link"), ("pin", "Pin"), ("globe", "Globe"), ("users", "Members"),
    ("bolt", "Bolt"), ("image", "Picture"), ("palette", "Palette"), ("gear", "Gear"),
]

TEMPLATE_CHOICES = [
    app_commands.Choice(name="Blank", value="blank"),
    app_commands.Choice(name="Announcement", value="announcement"),
    app_commands.Choice(name="Update / changelog", value="update"),
    app_commands.Choice(name="Information", value="info"),
    app_commands.Choice(name="Rules", value="rules"),
    app_commands.Choice(name="Event", value="event"),
]


def _brand() -> str:
    return (ui_v2.THEME.name or "Void").upper()


def template_spec(name: str) -> dict:
    spec = {"title": "", "text": "", "footer": "", "eyebrow": "", "icon": None, "color": None, "big": False,
            "image": "", "thumbnail": "", "fields": [], "buttons": [], "order": [], "ping_role_id": None}
    t = {
        "announcement": dict(title="Announcement", text="Write your announcement here.", icon="megaphone",
                             eyebrow=f"{_brand()} • ANNOUNCEMENT", big=True),
        "update": dict(title="Update", text="**Added**\n- \n\n**Changed**\n- \n\n**Fixed**\n- ", icon="sparkles",
                       eyebrow=f"{_brand()} • UPDATE", big=True),
        "info": dict(title="Information", icon="info", eyebrow=f"{_brand()} • INFO"),
        "rules": dict(title="Rules", text="1. Be respectful to everyone.\n2. No spam or self-promotion.\n"
                                          "3. Follow Discord's Terms of Service.", icon="rules",
                      eyebrow=f"{_brand()} • RULES", big=True),
        "event": dict(title="Event", text="**When:** \n**Where:** \n\nTell everyone what's happening.",
                      icon="calendar", eyebrow=f"{_brand()} • EVENT", big=True),
    }.get(name, {})
    spec.update(t)
    return spec


# ─── colours ──────────────────────────────────────────────────────────────────

def parse_colour(text: str) -> Optional[int]:
    """'#9b59b6', '9b59b6', 'purple', 'dark green'... None when empty. Raises ValueError otherwise."""
    t = (text or "").strip().lower()
    if not t or t in ("default", "theme", "brand"):
        return None
    m = re.fullmatch(r"#?(?:0x)?([0-9a-f]{6})", t)
    if m:
        return int(m.group(1), 16)
    name = re.sub(r"[\s-]+", "_", t)
    maker = getattr(discord.Colour, name, None)
    if callable(maker) and not name.startswith(("_", "from_")):
        try:
            c = maker()
            if isinstance(c, discord.Colour):
                return c.value
        except TypeError:
            pass
    raise ValueError(text)


def _hex(c: Optional[int]) -> str:
    return f"#{c:06X}" if c is not None else ""


def _yes(text: str) -> bool:
    return (text or "").strip().lower() in ("y", "yes", "true", "1", "on", "inline", "side by side")


def _url_ok(u: str) -> bool:
    return bool(re.match(r"^https?://\S+$", (u or "").strip()))


# ─── rendering ────────────────────────────────────────────────────────────────

def spec_card(spec: dict) -> Card:
    """The card exactly as it will be posted."""
    card = Card(spec.get("title") or None, spec.get("text") or None, color=spec.get("color"),
                icon=spec.get("icon"), big=bool(spec.get("big")), eyebrow=spec.get("eyebrow") or None)
    for name, value, inline in spec.get("fields", []):
        card.add_field(name=name, value=value, inline=bool(inline))
    if spec.get("thumbnail"):
        card.set_thumbnail(url=spec["thumbnail"])
    if spec.get("image"):
        card.set_image(url=spec["image"])
    if spec.get("footer"):
        card.set_footer(text=spec["footer"])
    if spec.get("buttons"):
        card.add_buttons(*[ui_v2.Button(label, url=url) for label, url in spec["buttons"]])
    return card


def text_length(spec: dict) -> int:
    n = len(spec.get("title") or "") + len(spec.get("text") or "") + len(spec.get("footer") or "")
    n += len(spec.get("eyebrow") or "")
    n += sum(len(a) + len(b) + 12 for a, b, _ in spec.get("fields", []))
    return n


def has_content(spec: dict) -> bool:
    return bool((spec.get("title") or "").strip() or (spec.get("text") or "").strip() or spec.get("fields")
                or spec.get("image"))


def ping_parts(guild: discord.Guild, spec: dict):
    """(mention text, AllowedMentions) for the ping above the card, or (None, NO_PINGS)."""
    rid = spec.get("ping_role_id")
    role = guild.get_role(int(rid)) if (guild and rid) else None
    if role is None:
        return None, ui_v2.NO_PINGS
    if role.is_default():
        return "@everyone", discord.AllowedMentions(everyone=True, users=False, roles=False)
    return role.mention, discord.AllowedMentions(everyone=False, users=False, roles=[role])


# ─── storage ──────────────────────────────────────────────────────────────────

def _db() -> sqlite3.Connection:
    path = _state["db_path"]
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    conn = sqlite3.connect(path, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("""CREATE TABLE IF NOT EXISTS posted_embeds (
                        message_id TEXT PRIMARY KEY,
                        channel_id TEXT NOT NULL,
                        guild_id   TEXT,
                        spec       TEXT NOT NULL,
                        author_id  TEXT,
                        created_at TEXT,
                        updated_at TEXT)""")
    return conn


def save_posted(message: discord.Message, spec: dict, author_id: int) -> None:
    now = datetime.now(timezone.utc).isoformat()
    with closing(_db()) as db:
        db.execute(
            "INSERT INTO posted_embeds (message_id, channel_id, guild_id, spec, author_id, created_at, updated_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(message_id) DO UPDATE SET spec = excluded.spec,"
            " updated_at = excluded.updated_at",
            (str(message.id), str(message.channel.id), str(message.guild.id if message.guild else ""),
             json.dumps(spec), str(author_id), now, now))
        db.commit()


def load_posted(message_id: int) -> Optional[sqlite3.Row]:
    with closing(_db()) as db:
        return db.execute("SELECT * FROM posted_embeds WHERE message_id = ?", (str(message_id),)).fetchone()


# ─── the builder ──────────────────────────────────────────────────────────────

class Builder:
    """One person's draft: spec, where it goes, and (when editing) which message it replaces."""

    def __init__(self, owner_id: int, channel: discord.abc.Messageable, spec: dict,
                 edit_message_id: Optional[int] = None) -> None:
        self.owner_id = owner_id
        self.channel = channel
        self.spec = spec
        self.edit_message_id = edit_message_id
        self.done = False

    async def mine(self, interaction: discord.Interaction) -> bool:
        if interaction.user.id == self.owner_id and not self.done:
            return True
        msg = "This builder is closed." if self.done else "Only the person who opened this builder can use it."
        await ui_v2.reply(interaction, ui_v2.err_card("Not yours", msg))
        return False

    def controls_card(self, note: Optional[str] = None) -> Card:
        mode = "Editing a posted card" if self.edit_message_id else "New card"
        card = Card("Card builder", None, icon="palette", eyebrow=f"{_brand()} • /EMBED • {mode.upper()}")
        where = getattr(self.channel, "mention", "this channel")
        ping, _ = ping_parts(getattr(self.channel, "guild", None), self.spec)
        lines = [ui_v2.kv("Posts in", where, "hash")]
        if ping:
            lines.append(ui_v2.kv("Ping", ping.replace("@everyone", "`@everyone`"), "bell"))
        n = text_length(self.spec)
        lines.append(ui_v2.kv("Length", f"{n} / 4000 {ui_v2.bar(n, 4000, 8)}", "chart"))
        lines.append(ui_v2.kv("Fields / buttons", f"{len(self.spec['fields'])}/{MAX_FIELDS} · "
                                                    f"{len(self.spec['buttons'])}/{MAX_BUTTONS}", "list"))
        card.add_text("\n".join(lines))
        if note:
            card.add_text(note)
        card.add_small("Only you can see this. The preview above is exactly what gets posted. "
                       "The builder stops answering after 15 minutes without clicks.")
        card.brand = False
        return card

    def view(self, note: Optional[str] = None) -> discord.ui.LayoutView:
        preview = spec_card(self.spec)
        return ui_v2.layout(preview, self.controls_card(note), _EditRow(self), _IconRow(self), _SendRow(self),
                            timeout=BUILDER_TIMEOUT)

    async def refresh(self, interaction: discord.Interaction, note: Optional[str] = None) -> None:
        await interaction.response.edit_message(view=self.view(note), allowed_mentions=ui_v2.NO_PINGS)

    async def send(self, interaction: discord.Interaction) -> None:
        spec = self.spec
        if not has_content(spec):
            await self.refresh(interaction, f"{icon('warn')}Add a title, some text, a field or a picture first.")
            return
        if text_length(spec) > 4000:
            await self.refresh(interaction, f"{icon('warn')}That's over 4000 characters: shorten it first.")
            return
        guild = interaction.guild
        mention, allowed = ping_parts(guild, spec)
        view = ui_v2.layout(spec_card(spec), mention=mention)
        try:
            if self.edit_message_id:
                msg = await self.channel.fetch_message(self.edit_message_id)
                await msg.edit(view=view, allowed_mentions=ui_v2.NO_PINGS)
                verb = "Updated"
            else:
                msg = await self.channel.send(view=view, allowed_mentions=allowed)
                verb = "Posted"
        except discord.Forbidden:
            await self.refresh(interaction, f"{icon('error')}I'm not allowed to post in {self.channel.mention}. "
                                            "Give me View Channel and Send Messages there.")
            return
        except discord.NotFound:
            await self.refresh(interaction, f"{icon('error')}That message doesn't exist any more.")
            return
        except discord.HTTPException as ex:
            log.warning("[embed] Discord refused the card: %s", ex)
            await self.refresh(interaction, f"{icon('error')}Discord refused it: `{(ex.text or str(ex))[:300]}`. "
                                            "Check the picture links and button links.")
            return
        self.done = True
        try:
            save_posted(msg, spec, interaction.user.id)
        except Exception as ex:
            log.warning("[embed] couldn't save the card for later edits: %s", ex)
        log.info("[embed] %s %s in #%s by %s", verb.lower(), msg.id, getattr(self.channel, "name", "?"),
                 interaction.user.id)
        done = ui_v2.ok_card(f"{verb}!", f"Your card is live in {self.channel.mention}.")
        done.add_small("Change it any time with `/embed edit` and this message's link.")
        done.add_buttons(ui_v2.Button("Open message", url=msg.jump_url, icon="link"))
        await interaction.response.edit_message(view=ui_v2.layout(done), allowed_mentions=ui_v2.NO_PINGS)


class _EditRow(discord.ui.ActionRow):
    def __init__(self, b: Builder):
        super().__init__()
        self.b = b
        for item, key in ((self.text_btn, "note"), (self.field_btn, "plus"), (self.pics_btn, "image"),
                          (self.button_btn, "link"), (self.style_btn, "palette")):
            item.emoji = ui_v2.partial_emoji(key)
        self.field_btn.disabled = len(b.spec["fields"]) >= MAX_FIELDS
        self.button_btn.disabled = len(b.spec["buttons"]) >= MAX_BUTTONS

    @discord.ui.button(label="Text", style=discord.ButtonStyle.secondary)
    async def text_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        if await self.b.mine(interaction):
            await interaction.response.send_modal(TextModal(self.b))

    @discord.ui.button(label="Field", style=discord.ButtonStyle.secondary)
    async def field_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        if await self.b.mine(interaction):
            await interaction.response.send_modal(FieldModal(self.b))

    @discord.ui.button(label="Pictures", style=discord.ButtonStyle.secondary)
    async def pics_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        if await self.b.mine(interaction):
            await interaction.response.send_modal(PicturesModal(self.b))

    @discord.ui.button(label="Button", style=discord.ButtonStyle.secondary)
    async def button_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        if await self.b.mine(interaction):
            await interaction.response.send_modal(LinkButtonModal(self.b))

    @discord.ui.button(label="Style", style=discord.ButtonStyle.secondary)
    async def style_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        if await self.b.mine(interaction):
            await interaction.response.send_modal(StyleModal(self.b))


class _IconRow(discord.ui.ActionRow):
    def __init__(self, b: Builder):
        super().__init__()
        self.b = b
        current = b.spec.get("icon")
        opts = [discord.SelectOption(label="No icon", value="-", default=not current)]
        for key, label in ICON_CHOICES:
            opts.append(discord.SelectOption(label=label, value=key, emoji=ui_v2.partial_emoji(key),
                                             default=(current == key)))
        self.pick.options = opts

    @discord.ui.select(placeholder="Heading icon", min_values=1, max_values=1,
                       options=[discord.SelectOption(label="No icon", value="-")])
    async def pick(self, interaction: discord.Interaction, select: discord.ui.Select):
        if not await self.b.mine(interaction):
            return
        value = select.values[0]
        self.b.spec["icon"] = None if value == "-" else value
        await self.b.refresh(interaction)


class _SendRow(discord.ui.ActionRow):
    def __init__(self, b: Builder):
        super().__init__()
        self.b = b
        self.send_btn.label = "Save changes" if b.edit_message_id else "Send"
        self.send_btn.emoji = ui_v2.partial_emoji("send")
        self.undo_btn.emoji = ui_v2.partial_emoji("refresh")
        self.cancel_btn.emoji = ui_v2.partial_emoji("error")
        self.undo_btn.disabled = not b.spec.get("order")

    @discord.ui.button(label="Send", style=discord.ButtonStyle.success)
    async def send_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        if await self.b.mine(interaction):
            await self.b.send(interaction)

    @discord.ui.button(label="Undo last field/button", style=discord.ButtonStyle.secondary)
    async def undo_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        if not await self.b.mine(interaction):
            return
        spec = self.b.spec
        if spec.get("order"):
            kind = spec["order"].pop()
            lst = spec["fields"] if kind == "field" else spec["buttons"]
            if lst:
                lst.pop()
        await self.b.refresh(interaction)

    @discord.ui.button(label="Cancel", style=discord.ButtonStyle.danger)
    async def cancel_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        if not await self.b.mine(interaction):
            return
        self.b.done = True
        card = Card("Builder closed", "Nothing was posted." if not self.b.edit_message_id else "The card wasn't changed.",
                    icon="info", color=ui_v2.theme_color())
        await interaction.response.edit_message(view=ui_v2.layout(card), allowed_mentions=ui_v2.NO_PINGS)


# ─── forms ────────────────────────────────────────────────────────────────────

async def _after_form(interaction: discord.Interaction, b: Builder, note: Optional[str] = None) -> None:
    """A form from the builder updates the builder; the first form (from the command) opens it."""
    if interaction.message is not None:
        await b.refresh(interaction, note)
    else:
        await interaction.response.send_message(view=b.view(note), ephemeral=True, allowed_mentions=ui_v2.NO_PINGS)


class TextModal(discord.ui.Modal):
    def __init__(self, b: Builder):
        super().__init__(title="Card text", timeout=900)
        self.b = b
        s = b.spec
        self.f_title = discord.ui.TextInput(label="Title", required=False, max_length=256,
                                            default=s.get("title") or None, placeholder="Big text at the top")
        self.f_text = discord.ui.TextInput(label="Text", style=discord.TextStyle.paragraph, required=False,
                                           max_length=4000, default=s.get("text") or None,
                                           placeholder="Markdown works: **bold**, - lists, [links](https://...)")
        self.f_footer = discord.ui.TextInput(label="Footer (small line at the bottom)", required=False,
                                             max_length=200, default=s.get("footer") or None)
        for item in (self.f_title, self.f_text, self.f_footer):
            self.add_item(item)

    async def on_submit(self, interaction: discord.Interaction):
        s = self.b.spec
        s["title"] = self.f_title.value.strip()
        s["text"] = self.f_text.value.strip()
        s["footer"] = self.f_footer.value.strip()
        note = None if has_content(s) else f"{icon('warn')}Add a title or some text so there's something to post."
        await _after_form(interaction, self.b, note)


class FieldModal(discord.ui.Modal):
    def __init__(self, b: Builder):
        super().__init__(title="Add a field", timeout=900)
        self.b = b
        self.f_name = discord.ui.TextInput(label="Name", max_length=200, placeholder="e.g. Price")
        self.f_value = discord.ui.TextInput(label="Value", style=discord.TextStyle.paragraph, max_length=1000,
                                            placeholder="e.g. $15 / month")
        self.f_inline = discord.ui.TextInput(label="Short (one line)? yes / no", required=False, max_length=5,
                                             default="yes")
        for item in (self.f_name, self.f_value, self.f_inline):
            self.add_item(item)

    async def on_submit(self, interaction: discord.Interaction):
        s = self.b.spec
        if len(s["fields"]) >= MAX_FIELDS:
            await _after_form(interaction, self.b, f"{icon('warn')}{MAX_FIELDS} fields is the most.")
            return
        s["fields"].append([self.f_name.value.strip(), self.f_value.value.strip(), _yes(self.f_inline.value)])
        s["order"].append("field")
        await _after_form(interaction, self.b)


class PicturesModal(discord.ui.Modal):
    def __init__(self, b: Builder):
        super().__init__(title="Pictures", timeout=900)
        self.b = b
        s = b.spec
        self.f_image = discord.ui.TextInput(label="Big picture link (under the text)", required=False,
                                            max_length=1000, default=s.get("image") or None,
                                            placeholder="https://... (png, jpg, gif, webp)")
        self.f_thumb = discord.ui.TextInput(label="Small corner picture link", required=False, max_length=1000,
                                            default=s.get("thumbnail") or None, placeholder="https://...")
        for item in (self.f_image, self.f_thumb):
            self.add_item(item)

    async def on_submit(self, interaction: discord.Interaction):
        s = self.b.spec
        bad = [label for label, v in (("big picture", self.f_image.value), ("corner picture", self.f_thumb.value))
               if v.strip() and not _url_ok(v)]
        if bad:
            await _after_form(interaction, self.b, f"{icon('error')}The {' and '.join(bad)} link must start with "
                                                   "`https://`. Nothing changed.")
            return
        s["image"] = self.f_image.value.strip()
        s["thumbnail"] = self.f_thumb.value.strip()
        await _after_form(interaction, self.b)


class LinkButtonModal(discord.ui.Modal):
    def __init__(self, b: Builder):
        super().__init__(title="Add a link button", timeout=900)
        self.b = b
        self.f_label = discord.ui.TextInput(label="Button text", max_length=80, placeholder="e.g. Buy now")
        self.f_url = discord.ui.TextInput(label="Link", max_length=512, placeholder="https://...")
        for item in (self.f_label, self.f_url):
            self.add_item(item)

    async def on_submit(self, interaction: discord.Interaction):
        s = self.b.spec
        url = self.f_url.value.strip()
        if not _url_ok(url):
            await _after_form(interaction, self.b, f"{icon('error')}The link must start with `https://`. "
                                                   "No button added.")
            return
        if len(s["buttons"]) >= MAX_BUTTONS:
            await _after_form(interaction, self.b, f"{icon('warn')}{MAX_BUTTONS} buttons is the most.")
            return
        s["buttons"].append([self.f_label.value.strip(), url])
        s["order"].append("button")
        await _after_form(interaction, self.b)


class StyleModal(discord.ui.Modal):
    def __init__(self, b: Builder):
        super().__init__(title="Style", timeout=900)
        self.b = b
        s = b.spec
        self.f_colour = discord.ui.TextInput(label="Colour (empty = the bot's colour)", required=False, max_length=30,
                                             default=_hex(s.get("color")) or None,
                                             placeholder="#9B59B6, purple, gold, red ...")
        self.f_eyebrow = discord.ui.TextInput(label="Small line above the title", required=False, max_length=100,
                                              default=s.get("eyebrow") or None, placeholder="e.g. VOID • NEWS")
        self.f_big = discord.ui.TextInput(label="Big title? yes / no", required=False, max_length=5,
                                          default="yes" if s.get("big") else "no")
        for item in (self.f_colour, self.f_eyebrow, self.f_big):
            self.add_item(item)

    async def on_submit(self, interaction: discord.Interaction):
        s = self.b.spec
        try:
            colour = parse_colour(self.f_colour.value)
        except ValueError:
            await _after_form(interaction, self.b, f"{icon('error')}`{self.f_colour.value.strip()[:30]}` isn't a "
                                                   "colour. Use a hex code like `#9B59B6` or a name like `purple`.")
            return
        s["color"] = colour
        s["eyebrow"] = self.f_eyebrow.value.strip()
        s["big"] = _yes(self.f_big.value)
        await _after_form(interaction, self.b)


# ─── commands ─────────────────────────────────────────────────────────────────

embed_group = app_commands.Group(
    name="embed",
    description="Build and post a custom card (staff)",
    guild_only=True,
    default_permissions=discord.Permissions(manage_messages=True),
)


async def _staff_or_refuse(interaction: discord.Interaction) -> bool:
    """The bot's own staff check, or Administrator / Manage Messages (the bot's staff roles may not be set)."""
    check: Optional[Callable] = _state["is_staff"]
    ok = False
    try:
        ok = bool(check(interaction)) if check else False
    except Exception:
        ok = False
    perms = getattr(interaction.user, "guild_permissions", None)
    if not ok and perms is not None:
        ok = bool(perms.administrator or perms.manage_messages)
    if ok:
        return True
    await ui_v2.reply(interaction, ui_v2.err_card("Staff only", "Only staff can use `/embed`."))
    return False


@embed_group.command(name="create", description="Build a custom card with a live preview, then post it")
@app_commands.describe(channel="Where to post it (default: here)", template="Start from a ready-made layout",
                       ping="A role to ping above the card when it's posted (optional)")
@app_commands.choices(template=TEMPLATE_CHOICES)
async def embed_create(interaction: discord.Interaction, channel: Optional[discord.TextChannel] = None,
                       template: Optional[app_commands.Choice[str]] = None, ping: Optional[discord.Role] = None):
    if not await _staff_or_refuse(interaction):
        return
    target = channel or interaction.channel
    if not isinstance(target, (discord.TextChannel, discord.Thread)):
        await ui_v2.reply(interaction, ui_v2.err_card("Pick a text channel", "Cards can only go in text channels."))
        return
    if ping is not None and (ping.is_default() or not ping.mentionable):
        if not interaction.user.guild_permissions.mention_everyone:
            what = "@everyone" if ping.is_default() else f"{ping.mention} (it isn't pingable)"
            await ui_v2.reply(interaction, ui_v2.err_card(
                "You can't ping that", f"Pinging {what} needs the **Mention @everyone** permission."))
            return
    spec = template_spec(template.value if template else "blank")
    spec["ping_role_id"] = ping.id if ping else None
    await interaction.response.send_modal(TextModal(Builder(interaction.user.id, target, spec)))


_LINK = re.compile(r"channels/(\d+|@me)/(\d+)/(\d+)")


@embed_group.command(name="edit", description="Change a card that /embed posted (paste its message link)")
@app_commands.describe(message="The card's message link (right click > Copy Message Link) or its message ID")
async def embed_edit(interaction: discord.Interaction, message: str):
    if not await _staff_or_refuse(interaction):
        return
    m = _LINK.search(message)
    if m:
        channel_id, message_id = int(m.group(2)), int(m.group(3))
    elif message.strip().isdigit():
        channel_id, message_id = interaction.channel_id, int(message.strip())
    else:
        await ui_v2.reply(interaction, ui_v2.err_card("That isn't a message link",
                                                      "Right click the card > **Copy Message Link**, then paste it."))
        return
    rec = load_posted(message_id)
    if rec is None:
        await ui_v2.reply(interaction, ui_v2.err_card(
            "Not an /embed card", "I can only edit cards that were posted with `/embed create`."))
        return
    channel = interaction.client.get_channel(int(rec["channel_id"])) or interaction.client.get_channel(channel_id)
    if channel is None or (interaction.guild and getattr(channel, "guild", None) != interaction.guild):
        await ui_v2.reply(interaction, ui_v2.err_card("Can't reach it", "That card's channel isn't in this server "
                                                                        "or I can't see it any more."))
        return
    try:
        spec = template_spec("blank")
        spec.update(json.loads(rec["spec"]))
    except Exception:
        await ui_v2.reply(interaction, ui_v2.err_card("Can't read it", "The saved copy of that card is damaged."))
        return
    spec["order"] = []
    b = Builder(interaction.user.id, channel, spec, edit_message_id=message_id)
    await interaction.response.send_message(view=b.view(), ephemeral=True, allowed_mentions=ui_v2.NO_PINGS)


def setup(bot: discord.Client, tree: app_commands.CommandTree, *, guild: Optional[discord.abc.Snowflake] = None,
          is_staff: Optional[Callable[[discord.Interaction], bool]] = None, db_path: Optional[str] = None) -> None:
    """Add /embed to the bot's command tree (before the tree is synced)."""
    _state["is_staff"] = is_staff
    _state["db_path"] = db_path or os.path.join(os.path.dirname(os.path.abspath(
        os.environ.get("DB_PATH", "data/keylock.db"))), "embeds.db")
    tree.add_command(embed_group, guild=guild)
    log.info("/embed ready (cards saved in %s)", _state["db_path"])
