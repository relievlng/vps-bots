#!/usr/bin/env python3
"""
Void Media bot - staff give someone their own media space.

  /media create member:@someone [color]
      Makes a role named after the space (shown separately in the member list; at start the bot switches
      that on for older spaces' roles too, 2026-12-19) and gives it to that person, then a category with a text
      channel and a voice channel. Always private: only that role, staff and this bot can see it.
      The bot names every space itself, by number: the first one is "1", the next "2", and so on (a
      number freed by /media remove is used again). The name and public options were taken off 2026-12-13.
  /media remove user:@someone
      Deletes that space (every channel in its category, the category and the role) after a confirm button.
  /media list
      Every media space in this server.

Who may use it: administrators, plus the roles in MEDIA_STAFF_ROLE_IDS; when that is empty, anyone with
Manage Channels.

Settings: C:\\voidbots\\media.env (MEDIA_TOKEN, MEDIA_STAFF_ROLE_IDS, MEDIA_LOG_CHANNEL_ID,
MEDIA_AFTER_CATEGORY_ID, DB_PATH). Started by C:\\voidbots\\start-bots.ps1 like the other Void bots.
Cards use the shared ui_v2 look, in green.
"""

import discord
from discord.ext import commands
from discord import app_commands
import inspect
import sqlite3
import logging
import os
import re
from contextlib import closing
from datetime import datetime, timezone
from typing import Optional

import ui_v2
from ui_v2 import Card, icon

# ─── CONFIG ──────────────────────────────────────────────────

def env(key: str, default=None):
    return os.environ.get(key, default)

def env_int(key: str, default: int = 0) -> int:
    val = os.environ.get(key, "").strip()
    try:
        return int(val) if val else default
    except ValueError:
        return default

def env_ids(key: str) -> list:
    """Role IDs from a comma or space separated list."""
    return [int(x) for x in re.findall(r"\d{15,21}", os.environ.get(key, ""))]

CONFIG = {
    "token":             env("MEDIA_TOKEN"),
    "staff_role_ids":    env_ids("MEDIA_STAFF_ROLE_IDS"),
    "owner_role_ids":    env_ids("MEDIA_OWNER_ROLE_IDS"),   # owners can do everything (2026-12-10)
    "log_channel_id":    env_int("MEDIA_LOG_CHANNEL_ID"),
    "after_category_id": env_int("MEDIA_AFTER_CATEGORY_ID"),
    "db_path":           env("DB_PATH", r"C:\voidbots\data\media.db"),
}

BRAND_COLOR = 0x22C55E  # Void Media green

# This bot's icons: the green set. Only the emojis change; every layout stays as it was (2026-12-10).
ui_v2.set_theme("Void Media", BRAND_COLOR, "green")
FOOTER = "Void Media"

# ─── LOGGING ─────────────────────────────────────────────────

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    handlers=[logging.StreamHandler()],
)
log = logging.getLogger("MediaBot")

# ─── DATABASE ────────────────────────────────────────────────
# One row per media space: who it belongs to and the role and channels made for it.

def get_db() -> sqlite3.Connection:
    os.makedirs(os.path.dirname(os.path.abspath(CONFIG["db_path"])), exist_ok=True)
    conn = sqlite3.connect(CONFIG["db_path"], timeout=10)
    conn.row_factory = sqlite3.Row
    return conn

def _ensure_tables() -> None:
    with closing(get_db()) as db:
        db.execute(
            """CREATE TABLE IF NOT EXISTS media_spaces (
                   guild_id    TEXT NOT NULL,
                   owner_id    TEXT NOT NULL,
                   name        TEXT NOT NULL,
                   role_id     TEXT,
                   category_id TEXT,
                   text_id     TEXT,
                   voice_id    TEXT,
                   public      INTEGER NOT NULL DEFAULT 0,
                   created_by  TEXT,
                   created_at  TEXT,
                   PRIMARY KEY (guild_id, owner_id)
               )"""
        )
        # 1 once the clip requirements card is posted in the space (2026-12-19)
        cols = [c["name"] for c in db.execute("PRAGMA table_info(media_spaces)")]
        if "rules_sent" not in cols:
            db.execute("ALTER TABLE media_spaces ADD COLUMN rules_sent INTEGER NOT NULL DEFAULT 0")
        db.commit()

def mark_rules_sent(guild_id: int, owner_id: int) -> None:
    with closing(get_db()) as db:
        db.execute("UPDATE media_spaces SET rules_sent = 1 WHERE guild_id = ? AND owner_id = ?",
                   (str(guild_id), str(owner_id)))
        db.commit()

def get_space(guild_id: int, owner_id: int) -> Optional[sqlite3.Row]:
    with closing(get_db()) as db:
        return db.execute(
            "SELECT * FROM media_spaces WHERE guild_id = ? AND owner_id = ?", (str(guild_id), str(owner_id))
        ).fetchone()

def list_spaces(guild_id: int) -> list:
    with closing(get_db()) as db:
        return db.execute(
            "SELECT * FROM media_spaces WHERE guild_id = ? ORDER BY name COLLATE NOCASE", (str(guild_id),)
        ).fetchall()

def save_space(guild_id: int, owner_id: int, name: str, made: dict, public: bool, created_by: int) -> None:
    with closing(get_db()) as db:
        db.execute(
            "INSERT OR REPLACE INTO media_spaces (guild_id, owner_id, name, role_id, category_id, text_id, voice_id,"
            " public, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (str(guild_id), str(owner_id), name, str(made["role"].id), str(made["category"].id), str(made["text"].id),
             str(made["voice"].id), 1 if public else 0, str(created_by), datetime.now(timezone.utc).isoformat()),
        )
        db.commit()

def forget_space(guild_id: int, owner_id: int) -> None:
    with closing(get_db()) as db:
        db.execute("DELETE FROM media_spaces WHERE guild_id = ? AND owner_id = ?", (str(guild_id), str(owner_id)))
        db.commit()

# ─── CARDS ───────────────────────────────────────────────────
# Same look as the other Void bots (ui_v2.Card), in green. Errors keep the shared red error card.

def media_card(title: str, description: Optional[str] = None, *, icon_key: str = "camera") -> Card:
    card = Card(title, description, color=BRAND_COLOR, icon=icon_key)
    card.set_footer(text=FOOTER)
    return card

def error_card(title: str, description: Optional[str] = None) -> Card:
    card = ui_v2.err_card(title, description)
    card.set_footer(text=FOOTER)
    return card

def requirements_card() -> Card:
    """What every clip posted in a media space has to meet (2026-12-19)."""
    card = media_card("Clip requirements", "Every clip you post here has to follow these:", icon_key="rules")
    card.add_text("\n".join(f"{icon('dot')}{line}" for line in (
        "**1920x1080 only.** No stretched res.",
        "**Record with NVIDIA, OBS or any other recorder**, as long as the clips meet the quality rules.",
        "**High quality clips.** No blurry, laggy or low-bitrate clips.",
    )))
    card.add_text("**How to upload**\n" + "\n".join(f"{icon('dot')}{line}" for line in (
        "Upload your clips to **Google Drive** and post the link here.",
        "**One folder for each server**, named after that server.",
        "**Put your Discord name in every file name**, like `yourname - clip 1.mp4`.",
    )))
    card.add_text("Clips that don't meet these won't be used.")
    return card

async def send_requirements(channel: discord.abc.Messageable, guild_id: int, owner_id: int) -> bool:
    """Post the requirements card in a space's text channel and remember it was sent. Never raises."""
    try:
        await channel.send(view=requirements_card().view(), allowed_mentions=ui_v2.NO_PINGS)
    except Exception as ex:
        log.warning("[requirements] could not post in %s: %s", getattr(channel, "id", channel), ex)
        return False
    mark_rules_sent(guild_id, owner_id)
    return True

async def send_log(guild: discord.Guild, card: Card) -> None:
    """Post a card in the log channel, when one is set. Never raises."""
    cid = CONFIG["log_channel_id"]
    if not cid:
        return
    try:
        channel = guild.get_channel(cid)
        if channel:
            await channel.send(view=card.view(), allowed_mentions=ui_v2.NO_PINGS)
    except Exception as ex:
        log.warning("log channel: %s", ex)

# ─── WHO IS STAFF ────────────────────────────────────────────

def is_staff(member: discord.Member) -> bool:
    perms = member.guild_permissions
    if perms.administrator:
        return True
    if CONFIG["owner_role_ids"] and any(r.id in CONFIG["owner_role_ids"] for r in member.roles):
        return True
    if CONFIG["staff_role_ids"]:
        return any(r.id in CONFIG["staff_role_ids"] for r in member.roles)
    return perms.manage_channels

# ─── BUILDING AND DELETING A SPACE ───────────────────────────

# What the space's own role may do in its channels (text and voice in one set: Discord ignores the ones that
# don't apply to a channel's type).
OWNER_PERMS = (
    "view_channel", "send_messages", "embed_links", "attach_files", "add_reactions", "read_message_history",
    "use_external_emojis", "create_public_threads", "send_messages_in_threads",
    "connect", "speak", "stream", "use_voice_activation", "priority_speaker",
)
STAFF_PERMS = ("view_channel", "send_messages", "read_message_history", "manage_messages", "connect", "speak")
# The bot keeps seeing its own private spaces. No Manage Permissions here: Discord only lets administrators set that one
BOT_PERMS = ("view_channel", "send_messages", "embed_links", "read_message_history", "manage_channels", "connect")
# Public space: everyone can look and join the voice channel, only the role posts
EVERYONE_PUBLIC_DENY = ("send_messages", "create_public_threads", "create_private_threads", "send_messages_in_threads")

def clean_name(name: str) -> str:
    """One line, single spaces, at most 90 characters (Discord's limit for names is 100)."""
    return re.sub(r"\s+", " ", name or "").strip()[:90]

def channel_slug(name: str) -> str:
    """Text channel names: lower case, dashes for anything that isn't a letter or number."""
    slug = re.sub(r"[^\w]+", "-", name.lower(), flags=re.UNICODE).strip("-_")
    return slug[:90] or "media"

def next_space_number(guild: discord.Guild) -> int:
    """The lowest number, from 1, that no media space, category or role in this server is named after."""
    names = [r["name"] for r in list_spaces(guild.id) if any(space_parts(guild, r).values())]
    names += [c.name for c in guild.categories] + [r.name for r in guild.roles]
    used = {int(n) for n in (str(x).strip() for x in names) if n.isascii() and n.isdigit()}
    n = 1
    while n in used:
        n += 1
    return n

def _colour_names() -> dict:
    """The colour names discord.py knows ('green', 'dark_green', 'gold', 'blurple'...), each with its maker."""
    names = {}
    for n in dir(discord.Colour):
        if n.startswith(("_", "from_")):
            continue
        if isinstance(inspect.getattr_static(discord.Colour, n), classmethod):
            names[n] = getattr(discord.Colour, n)
    return names

COLOUR_NAMES = _colour_names()

def parse_colour(text: Optional[str]) -> Optional[discord.Colour]:
    """'#22c55e', '22c55e' or a colour name ('green', 'dark green', 'gold'...). None: no colour given.
    Raises ValueError when it isn't a colour."""
    if not text or not text.strip():
        return None
    t = text.strip().lower()
    m = re.fullmatch(r"#?([0-9a-f]{6})", t)
    if m:
        return discord.Colour(int(m.group(1), 16))
    maker = COLOUR_NAMES.get(re.sub(r"[\s-]+", "_", t))
    if maker is None:
        raise ValueError(text)
    return maker()

def _only_mine(me_perms: discord.Permissions, names) -> dict:
    """A bot can only give or deny permissions it has itself: leave the others out (an administrator has all)."""
    return {n: True for n in names if me_perms.administrator or getattr(me_perms, n, False)}

def space_overwrites(guild: discord.Guild, role: discord.Role, staff_roles: list, public: bool) -> dict:
    """Who can do what in the space's category (its channels follow it)."""
    mine = guild.me.guild_permissions
    ow = {
        role: discord.PermissionOverwrite(**_only_mine(mine, OWNER_PERMS)),
        guild.me: discord.PermissionOverwrite(**_only_mine(mine, BOT_PERMS)),
    }
    if public:
        ow[guild.default_role] = discord.PermissionOverwrite(**{n: False for n in _only_mine(mine, EVERYONE_PUBLIC_DENY)})
    else:
        ow[guild.default_role] = discord.PermissionOverwrite(view_channel=False)
    for staff in staff_roles:
        ow[staff] = discord.PermissionOverwrite(**_only_mine(mine, STAFF_PERMS))
    return ow

async def build_space(guild: discord.Guild, member: discord.Member, name: str, *, public: bool,
                      colour: Optional[discord.Colour], staff_roles: list,
                      after_category: Optional[discord.CategoryChannel], reason: str) -> dict:
    """Role, category, text channel, voice channel, then the role goes to the member.
    If a step fails, what was already made is deleted again and the error goes up."""
    made = []
    try:
        # hoist: the role's members show in their own group in the member list (2026-12-19)
        role = await guild.create_role(
            name=name, colour=colour or discord.Colour.default(), hoist=True, mentionable=False, reason=reason
        )
        made.append(role)
        # The same permissions on the category and on both channels, so the channels show as synced with it
        overwrites = space_overwrites(guild, role, staff_roles, public)
        category = await guild.create_category(category_name(name, member), overwrites=overwrites, reason=reason)
        made.append(category)
        text = await guild.create_text_channel(
            channel_slug(name), category=category, overwrites=overwrites, topic=f"{name}'s media space", reason=reason
        )
        made.append(text)
        voice = await guild.create_voice_channel(name, category=category, overwrites=overwrites, reason=reason)
        made.append(voice)
        await member.add_roles(role, reason=reason)
    except Exception:
        for obj in reversed(made):
            try:
                await obj.delete(reason="Media space could not be finished: undoing it")
            except Exception as ex:
                log.warning("undo: could not delete %s: %s", getattr(obj, "name", obj), ex)
        raise
    if after_category is not None:
        try:
            await category.move(after=after_category, reason=reason)
        except Exception as ex:
            log.warning("could not move the category under %s: %s", after_category.name, ex)
    return {"role": role, "category": category, "text": text, "voice": voice}

def category_name(space_name: str, member) -> str:
    """The space's number and the owner's name, like '2 • alex' (2026-12-19). The role keeps just the number."""
    who = clean_name(getattr(member, "display_name", None) or getattr(member, "name", "") or "")
    return f"{space_name} • {who}"[:100] if who else space_name

async def update_old_spaces(guild: discord.Guild) -> None:
    """Spaces made before 2026-12-19: show their role separately in the member list, and put the owner's name in
    a category still named just by its number (one renamed by hand is left alone). Never raises."""
    for rec in list_spaces(guild.id):
        text = guild.get_channel(int(rec["text_id"])) if rec["text_id"] else None
        if text is not None and not rec["rules_sent"]:
            if await send_requirements(text, guild.id, int(rec["owner_id"])):
                log.info("[update] clip requirements posted in %s (%s)", text.name, text.id)
        role = guild.get_role(int(rec["role_id"])) if rec["role_id"] else None
        if role is not None and not role.hoist:
            try:
                await role.edit(hoist=True, reason="Media space roles are shown separately in the member list")
                log.info("[update] role %s (%s) now shown separately", role.name, role.id)
            except Exception as ex:
                log.warning("[update] could not change role %s (%s): %s", role.name, role.id, ex)
        category = guild.get_channel(int(rec["category_id"])) if rec["category_id"] else None
        if category is not None and category.name == rec["name"]:
            try:
                owner = guild.get_member(int(rec["owner_id"])) or await guild.fetch_member(int(rec["owner_id"]))
            except Exception:
                owner = None
            if owner is None:
                try:
                    owner = await bot.fetch_user(int(rec["owner_id"]))   # left the server: their account name
                except Exception as ex:
                    log.warning("[update] owner %s of %s not found: %s", rec["owner_id"], rec["name"], ex)
                    continue
            new = category_name(rec["name"], owner)
            if new != category.name:
                try:
                    await category.edit(name=new, reason="Media space categories show the owner's name")
                    log.info("[update] category %s renamed to %s", category.id, new)
                except Exception as ex:
                    log.warning("[update] could not rename category %s: %s", category.id, ex)

def space_parts(guild: discord.Guild, rec) -> dict:
    """What is still there of a saved space: its category, every channel to delete, and its role."""
    category = guild.get_channel(int(rec["category_id"])) if rec["category_id"] else None
    if category is not None:
        channels = list(category.channels)
    else:
        channels = [c for c in (guild.get_channel(int(rec[k])) for k in ("text_id", "voice_id") if rec[k]) if c]
    role = guild.get_role(int(rec["role_id"])) if rec["role_id"] else None
    return {"category": category, "channels": channels, "role": role}

async def delete_space(guild: discord.Guild, rec, reason: str) -> dict:
    """Deletes every channel in the space's category, the category and the role. Pieces already gone are skipped."""
    parts = space_parts(guild, rec)
    gone, failed = [], []
    for obj in [*parts["channels"], parts["category"], parts["role"]]:
        if obj is None:
            continue
        label = f"@{obj.name}" if isinstance(obj, discord.Role) else obj.name
        try:
            await obj.delete(reason=reason)
            gone.append(label)
        except discord.NotFound:
            gone.append(label)
        except Exception as ex:
            failed.append(f"{label} ({ex})")
    return {"gone": gone, "failed": failed}

# ─── BOT ─────────────────────────────────────────────────────

intents = discord.Intents.default()
intents.members = False
intents.message_content = False

bot = commands.Bot(command_prefix=commands.when_mentioned, intents=intents, help_command=None)

media = app_commands.Group(
    name="media",
    description="Media spaces: a role, a category, a text channel and a voice channel for someone",
    guild_only=True,
    # Hidden from people without Manage Channels unless staff roles are set (then the check below decides)
    default_permissions=None if CONFIG["staff_role_ids"] else discord.Permissions(manage_channels=True),
)

async def _staff_or_refuse(interaction: discord.Interaction) -> bool:
    if isinstance(interaction.user, discord.Member) and is_staff(interaction.user):
        return True
    await ui_v2.reply(interaction, error_card("Staff only", "Only staff can manage media spaces."))
    return False

def _missing_bot_perms(guild: discord.Guild) -> list:
    p = guild.me.guild_permissions
    if p.administrator:
        return []
    return [label for flag, label in (("manage_roles", "Manage Roles"), ("manage_channels", "Manage Channels")) if not getattr(p, flag)]


@media.command(name="create", description="Give someone their own media space: a role, a category, a text and a voice channel")
@app_commands.describe(
    member="Who it's for: they get the role",
    color="Role colour, like #22c55e or green (default: none)",
)
async def media_create(interaction: discord.Interaction, member: discord.Member,
                       color: Optional[str] = None):
    if not await _staff_or_refuse(interaction):
        return
    guild = interaction.guild
    public = False   # every space is private since 2026-12-13 (the command's public option was taken off)
    if member.bot:
        await ui_v2.reply(interaction, error_card("Not for bots", "Pick a person, not a bot."))
        return
    missing = _missing_bot_perms(guild)
    if missing:
        await ui_v2.reply(interaction, error_card(
            "I'm missing permissions", f"Give my role **{'** and **'.join(missing)}**, then try again."))
        return
    try:
        colour = parse_colour(color)
    except ValueError:
        await ui_v2.reply(interaction, error_card(
            "That isn't a colour", f"`{color}` didn't work. Use a hex code like `#22c55e`, or a name like `green`."))
        return
    space_name = str(next_space_number(guild))   # always the bot's own number: there is no name option any more

    old = get_space(guild.id, member.id)
    if old:
        parts = space_parts(guild, old)
        if parts["category"] or parts["channels"] or parts["role"]:
            where = f"<#{old['text_id']}>" if guild.get_channel(int(old["text_id"] or 0)) else f"**{old['name']}**"
            await ui_v2.reply(interaction, error_card(
                "They already have one",
                f"{member.mention} already has a media space: {where}.\nRemove it first with `/media remove`."))
            return
        forget_space(guild.id, member.id)  # everything of the old one was deleted by hand: start fresh

    await interaction.response.defer(ephemeral=True, thinking=True)
    staff_roles = [r for r in (guild.get_role(i) for i in CONFIG["staff_role_ids"]) if r]
    after = guild.get_channel(CONFIG["after_category_id"]) if CONFIG["after_category_id"] else None
    if not isinstance(after, discord.CategoryChannel):
        after = None
    reason = f"Media space for {member} (made by {interaction.user})"
    try:
        made = await build_space(guild, member, space_name, public=public, colour=colour,
                                 staff_roles=staff_roles, after_category=after, reason=reason)
    except discord.Forbidden:
        await ui_v2.reply(interaction, error_card(
            "Discord said no",
            "I couldn't finish it, so nothing was left behind. Check that my role has **Manage Roles** and "
            "**Manage Channels** and sits above the roles I should hand out."))
        return
    except discord.HTTPException as ex:
        log.warning("[create] failed for %s: %s", member.id, ex)
        await ui_v2.reply(interaction, error_card(
            "Couldn't make it", f"Discord refused: {ex.text or ex}. Nothing was left behind."))
        return
    save_space(guild.id, member.id, space_name, made, public, interaction.user.id)
    log.info("[create] %s (%s) for %s by %s, %s", space_name, made["category"].id, member.id, interaction.user.id,
             "public" if public else "private")

    who = (f"{icon('globe')}Everyone can see it and join the voice channel. Only {made['role'].mention} can post."
           if public else f"{icon('lock')}Only {made['role'].mention} and staff can see it.")

    # Tell the owner, in their new channel
    welcome = media_card("Welcome to your media space", f"This space is yours, {member.mention}.", icon_key="wave")
    welcome.add_field(name="Your role", value=made["role"].mention, inline=True)
    welcome.add_field(name="Voice channel", value=made["voice"].mention, inline=True)
    welcome.add_field(name="Who can see it", value=who, inline=False)
    try:
        await made["text"].send(view=welcome.view(mention=member.mention),
                                allowed_mentions=discord.AllowedMentions(users=[member], roles=False, everyone=False))
    except Exception as ex:
        log.warning("[create] welcome card: %s", ex)
    await send_requirements(made["text"], guild.id, member.id)

    done = media_card("Media space created", f"{member.mention} now has their own media space.")
    done.add_field(name="Role", value=made["role"].mention, inline=True)
    done.add_field(name="Category", value=f"`{made['category'].name}`", inline=True)
    done.add_field(name="Text channel", value=made["text"].mention, inline=True)
    done.add_field(name="Voice channel", value=made["voice"].mention, inline=True)
    done.add_field(name="Who can see it", value=who, inline=False)
    await ui_v2.reply(interaction, done)

    logged = media_card("Media space created", f"For {member.mention} (`{member.id}`), by {interaction.user.mention}.")
    logged.add_field(name="Space", value=f"`{space_name}`", inline=True)
    logged.add_field(name="Visibility", value="Public" if public else "Private", inline=True)
    logged.add_field(name="Channels", value=f"{made['text'].mention} {made['voice'].mention}", inline=False)
    await send_log(guild, logged)


class ConfirmRemove(discord.ui.ActionRow):
    """Delete / Cancel under the 'are you sure' card of /media remove."""

    def __init__(self, staff_id: int, owner_id: int):
        super().__init__()
        self.staff_id = staff_id
        self.owner_id = owner_id
        self.answered = False

    async def _mine(self, interaction: discord.Interaction) -> bool:
        if interaction.user.id == self.staff_id:
            return True
        await ui_v2.reply(interaction, error_card("Not yours", "Only the person who ran `/media remove` can answer this."))
        return False

    @discord.ui.button(label="Delete it", style=discord.ButtonStyle.danger)
    async def delete_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        if not await self._mine(interaction) or self.answered:
            return
        self.answered = True
        guild = interaction.guild
        rec = get_space(guild.id, self.owner_id)
        if not rec:
            await interaction.response.edit_message(view=ui_v2.layout(error_card("Already gone", "That media space isn't saved any more.")))
            return
        await interaction.response.edit_message(view=ui_v2.layout(media_card(
            "Deleting...", f"Removing **{rec['name']}**.", icon_key="trash")))
        result = await delete_space(guild, rec, f"Media space removed by {interaction.user}")
        if result["failed"]:
            card = error_card("Not everything could be deleted",
                              "Still there: " + ", ".join(f"`{x}`" for x in result["failed"])
                              + "\nFix my permissions and run `/media remove` again.")
        else:
            forget_space(guild.id, self.owner_id)
            card = media_card("Media space removed", f"**{rec['name']}** of <@{self.owner_id}> is gone.", icon_key="trash")
        if result["gone"]:
            card.add_field(name="Deleted", value=", ".join(f"`{x}`" for x in result["gone"])[:1000], inline=False)
        log.info("[remove] %s of %s by %s: gone=%s failed=%s", rec["name"], self.owner_id, interaction.user.id,
                 len(result["gone"]), len(result["failed"]))
        try:
            await interaction.edit_original_response(view=ui_v2.layout(card))
        except Exception as ex:  # e.g. the command was run inside the space that was just deleted
            log.info("[remove] couldn't update the reply: %s", ex)
        if not result["failed"]:
            logged = media_card("Media space removed", f"**{rec['name']}** of <@{self.owner_id}> (`{self.owner_id}`), "
                                f"by {interaction.user.mention}.", icon_key="trash")
            await send_log(guild, logged)

    @discord.ui.button(label="Cancel", style=discord.ButtonStyle.secondary)
    async def cancel_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        if not await self._mine(interaction) or self.answered:
            return
        self.answered = True
        await interaction.response.edit_message(view=ui_v2.layout(media_card("Cancelled", "Nothing was deleted.", icon_key="ok")))


@media.command(name="remove", description="Delete someone's media space: its channels, its category and its role")
@app_commands.describe(user="Whose media space to delete")
async def media_remove(interaction: discord.Interaction, user: discord.User):
    if not await _staff_or_refuse(interaction):
        return
    guild = interaction.guild
    rec = get_space(guild.id, user.id)
    if not rec:
        await ui_v2.reply(interaction, error_card("No media space", f"{user.mention} doesn't have a media space."))
        return
    parts = space_parts(guild, rec)
    if not (parts["category"] or parts["channels"] or parts["role"]):
        forget_space(guild.id, user.id)
        await ui_v2.reply(interaction, media_card(
            "Already gone", f"Everything of **{rec['name']}** was deleted by hand already. I've taken it off the list.", icon_key="ok"))
        return
    lines = []
    if parts["category"]:
        lines.append(f"{icon('dot')}Category `{parts['category'].name}`")
    lines += [f"{icon('dot')}{c.mention}" for c in parts["channels"]]
    if parts["role"]:
        lines.append(f"{icon('dot')}Role {parts['role'].mention}")
    card = media_card(f"Delete {rec['name']}?", f"This deletes {user.mention}'s media space:", icon_key="trash")
    card.add_text("\n".join(lines)[:1500])
    card.add_text("Messages in those channels are gone for good.")
    row = ConfirmRemove(interaction.user.id, user.id)
    view = ui_v2.layout(card, row, timeout=120)

    async def _timed_out():
        if row.answered:
            return
        row.answered = True
        try:
            await interaction.edit_original_response(view=ui_v2.layout(
                media_card("Cancelled", "No answer, so nothing was deleted.", icon_key="ok")))
        except Exception:
            pass

    view.on_timeout = _timed_out
    await interaction.response.send_message(view=view, ephemeral=True, allowed_mentions=ui_v2.NO_PINGS)


@media.command(name="list", description="Every media space in this server")
async def media_list(interaction: discord.Interaction):
    if not await _staff_or_refuse(interaction):
        return
    guild = interaction.guild
    rows = list_spaces(guild.id)
    if not rows:
        await ui_v2.reply(interaction, media_card(
            "No media spaces yet", "Make the first one with `/media create`.", icon_key="list"))
        return
    lines = []
    for r in rows[:25]:
        text = f"<#{r['text_id']}>" if guild.get_channel(int(r["text_id"] or 0)) else "`deleted`"
        voice = f"<#{r['voice_id']}>" if guild.get_channel(int(r["voice_id"] or 0)) else "`deleted`"
        lines.append(f"{icon('globe' if r['public'] else 'lock')}**{r['name']}** · <@{r['owner_id']}> · {text} {voice}")
    card = media_card(f"Media spaces ({len(rows)})", "\n".join(lines), icon_key="list")
    if len(rows) > 25:
        card.add_text(f"...and {len(rows) - 25} more.")
    await ui_v2.reply(interaction, card)


bot.tree.add_command(media)


@bot.tree.error
async def on_app_command_error(interaction: discord.Interaction, error: app_commands.AppCommandError):
    log.exception("command failed: %s", error, exc_info=getattr(error, "original", error))
    try:
        await ui_v2.reply(interaction, error_card("Something went wrong", "That didn't work. Try again, and tell staff if it keeps happening."))
    except Exception:
        pass


@bot.event
async def on_ready():
    _ensure_tables()
    log.info(f"Media Bot ready as {bot.user} ({bot.user.id}) in {len(bot.guilds)} server(s)")
    loaded, created = await ui_v2.sync_emojis(bot)
    log.info("icons ready: %s loaded, %s uploaded", loaded, created)
    for g in bot.guilds:
        await update_old_spaces(g)
    try:
        synced = await bot.tree.sync()
        log.info("Synced %d command(s): %s", len(synced), ", ".join(c.name for c in synced))
        # Commands an older version of this bot left on a server would show up twice or do nothing: clear them
        for g in bot.guilds:
            bot.tree.clear_commands(guild=g)
            await bot.tree.sync(guild=g)
    except Exception as ex:
        log.error("command sync failed: %s", ex)
    try:
        await bot.change_presence(activity=discord.Activity(type=discord.ActivityType.watching, name="media spaces"))
    except Exception:
        pass
    log.info("Media Bot fully started.")


# ─── ENTRY POINT ─────────────────────────────────────────────

if __name__ == "__main__":
    if not CONFIG["token"]:
        raise SystemExit("MEDIA_TOKEN is empty: put the bot's token in C:\\voidbots\\media.env")
    bot.run(CONFIG["token"], log_handler=None)
