#!/usr/bin/env python3
"""
Customer Bot - Customer-facing Discord bot
Handles: ticket system, rules panel, verification, key lookup, HWID resets
"""

import discord
from discord.ext import commands, tasks
from discord import app_commands
import sqlite3
import logging
import asyncio
import aiohttp
import json
import os
import re
import time
import io
import hmac
from datetime import datetime, timezone
from typing import Optional
from http.server import BaseHTTPRequestHandler, HTTPServer
import threading

import ui_v2
import ticket_reviews   # ticket ratings, posted in the main server (2026-12-20)
from ui_v2 import Card, icon
import captcha_gate   # picture captcha before the Invoice ID (2026-12-11)

# ─── ENV / CONFIG ─────────────────────────────────────────────────────────────

def _load_webhooks_env(path: str = os.environ.get("WEBHOOKS_ENV_PATH", r"C:\voidbots\data\webhooks.env")) -> int:
    """
    Read webhook URLs from the shared volume file written by the staff bot.
    Overwrites any env key that is missing or empty, so Railway env vars set
    to blank strings don't block the file values from loading.
    Returns the number of keys loaded.
    """
    if not os.path.isfile(path):
        return 0
    loaded = 0
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, val = line.partition("=")
            key = key.strip()
            val = val.strip().strip('"').strip("'")
            # Overwrite if the env var is missing OR set to an empty string
            if key and val and not os.environ.get(key, "").strip():
                os.environ[key] = val
                loaded += 1
    return loaded

_webhooks_loaded = _load_webhooks_env()

# Env key -> CONFIG key mapping, used to sync CONFIG from env after a live reload
_WEBHOOK_ENV_MAP: dict[str, str] = {
    "WEBHOOK_CUSTOMER_VERIFICATIONS":  "wh_verifications",
    "WEBHOOK_CUSTOMER_HWID_RESETS":    "wh_hwid_resets",
    "WEBHOOK_CUSTOMER_TICKETS_OPENED": "wh_tickets_opened",
    "WEBHOOK_CUSTOMER_TICKETS_CLOSED": "wh_tickets_closed",
    "WEBHOOK_CUSTOMER_TICKET_TRANSCRIPTS": "wh_ticket_transcripts",
    "WEBHOOK_CUSTOMER_KEY_GENERATED":  "wh_key_generated",
    "WEBHOOK_CUSTOMER_BANS":           "wh_bans",
    "LOG_WEBHOOK_URL":                 "log_webhook_url",
}

def _refresh_webhook_config() -> None:
    """
    Re-read /data/webhooks.env and push any new URLs into CONFIG.
    Safe to call repeatedly. Handles the case where the staff bot
    writes webhooks.env AFTER the customer bot started (CONFIG has
    empty strings from the initial env snapshot; this fixes that).
    """
    _load_webhooks_env()  # sets os.environ for any missing/empty keys
    for env_key, cfg_key in _WEBHOOK_ENV_MAP.items():
        val = os.environ.get(env_key, "").strip()
        if val:
            CONFIG[cfg_key] = val  # always overwrite - file is ground truth

def env(key: str, default=None):
    return os.environ.get(key, default)

def env_int(key: str, default: int = 0) -> int:
    val = os.environ.get(key, "").strip()
    try:
        return int(val) if val else default
    except ValueError:
        return default


def env_ids(key: str) -> list:
    """Role IDs from a comma or space separated list (added 2026-12-10 for the owner roles)."""
    return [int(x) for x in os.environ.get(key, "").replace(",", " ").split() if x.isdigit()]

CONFIG = {
    "token":                   env("DISCORD_TOKEN") or env("TOKEN"),
    "guild_id":                env_int("GUILD_ID"),
    "admin_role_id":           env_int("ADMIN_ROLE_ID"),
    "owner_role_ids":          env_ids("CUSTOMER_OWNER_ROLE_IDS"),   # owners can set up everything
    "management_role_id":               env_int("MANAGEMENT_ROLE_ID"),
    "resetup_needed_role_id":           env_int("RESETUP_NEEDED_ROLE_ID"),
    "resetup_needed_payment_role_id":   env_int("RESETUP_NEEDED_PAYMENT_ROLE_ID"),
    "verified_role_id":                 env_int("VERIFIED_ROLE_ID"),
    "setup_pings_role_id":     env_int("SETUP_PINGS_ROLE_ID"),
    "setup_alerts_channel_id": env_int("SETUP_ALERTS_CHANNEL_ID"),
    "ticket_category_id":      env_int("TICKET_CATEGORY_ID"),
    # Per-ticket-type Discord category channel IDs (auto-created on startup if missing)
    "ticket_cat_support":      env_int("TICKET_CAT_SUPPORT"),
    "ticket_cat_setup":        env_int("TICKET_CAT_SETUP"),
    "ticket_cat_purchase":     env_int("TICKET_CAT_PURCHASE"),
    "ticket_cat_management":   env_int("TICKET_CAT_MANAGEMENT"),
    "ticket_cat_hwid_reset":   env_int("TICKET_CAT_HWID_RESET"),
    "rules_channel_id":        env_int("RULES_CHANNEL_ID"),
    "verify_channel_id":       env_int("VERIFY_CHANNEL_ID"),
    # Where one-time invites land (the main bot's purchase tickets ask for them). Empty: the channel everyone
    # can see, preferring one named verify. Added 2026-12-11.
    "invite_channel_id":       env_int("INVITE_CHANNEL_ID"),
    "hwid_channel_id":         env_int("HWID_CHANNEL_ID"),
    "ticket_channel_id":       env_int("TICKET_CHANNEL_ID"),
    # Per-channel webhook URLs (from staff bot's auto-setup output)
    "wh_verifications":        env("WEBHOOK_CUSTOMER_VERIFICATIONS"),
    "wh_hwid_resets":          env("WEBHOOK_CUSTOMER_HWID_RESETS"),
    "wh_tickets_opened":       env("WEBHOOK_CUSTOMER_TICKETS_OPENED"),
    "wh_tickets_closed":       env("WEBHOOK_CUSTOMER_TICKETS_CLOSED"),
    "wh_ticket_transcripts":   env("WEBHOOK_CUSTOMER_TICKET_TRANSCRIPTS"),
    "wh_key_generated":        env("WEBHOOK_CUSTOMER_KEY_GENERATED"),
    "wh_bans":                 env("WEBHOOK_CUSTOMER_BANS"),
    # Fallback: single webhook for any event type not explicitly wired
    "log_webhook_url":         env("LOG_WEBHOOK_URL"),
    "db_path":                 env("DB_PATH", "/data/keylock.db"),
    "key_prefix":              env("KEY_PREFIX", "KL"),
    "api_port":                env_int("PORT", 8080),
    "void_bot_url":            env("VOID_BOT_URL", ""),
    "internal_api_key":        env("INTERNAL_API_KEY", ""),
    "max_hwid_resets":         env_int("MAX_HWID_RESETS", 1),
    "logo_url":                env("LOGO_URL"),
}

# ─── LOGGING ──────────────────────────────────────────────────────────────────

os.makedirs(os.path.dirname(os.path.abspath(CONFIG["db_path"])), exist_ok=True)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    handlers=[logging.StreamHandler()],
)
log = logging.getLogger("CustomerBot")

# ─── DATABASE ─────────────────────────────────────────────────────────────────

def get_db() -> sqlite3.Connection:
    path = CONFIG["db_path"]
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    conn = sqlite3.connect(path, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    # Shared DB with staff bot - wait for locks instead of raising immediately.
    conn.execute("PRAGMA busy_timeout=5000")
    return conn

def lookup_user(discord_id: str) -> Optional[sqlite3.Row]:
    with get_db() as conn:
        return conn.execute(
            "SELECT * FROM users WHERE discord_id = ? AND status != 'banned'",
            (str(discord_id),)
        ).fetchone()

def lookup_key(key: str) -> Optional[sqlite3.Row]:
    with get_db() as conn:
        return conn.execute(
            "SELECT * FROM users WHERE key = ?",
            (key.upper(),)
        ).fetchone()

def register_key_to_discord(key: str, discord_id: str) -> bool:
    """Link a key to a discord ID for verification. Returns True on success."""
    with get_db() as conn:
        row = conn.execute("SELECT * FROM users WHERE key = ?", (key.upper(),)).fetchone()
        if not row:
            return False
        if row["discord_id"] and row["discord_id"] != str(discord_id):
            return False
        conn.execute(
            "UPDATE users SET discord_id = ? WHERE key = ?",
            (str(discord_id), key.upper())
        )
        conn.commit()
    return True

def reset_hwid(discord_id: str) -> tuple[bool, str]:
    """Reset HWID for a user. Returns (success, message)."""
    with get_db() as conn:
        row = conn.execute(
            "SELECT * FROM users WHERE discord_id = ?",
            (str(discord_id),)
        ).fetchone()
        if not row:
            return False, "No key linked to your account."
        max_resets = CONFIG.get("max_hwid_resets", 1)
        if row["hwid_resets"] >= max_resets:
            return False, f"You have used all {max_resets} HWID reset(s). Open a ticket for further assistance."
        conn.execute(
            "UPDATE users SET hwid = NULL, hwid_resets = hwid_resets + 1 WHERE discord_id = ?",
            (str(discord_id),)
        )
        conn.commit()
        remaining = max_resets - row["hwid_resets"] - 1
        return True, f"HWID reset successfully. You have **{remaining}** reset(s) remaining."

# ─── WEBHOOK LOGGING ──────────────────────────────────────────────────────────

async def send_log(
    title: str,
    description: str,
    color: int = 0x5865F2,
    fields: list = None,
    webhook_key: str = "log_webhook_url",
    thumbnail_url: str = None,
    footer: str = None,
    attachment_bytes: bytes = None,
    attachment_filename: str = None,
    icon_key: str = None,
):
    """
    Send a Components V2 log to the appropriate staff Discord channel via webhook.
    Pass attachment_bytes + attachment_filename to upload a file alongside the message.
    icon_key is a ui_v2 icon shown before the title.
    """
    _refresh_webhook_config()
    url = CONFIG.get(webhook_key) or CONFIG.get("log_webhook_url")
    if not url:
        log.warning("send_log: no webhook URL for key=%s - check webhooks.env or staff bot /setup", webhook_key)
        return
    # Webhooks ignore components unless the URL asks for them
    url = ui_v2.with_components(url)

    now_str = datetime.now(timezone.utc).strftime("%d/%m/%Y %H:%M UTC")

    # Build Components V2 body
    comps: list = []

    # Header row: title + optional thumbnail as section accessory
    heading = f"### {icon(icon_key)}{title}"
    if thumbnail_url:
        comps.append({
            "type": 9,
            "components": [{"type": 10, "content": heading}],
            "accessory": {"type": 11, "media": {"url": thumbnail_url}},
        })
    else:
        comps.append({"type": 10, "content": heading})

    comps.append({"type": 14, "divider": True, "spacing": 1})

    # Description
    if description:
        comps.append({"type": 10, "content": description})

    # Fields - group inline fields on same line, block fields on own line
    if fields:
        comps.append({"type": 14, "divider": False, "spacing": 1})
        inline_buf: list = []
        for f in fields:
            chunk = f"`{f['name']}` {f['value']}"
            if f.get("inline"):
                inline_buf.append(chunk)
                if len(inline_buf) >= 3:
                    comps.append({"type": 10, "content": " • ".join(inline_buf)})
                    inline_buf = []
            else:
                if inline_buf:
                    comps.append({"type": 10, "content": " • ".join(inline_buf)})
                    inline_buf = []
                comps.append({"type": 10, "content": f"**{f['name']}**\n{f['value']}"})
        if inline_buf:
            comps.append({"type": 10, "content": " • ".join(inline_buf)})

    # V2 messages only show attachments that a File component points at
    if attachment_bytes and attachment_filename:
        comps.append({"type": 13, "file": {"url": f"attachment://{attachment_filename}"}})

    # Footer + timestamp
    footer_parts = []
    if footer:
        footer_parts.append(footer)
    footer_parts.append(now_str)
    comps.append({"type": 14, "divider": False, "spacing": 1})
    comps.append({"type": 10, "content": f"-# {' • '.join(footer_parts)}"})

    payload = {
        "flags": 1 << 15,
        "components": [{"type": 17, "accent_color": color, "components": comps}],
        "allowed_mentions": {"parse": []},
    }

    try:
        async with aiohttp.ClientSession() as session:
            if attachment_bytes and attachment_filename:
                form = aiohttp.FormData()
                form.add_field("payload_json", json.dumps(payload), content_type="application/json")
                ext = attachment_filename.rsplit(".", 1)[-1].lower()
                mime = "text/html" if ext == "html" else "text/plain"
                form.add_field("files[0]", attachment_bytes, filename=attachment_filename, content_type=mime)
                async with session.post(url, data=form) as resp:
                    if resp.status not in (200, 204):
                        raw = await resp.text()
                        log.warning("send_log(+file) webhook %s returned %d: %s", webhook_key, resp.status, raw[:200])
            else:
                async with session.post(url, json=payload) as resp:
                    if resp.status not in (200, 204):
                        raw = await resp.text()
                        log.warning("send_log webhook %s returned %d: %s", webhook_key, resp.status, raw[:200])
    except Exception as exc:
        log.warning("send_log failed for key=%s: %s", webhook_key, exc)

# ─── HEALTH SERVER ─────────────────────────────────────────────────────────────

class HealthHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"OK")

    def do_POST(self):
        # /deliver_key : staff bot asks this bot to DM a license key to a member.
        # This bot lives in the customer guild, so it can reach customers the
        # staff bot cannot. Auth via the shared INTERNAL_API_KEY.
        # /invite : the main bot asks for a one-time, 5-minute invite to this server (the Customer Invite
        # button in its purchase tickets, 2026-12-11). Only from this machine, and only with the INTERNAL_API_KEY.
        if self.path not in ("/deliver_key", "/invite"):
            self.send_response(404)
            self.end_headers()
            return
        try:
            length = int(self.headers.get("Content-Length", 0))
            body = json.loads(self.rfile.read(length) or b"{}")
        except Exception:
            self._json({"ok": False, "error": "bad json"}, 400)
            return
        expected = CONFIG.get("internal_api_key", "")
        if self.path == "/invite":
            self._invite(body, expected)
            return
        if expected and body.get("api_key") != expected:
            self._json({"ok": False, "error": "forbidden"}, 403)
            return
        did = str(body.get("discord_id") or "").strip()
        key = str(body.get("key") or "").strip()
        product = body.get("product") or "private"
        expires_label = body.get("expires_label") or "Lifetime"
        if not did or not key:
            self._json({"ok": False, "error": "missing discord_id or key"}, 400)
            return
        loop = getattr(bot, "loop", None)
        if loop is None or not loop.is_running():
            self._json({"ok": False, "error": "bot not ready"}, 503)
            return
        try:
            fut = asyncio.run_coroutine_threadsafe(
                _dm_key(did, key, product, expires_label), loop
            )
            result = fut.result(timeout=20)
        except Exception as ex:
            result = {"ok": False, "error": f"dispatch failed: {ex}"}
        self._json(result, 200 if result.get("ok") else 502)

    def _invite(self, body: dict, expected: str):
        """POST /invite {api_key, discord_id, reason} -> {ok, url, code, expires_at, guild} or {ok, already_member}."""
        body = body if isinstance(body, dict) else {}
        given = str(body.get("api_key") or "").encode()
        if (not expected or self.client_address[0] not in ("127.0.0.1", "::1")
                or not hmac.compare_digest(given, expected.encode())):
            self._json({"ok": False, "error": "forbidden"}, 403)
            return
        loop = getattr(bot, "loop", None)
        if loop is None or not loop.is_running():
            self._json({"ok": False, "error": "bot not ready"}, 503)
            return
        try:
            fut = asyncio.run_coroutine_threadsafe(
                _make_invite(str(body.get("discord_id") or "").strip(), str(body.get("reason") or "")[:400]), loop
            )
            result = fut.result(timeout=20)
        except Exception as ex:
            result = {"ok": False, "error": f"dispatch failed: {ex}"}
        self._json(result, 200 if result.get("ok") else 502)

    def _json(self, data: dict, status: int = 200):
        payload = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args):
        pass

def start_health_server(port: int):
    server = HTTPServer(("", port), HealthHandler)
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    log.info(f"Health server on :{port}")

# ─── ONE-TIME INVITES (for the main bot's purchase tickets, added 2026-12-11) ──
# The main bot isn't in this server, so its Customer Invite button asks this bot (POST /invite above).

INVITE_MAX_AGE = 300   # seconds: the invite runs out after 5 minutes, and works once


def _invite_channel(guild: discord.Guild):
    """INVITE_CHANNEL_ID, else VERIFY_CHANNEL_ID, else a channel everyone can see (one named verify first)."""
    for key in ("invite_channel_id", "verify_channel_id"):
        ch = guild.get_channel(CONFIG.get(key) or 0)
        if isinstance(ch, discord.TextChannel):
            return ch
    me, everyone = guild.me, guild.default_role
    open_to_all = [c for c in guild.text_channels
                   if c.permissions_for(everyone).view_channel and c.permissions_for(me).create_instant_invite]
    return next((c for c in open_to_all if "verify" in c.name.lower()), open_to_all[0] if open_to_all else None)


async def _make_invite(discord_id: str, reason: str) -> dict:
    """A 1-use, 5-minute invite to this server. Nothing is made for someone who's already a member."""
    if not discord_id.isdigit():
        return {"ok": False, "error": "no customer Discord ID"}
    guild = bot.get_guild(CONFIG["guild_id"])
    if guild is None:
        return {"ok": False, "error": "the customer Discord isn't reachable"}
    member = guild.get_member(int(discord_id))
    if member is None:
        try:
            member = await guild.fetch_member(int(discord_id))
        except discord.HTTPException:
            member = None
    if member is not None:
        return {"ok": True, "already_member": True, "guild": guild.name}
    channel = _invite_channel(guild)
    if channel is None:
        return {"ok": False, "error": "no channel the bot can make invites in"}
    try:
        inv = await channel.create_invite(max_age=INVITE_MAX_AGE, max_uses=1, unique=True, temporary=False,
                                          reason=reason or "One-time invite from a purchase ticket")
    except discord.HTTPException as ex:
        log.warning("Invite for %s failed: %s", discord_id, ex)
        return {"ok": False, "error": f"Discord refused the invite ({ex.status})"}
    expires = int(inv.expires_at.timestamp()) if inv.expires_at else int(datetime.now(timezone.utc).timestamp()) + INVITE_MAX_AGE
    log.info("One-time invite %s (#%s) for %s: %s", inv.code, channel.name, discord_id, reason)
    return {"ok": True, "url": inv.url, "code": inv.code, "expires_at": expires, "guild": guild.name,
            "channel": channel.name}

# ─── CARD HELPERS ─────────────────────────────────────────────────────────────
# Channel/interaction/DM messages are ui_v2 Cards (Components V2 LayoutViews).
# Panels and log webhooks are hand-built Components V2 JSON (see below).

BRAND_COLOR = 0x60A5FA  # Customer brand blue (lighter)

# This bot's icons: the blue set. Only the emojis change; every layout stays as it was (2026-12-10).
ui_v2.set_theme("Void Customer", BRAND_COLOR, "blue", logo_url=CONFIG.get("logo_url") or None)

# Owner roles (CUSTOMER_OWNER_ROLE_IDS) may do everything the admin role may, setup commands included.
SETUP_ROLE_IDS = [r for r in (CONFIG["admin_role_id"], *CONFIG["owner_role_ids"]) if r] or [0]


def _is_owner(member) -> bool:
    ids = set(CONFIG["owner_role_ids"])
    return bool(ids) and any(r.id in ids for r in getattr(member, "roles", []))

async def _void_verify(invoice_id: str, discord_id: str) -> dict:
    """
    Call void_bot's /verify endpoint to validate an invoice ID.
    Returns the JSON response dict, or raises RuntimeError on failure.
    Response shape:
      {"valid": True,  "invoice_id": "...", "product": "..."}
      {"valid": False, "reason": "not_found" | "wrong_user"}
      {"error": "..."}
    """
    base_url = CONFIG.get("void_bot_url", "").rstrip("/")
    if not base_url:
        raise RuntimeError("VOID_BOT_URL not configured")
    api_key = CONFIG.get("internal_api_key", "")
    payload = {"api_key": api_key, "invoice_id": invoice_id, "discord_id": discord_id}
    async with aiohttp.ClientSession() as sess:
        async with sess.post(
            f"{base_url}/verify",
            json=payload,
            timeout=aiohttp.ClientTimeout(total=8),
        ) as resp:
            return await resp.json()

def _branded(card: Card) -> Card:
    """If LOGO_URL is set, show the logo as the card's thumbnail (top-right corner)."""
    if CONFIG.get("logo_url"):
        card.set_thumbnail(url=CONFIG["logo_url"])
    return card

async def _reply_v2(
    interaction: discord.Interaction,
    card: Card,
    ephemeral: bool = True,
):
    """Respond to an interaction with a branded card (response or followup, whichever is open)."""
    await ui_v2.reply(interaction, _branded(card), ephemeral=ephemeral)

# ─── COMPONENTS V2 PANEL HELPERS ──────────────────────────────────────────────
# Panel messages (verify, ticket, hwid, rules, info) are posted via Discord REST
# API directly with flags=IS_COMPONENTS_V2. Persistent discord.py views handle
# the button interactions (custom_ids match the payload buttons).

async def _post_channel_v2(channel: discord.TextChannel, payload: dict) -> None:
    """POST a Components v2 message to a channel via Discord REST API."""
    url = f"https://discord.com/api/v10/channels/{channel.id}/messages"
    headers = {
        "Authorization": f"Bot {CONFIG['token']}",
        "Content-Type": "application/json",
    }
    files = panel_banners.files_in(payload)
    if files:   # a header banner goes up with the message
        if await panel_banners.send("POST", url, CONFIG["token"], payload, files) is None:
            raise RuntimeError("Discord API refused the panel (see the log)")
        return
    async with aiohttp.ClientSession() as session:
        async with session.post(url, json=payload, headers=headers) as resp:
            if resp.status not in (200, 201):
                body = await resp.text()
                log.error("_post_channel_v2 #%s failed %d: %s", channel.name, resp.status, body)
                raise RuntimeError(f"Discord API {resp.status}")


# Per-panel header banners (2026-12-12): a picture named customer_<panel> in the banner folder goes on top of
# that panel. The folder is BANNER_DIR from customer.env, else "banners" next to the database.
import panel_banners  # noqa: E402
panel_banners.setup(os.path.dirname(os.path.abspath(CONFIG["db_path"])))


def _v2_banner(key: str = "") -> list:
    """The panel's own header banner if it has one, else LOGO_URL, else nothing."""
    banner = panel_banners.gallery(f"customer_{key}") if key else []
    if banner:
        return banner
    url = CONFIG.get("logo_url")
    if not url:
        return []
    return [{"type": 12, "items": [{"media": {"url": url}}]}]


def _v2_section(text: str, btn_label: str, btn_custom_id: str,
                btn_emoji_name: str = None, btn_style: int = 2) -> dict:
    """Section (type 9): TextDisplay left + Button accessory right, Pyrex style."""
    btn: dict = {
        "type": 2,
        "label": btn_label,
        "style": btn_style,
        "custom_id": btn_custom_id,
    }
    if btn_emoji_name:
        em = ui_v2.emoji_obj(btn_emoji_name)
        if em:
            btn["emoji"] = em
    return {
        "type": 9,
        "components": [{"type": 10, "content": text}],
        "accessory": btn,
    }


def _v2_link_button(label: str, url: str, emoji_name: str = None) -> dict:
    """Link button (style 5): opens the url in the browser. No custom_id, so no handler is needed."""
    btn: dict = {"type": 2, "style": 5, "label": label, "url": url}
    if emoji_name:
        em = ui_v2.emoji_obj(emoji_name)
        if em:
            btn["emoji"] = em
    return btn


def _v2_container(body: list, accent: int = 0x2b2d31) -> dict:
    """Wrap body in a Container with IS_COMPONENTS_V2 flag and accent color."""
    return {
        "flags": 1 << 15,
        "components": [{"type": 17, "accent_color": accent, "components": body}],
    }


def _ticket_panel_payload() -> dict:
    body: list = []
    body.extend(_v2_banner("tickets"))
    body.append({"type": 10, "content": (
        ("" if panel_banners.has("customer_tickets") else f"# {icon('ticket')}Support\n") +   # the banner has the title
        "Pick a category below and we'll open a **private channel** just for you and the team.\n\n"
        "-# Only you and our staff can see your ticket channel."
    )})
    body.append({"type": 14})
    for cat_id, cat in TICKET_CATEGORIES.items():
        body.append({"type": 14})
        body.append(_v2_section(
            f"{icon(cat['emoji_key'])}**{cat['label']}** - {cat['desc']}",
            cat["label"],
            f"ticket_open_{cat_id}",
            btn_emoji_name=cat["emoji_key"],
            btn_style=2,
        ))
        # Re-Setup sits right after Setup in the panel
        if cat_id == "setup":
            body.append({"type": 14})
            body.append(_v2_section(
                f"{icon('arrow')}**Re-Setup** - Already set up? Open a re-setup request",
                "Re-Setup",
                "ticket_open_resetup",
                btn_emoji_name="arrow",
                btn_style=2,
            ))
    return _v2_container(body, accent=BRAND_COLOR)


def _verify_panel_payload() -> dict:
    lock_pfx   = icon("lock")
    ticket_pfx = icon("ticket")
    verify_pfx = icon("verify")
    bullet     = icon("dot") or "• "
    body: list = []
    body.extend(_v2_banner("verify"))
    body.append({"type": 10, "content": (
        ("" if panel_banners.has("customer_verify") else f"# {lock_pfx}Verification\n") +
        "Enter your **Invoice ID** below to verify your purchase and unlock your access.\n\n"
        "-# Your Invoice ID was provided by staff after your order was confirmed."
    )})
    body.append({"type": 14})
    body.append({"type": 10, "content": (
        f"{ticket_pfx}**HOW IT WORKS**\n"
        f"{bullet}After purchase, staff will give you an Invoice ID.\n"
        f"{bullet}Click Verify below, then type the code from the picture and that ID.\n"
        f"{bullet}Lost access? Use the same Invoice ID to re-verify anytime."
    )})
    body.append({"type": 14})
    body.append(_v2_section(
        f"{verify_pfx}**HAVE AN INVOICE ID?**\n"
        f"{bullet}Click below and enter it when prompted.",
        "Verify",
        "verify_button",
        btn_emoji_name="verify",
        btn_style=2,
    ))
    return _v2_container(body, accent=BRAND_COLOR)


def _hwid_panel_payload() -> dict:
    gear_pfx = icon("gear")
    chip_pfx = icon("chip")
    warn_pfx = icon("warn")
    bullet   = icon("dot") or "• "
    body: list = []
    body.extend(_v2_banner("hwid"))
    body.append({"type": 10, "content": (
        ("" if panel_banners.has("customer_hwid") else f"## {gear_pfx}HWID Reset\n") +
        "Changed hardware or reinstalled Windows? Reset your hardware ID here."
    )})
    body.append({"type": 14})
    body.append({"type": 10, "content": (
        f"{warn_pfx}**BEFORE YOU RESET**\n"
        f"{bullet}You have a limited number of resets - use them wisely.\n"
        f"{bullet}HWID resets are logged and monitored by staff.\n"
        f"{bullet}Used all your resets? Open a support ticket instead."
    )})
    body.append({"type": 14})
    body.append(_v2_section(
        f"{chip_pfx}**RESET YOUR HARDWARE ID**\n"
        f"{bullet}Click the button to consume one of your available resets.",
        "Reset HWID",
        "hwid_reset_button",
        btn_emoji_name="chip",
    ))
    return _v2_container(body, accent=BRAND_COLOR)


def _rules_panel_payload() -> dict:
    rules_pfx  = icon("rules")
    bullet     = icon("dot") or "- "
    cross_pfx  = icon("error")
    warn_pfx   = icon("warn")
    shield_pfx = icon("shield")
    lock_pfx   = icon("lock")

    body: list = []
    body.extend(_v2_banner("rules"))
    body.append({"type": 10, "content": (
        ("" if panel_banners.has("customer_rules") else f"# {rules_pfx}Server Rules\n") +
        "-# By using this server and our software you agree to all rules below. "
        "Violations may result in key termination or permanent blacklisting."
    )})
    body.append({"type": 14})

    body.append({"type": 10, "content": (
        f"{shield_pfx}**RULES & TERMS**\n"
        "All rules from our main terms of service apply here. "
        "Using our software means you agree to everything listed.\n\n"
        f"{shield_pfx}**SHARING INFORMATION**\n"
        "Do not share our software, procedures, or any member information:\n"
        f"{bullet}Loader photos / videos\n"
        f"{bullet}Injection methods or instructions\n"
        f"{bullet}Backdooring users, or helping staff/devs detect features\n"
        f"{bullet}Recording setups, screenshotting or screensharing this server"
    )})
    body.append({"type": 14})

    body.append({"type": 10, "content": (
        f"{lock_pfx}**ACCOUNT & SERVER ACCESS**\n"
        "Lost account access may mean no re-invite. Keep your account secure. "
        "Token-logged spam accounts are banned instantly and may need a new key.\n\n"
        f"{lock_pfx}**PAUSING KEYS**\n"
        "To pause your key, open a ticket and speak to staff. "
        "Pauses last up to 2 weeks, then resume automatically. "
        "Respect staff - they are not 24/7. Disrespect may result in a timeout or ban. "
        "Serious issues: report to management."
    )})
    body.append({"type": 14})

    body.append({"type": 10, "content": (
        f"{cross_pfx}**MULTI SOFTWARE POLICY**\n"
        "Using or affiliating with any other cheat / bypass while using our software is prohibited. "
        "Caught using or promoting another product - key terminated, no refund.\n"
        f"{bullet}Includes other Discord tags, vanities in your profile, etc.\n\n"
        f"{cross_pfx}**PC CHECKING**\n"
        "No PC checking of any kind:\n"
        f"{bullet}Self scanning - scanning friends - general server PC checks\n\n"
        f"{cross_pfx}**REPORTING**\n"
        "Knowing about a TOS / rule breach and not reporting it can get you punished too. "
        "Friends breaking rules, leaks, suspicious DMs/solicits, anything that harms the community.\n\n"
        f"{cross_pfx}**DISRESPECT TO OTHER PRODUCTS**\n"
        f"Insults or attacks toward other software providers are banned. "
        "**Immediate key termination. ZERO TOLERANCE.**"
    )})
    body.append({"type": 14})

    body.append({"type": 10, "content": (
        f"{shield_pfx}**RESETUPS**\n"
        "Resetups are free UNLESS you:\n"
        f"{bullet}Destruct without PC check proof\n"
        f"{bullet}Break or disable something yourself\n"
        f"{bullet}Factory reset without approval or valid proof\n\n"
        "**Factory resets require** a ticket, valid proof, and staff approval.\n\n"
        "**PC Check proof must include:**\n"
        f"{bullet}Screenshot/VOD of scan or ban\n"
        f"{bullet}Visible PC checker roles\n"
        f"{bullet}Date and time\n\n"
        "Violations incur a **$10 setup fee**. Repeated offences may result in blacklisting."
    )})
    body.append({"type": 14})

    body.append({"type": 10, "content": (
        f"{warn_pfx}**DISCLOSURE**\n"
        "Failure to follow these rules or failure to report a rule break will result in:\n"
        f"{bullet}Permanent blacklisting from our services without refund\n"
        f"{bullet}Further punishment to the user/s who vouched or invited you"
    )})
    body.append({"type": 14})

    body.append({"type": 10, "content": "-# Last updated by staff"})
    return _v2_container(body, accent=BRAND_COLOR)


# Download buttons on the "Awaiting Setup?" panel (added 2026-12-11): the apps the Setup Team connects with.
# AnyDesk's official Windows download page, and RustDesk's own link (always opens its newest release).
ANYDESK_DOWNLOAD_URL  = "https://anydesk.com/en/downloads/windows"
RUSTDESK_DOWNLOAD_URL = "https://rustdesk.com/download"


def _setup_info_payload(ticket_ref: str, alerts_ref: str) -> dict:
    gear_pfx   = icon("warn")
    bell_pfx   = icon("lock")
    ticket_pfx = icon("ticket")
    dl_pfx     = icon("download")
    arrow_pfx  = icon("arrow")
    warn_pfx   = icon("warn")
    bullet     = icon("dot") or "• "

    body: list = []
    body.extend(_v2_banner("setup"))

    pings_role_id = CONFIG.get("setup_pings_role_id")
    role_ref = f"<@&{pings_role_id}>" if pings_role_id else "@Setup Pings"

    body.append({"type": 10, "content": (
        ("" if panel_banners.has("customer_setup") else f"# {gear_pfx}Awaiting Setup?\n") +
        "Complete every step below, then wait for the Setup Team."
    )})
    body.append({"type": 14})

    body.append(_v2_section(
        f"{bell_pfx}**GET SETUP PINGS ROLE**\n"
        f"{bullet}Click the button to get the {role_ref} role. Click again to remove it.",
        "Setup Pings",
        "setup_pings_toggle",
        btn_emoji_name="arrow",
    ))
    body.append({"type": 14})

    body.append({"type": 10, "content": (
        f"{ticket_pfx}**OPEN A SETUP TICKET**\n"
        f"{bullet}Open a setup ticket here: {ticket_ref}\n"
        "-# Your Invoice ID is in your DMs."
    )})
    body.append({"type": 14})

    body.append({"type": 10, "content": (
        f"{dl_pfx}**INSTALL ANYDESK OR RUSTDESK**\n"
        f"{bullet}The Setup Team connects to your PC with one of these. Install it before your setup."
    )})
    body.append({"type": 1, "components": [
        _v2_link_button("Download AnyDesk", ANYDESK_DOWNLOAD_URL, "download"),
        _v2_link_button("Download RustDesk", RUSTDESK_DOWNLOAD_URL, "download"),
    ]})
    body.append({"type": 14})

    body.append({"type": 10, "content": (
        f"{arrow_pfx}**WAIT FOR SETUP TEAM**\n"
        f"{bullet}Check {alerts_ref} regularly.\n"
        f"{bullet}When a setup team member is available, ping them in your ticket **once** "
        "with your **AnyDesk code & invoice ID**."
    )})
    body.append({"type": 14})

    body.append({"type": 10, "content": (
        f"{warn_pfx}**IMPORTANT**\n"
        f"{bullet}Do **NOT** ping staff unless they have announced they are available for setups."
    )})

    return _v2_container(body, accent=BRAND_COLOR)


# ─── TICKET CATEGORY LIFECYCLE ───────────────────────────────────────────────
# Categories are created on demand when the first ticket of that type is opened,
# and deleted automatically when the last ticket in them is closed.

async def _move_category_to_bottom(guild: discord.Guild, category: discord.CategoryChannel) -> None:
    """Keep a category below every other one (the Re-Setup category, 2026-12-15)."""
    cats = sorted(guild.categories, key=lambda c: (c.position, c.id))
    if not cats or cats[-1].id == category.id:
        return
    try:
        await category.edit(position=len(cats) - 1, reason="Re-Setup tickets stay at the bottom")
    except discord.HTTPException as exc:
        log.warning("Could not move %s to the bottom: %s", category.name, exc)


async def _get_or_create_ticket_category(guild: discord.Guild, cat_id: str) -> discord.CategoryChannel | None:
    """
    Return the Discord category for the given ticket type.
    Creates it on the fly if it does not exist yet.
    Caches the ID in CONFIG so subsequent lookups are free.

    Uses a three-stage lookup:
      1. Cached category ID in CONFIG (free)
      2. guild.categories cache - case-insensitive name match
      3. guild.fetch_channels() REST call - catches categories the bot
         can't see in its local cache (missing VIEW_CHANNEL overwrite)
    """
    cat        = _category_def(cat_id)
    config_key = cat["config_key"]
    cat_name   = cat["cat_name"]  # Discord-safe name (no slashes)

    # 1. Fast path: cached and still valid
    cached_id = CONFIG.get(config_key)
    if cached_id:
        ch = guild.get_channel(cached_id)
        if ch:
            return ch
        log.warning("Cached category ID %d for %s is stale, re-resolving", cached_id, cat_name)

    # 2. Search the in-memory cache (case-insensitive match)
    cached_cats = [(c.name, c.id) for c in guild.categories]
    log.info("Category lookup for %s - cache has %d categories: %s", cat_name, len(cached_cats), cached_cats)
    existing = next(
        (c for c in guild.categories if c.name.lower() == cat_name.lower()),
        None,
    )
    if existing:
        CONFIG[config_key] = existing.id
        log.info("Reused cached category %s (%d) for ticket type %s", existing.name, existing.id, cat_id)
        return existing

    # 3. Cache miss - fetch fresh from Discord REST API.
    #    Needed when bot lacks VIEW_CHANNEL on the category and it's absent from cache.
    log.info("Category %s not in cache for %s - fetching from API", cat_name, cat_id)
    try:
        all_channels = await guild.fetch_channels()
        api_cats = [(c.name, c.id) for c in all_channels if isinstance(c, discord.CategoryChannel)]
        log.info("API fetch returned %d categories: %s", len(api_cats), api_cats)
        existing = next(
            (c for c in all_channels
             if isinstance(c, discord.CategoryChannel) and c.name.lower() == cat_name.lower()),
            None,
        )
        if existing:
            CONFIG[config_key] = existing.id
            log.info("Reused API-fetched category %s (%d) for ticket type %s", existing.name, existing.id, cat_id)
            return existing
    except Exception as exc:
        log.warning("fetch_channels failed: %s", exc)

    # None found anywhere - create the category now
    log.info("Creating new Discord category %s for ticket type %s", cat_name, cat_id)
    admin_role = guild.get_role(CONFIG["admin_role_id"])
    mgmt_role  = guild.get_role(CONFIG["management_role_id"])
    overwrites: dict = {
        guild.default_role: discord.PermissionOverwrite(view_channel=False),
    }
    # FAC resetting category: management only; all others: admin role
    if cat_id == "hwid_reset":
        if mgmt_role:
            overwrites[mgmt_role] = discord.PermissionOverwrite(
                view_channel=True, manage_channels=True,
                send_messages=True, read_message_history=True,
            )
    else:
        if admin_role:
            overwrites[admin_role] = discord.PermissionOverwrite(
                view_channel=True, manage_channels=True,
                send_messages=True, read_message_history=True,
            )

    # Place new ticket category at the bottom of the server
    position = max((c.position for c in guild.categories), default=0) + 1

    try:
        new_cat = await guild.create_category(
            name=cat_name,
            overwrites=overwrites,
            position=position,
            reason=f"Ticket category for {cat['label']}",
        )
        CONFIG[config_key] = new_cat.id
        log.info("Created Discord category %s (%d) for ticket type %s", cat_name, new_cat.id, cat_id)
        return new_cat
    except discord.Forbidden:
        log.error("Missing Manage Channels - cannot create category %s", cat_name)
        return None
    except discord.HTTPException as exc:
        log.error("Failed to create category %s: %s", cat_name, exc)
        return None


# Re-setup tickets have their own category at the bottom of the server (2026-12-15). It is not a panel option:
# a ticket becomes a re-setup from the Re-Setup button or the opener's Re-Setup role.
RESETUP_CATEGORY = {"label": "Re-Setup", "cat_name": "Re-Setup", "channel_prefix": "resetup", "config_key": "ticket_cat_resetup"}


def _category_def(cat_id: str) -> dict:
    return RESETUP_CATEGORY if cat_id == "resetup" else TICKET_CATEGORIES[cat_id]


def _cat_id_for_channel(channel: discord.TextChannel) -> str | None:
    """Find which TICKET_CATEGORIES key a ticket channel belongs to, via topic or name prefix."""
    if channel.topic and " | " in channel.topic:
        label = channel.topic.split(" | ")[0].strip()
        if label == RESETUP_CATEGORY["label"]:
            return "resetup"
        for cid, cat in TICKET_CATEGORIES.items():
            if cat["label"] == label:
                return cid
    # Fallback: match the channel name prefix
    if channel.name.startswith(RESETUP_CATEGORY["channel_prefix"] + "-"):
        return "resetup"
    for cid, cat in TICKET_CATEGORIES.items():
        if channel.name.startswith(cat["channel_prefix"] + "-"):
            return cid
    return None


async def _cleanup_empty_category(guild: discord.Guild, cat_id: str) -> None:
    """Delete the ticket category for cat_id if it has no channels left."""
    if _category_def(cat_id).get("keep"):
        return                                   # a category of the server's own (Setups): never deleted
    config_key = _category_def(cat_id)["config_key"]
    cat_ch = guild.get_channel(CONFIG.get(config_key) or 0)
    if not cat_ch:
        return
    remaining = [ch for ch in cat_ch.channels if isinstance(ch, discord.TextChannel)]
    if not remaining:
        try:
            await cat_ch.delete(reason="All tickets closed - removing empty category")
            CONFIG[config_key] = 0
            log.info("Deleted empty ticket category %s", cat_ch.name)
        except discord.HTTPException as exc:
            log.warning("Could not delete empty category %s: %s", cat_ch.name, exc)


# ─── TICKET SYSTEM ────────────────────────────────────────────────────────────

TICKET_CATEGORIES = {
    "purchase":   {"label": "Purchase / Renewal", "cat_name": "Purchase-Renewal", "channel_prefix": "purchase",    "emoji_key": "crown",   "desc": "Purchase or renew a product",          "config_key": "ticket_cat_purchase"},
    # Setup tickets: their own "Setup" category, made at the bottom and removed when empty, like the others (2026-12-15)
    # Setup tickets are "First Time Setup" (renamed 2026-12-15); older "Setup | ..." tickets still match by their setup- name
    "setup":      {"label": "First Time Setup",   "cat_name": "First Time Setup", "channel_prefix": "setup",       "emoji_key": "file",    "desc": "First time setup assistance",      "config_key": "ticket_cat_setup"},
    "hwid_reset": {"label": "FAC Resetting",      "cat_name": "FAC-Resetting",    "channel_prefix": "fac-reset",   "emoji_key": "key",     "desc": "Open a ticket to get authorised to FAC", "config_key": "ticket_cat_hwid_reset"},
    "support":    {"label": "Support",            "cat_name": "Support",          "channel_prefix": "support",     "emoji_key": "ticket",  "desc": "Product support or general enquiries", "config_key": "ticket_cat_support"},
    "management": {"label": "Management",         "cat_name": "Management",       "channel_prefix": "management",  "emoji_key": "shield",  "desc": "Account or management requests",       "config_key": "ticket_cat_management"},
}

# ─── TICKET COUNTER ───────────────────────────────────────────────────────────

def _ensure_tables():
    """Ensure all required tables exist (safe to call multiple times)."""
    with get_db() as conn:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS ticket_counter "
            "(id INTEGER PRIMARY KEY, next_num INTEGER NOT NULL DEFAULT 1)"
        )
        conn.execute(
            "INSERT OR IGNORE INTO ticket_counter (id, next_num) VALUES (1, 1)"
        )
        # Unified tickets table (void_bot owns schema; this is a safety net for first-deploy)
        conn.execute("""CREATE TABLE IF NOT EXISTS app_emojis (
            name        TEXT PRIMARY KEY,
            emoji_id    TEXT NOT NULL,
            emoji_str   TEXT NOT NULL,
            animated    INTEGER NOT NULL DEFAULT 0,
            synced_at   TEXT NOT NULL DEFAULT ''
        )""")
        conn.execute("""CREATE TABLE IF NOT EXISTS tickets (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            ticket_num      TEXT NOT NULL DEFAULT '0000',
            channel_id      TEXT UNIQUE NOT NULL,
            guild_id        TEXT NOT NULL DEFAULT '',
            bot_source      TEXT NOT NULL DEFAULT 'customer',
            discord_id      TEXT NOT NULL,
            type            TEXT,
            category        TEXT NOT NULL DEFAULT '',
            status          TEXT NOT NULL DEFAULT 'open',
            claimed_by      TEXT,
            opened_at       TEXT NOT NULL,
            closed_at       TEXT,
            closed_by       TEXT,
            assigned_to     TEXT,
            payment_status  TEXT NOT NULL DEFAULT 'none',
            invoice_id      TEXT,
            paid_at         TEXT,
            product         TEXT,
            expires_at      TEXT,
            resolution      TEXT,
            transcript      TEXT,
            notes           TEXT
        )""")
        # Migration: add columns that may be missing on existing DBs
        for _col_sql in [
            "ALTER TABLE tickets ADD COLUMN product           TEXT",
            "ALTER TABLE tickets ADD COLUMN expires_at        TEXT",
            "ALTER TABLE tickets ADD COLUMN fac_authorised    INTEGER DEFAULT 0",
            "ALTER TABLE tickets ADD COLUMN fac_authorised_at TEXT",
        ]:
            try:
                conn.execute(_col_sql)
            except Exception:
                pass  # column already exists
        # payments table is owned by staff_bot; create here as safety net for shared DB
        conn.execute("""CREATE TABLE IF NOT EXISTS payments (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            invoice_id   TEXT UNIQUE NOT NULL,
            discord_id   TEXT NOT NULL,
            key          TEXT NOT NULL,
            product      TEXT NOT NULL,
            amount       TEXT,
            method       TEXT,
            expires_at   TEXT,
            paid_at      TEXT NOT NULL,
            confirmed_by TEXT NOT NULL,
            notes        TEXT
        )""")
        # key_deliveries: staff_bot queues keys here, this bot DMs them to members
        conn.execute("""CREATE TABLE IF NOT EXISTS key_deliveries (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            discord_id    TEXT NOT NULL,
            key           TEXT NOT NULL,
            product       TEXT,
            expires_label TEXT,
            invoice_id    TEXT,
            status        TEXT NOT NULL DEFAULT 'pending',
            attempts      INTEGER NOT NULL DEFAULT 0,
            last_error    TEXT,
            created_by    TEXT,
            created_at    TEXT NOT NULL DEFAULT '',
            delivered_at  TEXT
        )""")
        conn.commit()

def _init_ticket_counter():
    """Ensure the ticket_counter table exists."""
    _ensure_tables()

def get_next_ticket_number() -> int:
    """Atomically increment and return the next ticket number."""
    _init_ticket_counter()
    with get_db() as conn:
        row = conn.execute("SELECT next_num FROM ticket_counter WHERE id = 1").fetchone()
        num = row["next_num"] if row else 1
        conn.execute("UPDATE ticket_counter SET next_num = next_num + 1 WHERE id = 1")
        conn.commit()
        return num

# ─── HTML TRANSCRIPT BUILDER ──────────────────────────────────────────────────

def _html_escape(text: str) -> str:
    return (
        text.replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
            .replace('"', "&quot;")
    )

def _fmt_discord_md(text: str) -> str:
    """Very lightweight Discord markdown -> HTML converter."""
    import html as html_mod
    s = html_mod.escape(text)
    # Code blocks (must come before inline code)
    s = re.sub(r'```(?:\w+\n)?(.*?)```', lambda m: f'<pre><code>{m.group(1).strip()}</code></pre>', s, flags=re.DOTALL)
    s = re.sub(r'`([^`]+)`', r'<code>\1</code>', s)
    # Bold / italic / underline / strikethrough
    s = re.sub(r'\*\*\*(.+?)\*\*\*', r'<strong><em>\1</em></strong>', s)
    s = re.sub(r'\*\*(.+?)\*\*', r'<strong>\1</strong>', s)
    s = re.sub(r'\*(.+?)\*', r'<em>\1</em>', s)
    s = re.sub(r'__(.+?)__', r'<u>\1</u>', s)
    s = re.sub(r'~~(.+?)~~', r'<s>\1</s>', s)
    # Spoilers
    s = re.sub(r'\|\|(.+?)\|\|', r'<span class="spoiler">\1</span>', s)
    # Newlines
    s = s.replace('\n', '<br>')
    return s

def _v2_text_parts(components) -> list:
    """Text of a Components V2 message (TextDisplays nested in containers/sections)."""
    out = []
    for comp in components or []:
        content = getattr(comp, "content", None)
        if isinstance(content, str) and content:
            # Custom emoji markup can't render in the HTML file
            out.append(re.sub(r"<a?:\w+:\d+>\s?", "", content))
        out.extend(_v2_text_parts(getattr(comp, "children", None)))
    return out

def _build_html_transcript(
    messages: list,
    channel_name: str,
    opener_name: str,
    closed_by_name: str,
    cat_label: str,
    ticket_num_str: str,
    duration_str: str,
    opened_at: str,
) -> str:
    """Generate a Discord-dark-theme HTML transcript like TicketTool produces."""

    # Group consecutive messages from the same author within 7 minutes
    groups = []
    for msg in messages:
        if (
            groups
            and groups[-1][0].author.id == msg.author.id
            and not msg.author.bot
            and (msg.created_at - groups[-1][-1].created_at).total_seconds() < 420
        ):
            groups[-1].append(msg)
        else:
            groups.append([msg])

    # Render messages
    rows_html = []
    last_date = None
    for group in groups:
        first = group[0]
        date_label = first.created_at.strftime("%B %d, %Y")
        if date_label != last_date:
            rows_html.append(f'<div class="date-divider">{_html_escape(date_label)}</div>')
            last_date = date_label

        is_bot = first.author.bot
        avatar_url = str(first.author.display_avatar.url) if first.author.display_avatar else ""
        display_name = _html_escape(first.author.display_name)
        username_class = "username bot" if is_bot else "username"
        bot_badge = '<span class="bot-badge">APP</span>' if is_bot else ""
        ts_full = first.created_at.strftime("%Y-%m-%d %H:%M:%S UTC")
        ts_short = first.created_at.strftime("%H:%M")

        # Build all messages in the group
        msgs_in_group = []
        for i, msg in enumerate(group):
            msg_ts = msg.created_at.strftime("%H:%M")
            msg_parts = []

            # Content
            if msg.content:
                msg_parts.append(f'<div class="message-text">{_fmt_discord_md(msg.content)}</div>')

            # Embeds
            for emb in msg.embeds:
                emb_html = '<div class="embed">'
                if emb.title:
                    emb_html += f'<div class="embed-title">{_html_escape(emb.title)}</div>'
                if emb.description:
                    emb_html += f'<div class="embed-description">{_fmt_discord_md(emb.description)}</div>'
                if emb.fields:
                    emb_html += '<div class="embed-fields">'
                    for field in emb.fields:
                        emb_html += (
                            f'<div class="embed-field">'
                            f'<div class="embed-field-name">{_html_escape(field.name)}</div>'
                            f'<div class="embed-field-value">{_fmt_discord_md(field.value)}</div>'
                            f'</div>'
                        )
                    emb_html += '</div>'
                emb_html += '</div>'
                msg_parts.append(emb_html)

            # Components V2 messages (bot cards/panels) have no content or embeds
            v2_text = "\n\n".join(_v2_text_parts(msg.components))
            if v2_text:
                msg_parts.append(
                    f'<div class="embed"><div class="embed-description">{_fmt_discord_md(v2_text)}</div></div>'
                )

            # Attachments
            for att in msg.attachments:
                att_name = _html_escape(att.filename)
                att_url = att.url
                if att.content_type and att.content_type.startswith("image/"):
                    msg_parts.append(
                        f'<div class="attachment-img"><a href="{att_url}" target="_blank">'
                        f'<img src="{att_url}" alt="{att_name}" class="img-attachment"></a></div>'
                    )
                else:
                    msg_parts.append(
                        f'<a class="attachment" href="{att_url}" target="_blank">'
                        f'<span>&#128206;</span> {att_name}</a>'
                    )

            if not msg_parts:
                msg_parts.append('<div class="message-text" style="color:#6b7280">[No content]</div>')

            msg_body = "".join(msg_parts)
            if i == 0:
                msgs_in_group.append(
                    f'<div class="message-group first-in-sequence">'
                    f'  <div class="avatar-col"><img class="avatar" src="{avatar_url}" alt="{display_name}" onerror="this.style.display=\'none\'"></div>'
                    f'  <div class="message-content">'
                    f'    <div class="message-header">'
                    f'      <span class="{username_class}">{display_name}</span>'
                    f'      {bot_badge}'
                    f'      <span class="timestamp" title="{ts_full}">{ts_short}</span>'
                    f'    </div>'
                    f'    {msg_body}'
                    f'  </div>'
                    f'</div>'
                )
            else:
                msg_full_ts = msg.created_at.strftime("%H:%M:%S UTC")
                msgs_in_group.append(
                    f'<div class="message-group">'
                    f'  <div class="avatar-col"><span class="ts-side" title="{msg_full_ts}">{msg_ts}</span></div>'
                    f'  <div class="message-content">{msg_body}</div>'
                    f'</div>'
                )

        rows_html.append("".join(msgs_in_group))

    messages_html = "\n".join(rows_html)
    total_count = len(messages)
    generated_at = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Transcript - #{_html_escape(channel_name)}</title>
<style>
*{{margin:0;padding:0;box-sizing:border-box}}
body{{background:#313338;color:#dbdee1;font-family:"gg sans","Noto Sans",Whitney,"Helvetica Neue",Helvetica,Roboto,Arial,sans-serif;font-size:16px;line-height:1.375}}
.header{{background:#1e1f22;border-bottom:1px solid #232428;padding:20px 24px;display:flex;align-items:center;gap:16px}}
.header-icon{{width:52px;height:52px;border-radius:50%;background:#5865f2;display:flex;align-items:center;justify-content:center;font-size:26px;flex-shrink:0}}
.header-info h1{{font-size:20px;font-weight:700;color:#fff}}
.header-info p{{font-size:14px;color:#949ba4;margin-top:3px}}
.stats-bar{{background:#2b2d31;border-bottom:1px solid #232428;padding:14px 24px;display:flex;gap:32px;flex-wrap:wrap}}
.stat{{display:flex;flex-direction:column}}
.stat-label{{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#949ba4}}
.stat-value{{font-size:14px;color:#dbdee1;margin-top:3px}}
.messages{{padding:16px 24px 32px}}
.date-divider{{display:flex;align-items:center;gap:8px;padding:20px 0 8px;color:#949ba4;font-size:12px;font-weight:500}}
.date-divider::before,.date-divider::after{{content:"";flex:1;height:1px;background:#3f4147}}
.message-group{{display:flex;padding:2px 8px;border-radius:4px;min-height:22px}}
.message-group:hover{{background:rgba(4,4,5,.07)}}
.message-group.first-in-sequence{{margin-top:17px;padding-top:4px}}
.avatar-col{{width:40px;flex-shrink:0;margin-right:12px;padding-top:2px}}
.avatar{{width:40px;height:40px;border-radius:50%;object-fit:cover;cursor:pointer}}
.ts-side{{font-size:11px;color:transparent;line-height:22px;display:block;text-align:right;white-space:nowrap;user-select:none}}
.message-group:hover .ts-side{{color:#949ba4}}
.message-content{{flex:1;min-width:0}}
.message-header{{display:flex;align-items:baseline;gap:8px;margin-bottom:2px}}
.username{{font-size:16px;font-weight:500;color:#fff;cursor:pointer}}
.username:hover{{text-decoration:underline}}
.username.bot{{color:#949ba4}}
.bot-badge{{background:#5865f2;color:#fff;font-size:10px;font-weight:700;padding:1px 5px;border-radius:3px;text-transform:uppercase;letter-spacing:.04em;vertical-align:middle}}
.timestamp{{font-size:11px;color:#949ba4;white-space:nowrap}}
.message-text{{font-size:15px;color:#dbdee1;word-break:break-word;white-space:pre-wrap}}
.message-text code{{background:#1e1f22;border-radius:3px;padding:0 4px;font-family:Consolas,"Andale Mono WT",monospace;font-size:85%;color:#e06c75}}
.message-text pre{{background:#1e1f22;border-radius:4px;padding:8px 12px;margin-top:4px;overflow-x:auto;border:1px solid #111214}}
.message-text pre code{{color:#abb2bf;background:none;padding:0;font-size:13px}}
.spoiler{{background:#202225;color:#202225;border-radius:2px;cursor:pointer}}
.spoiler:hover{{background:transparent;color:#dbdee1}}
.embed{{max-width:520px;border-radius:4px;border-left:4px solid #5865f2;background:#2b2d31;padding:8px 12px 10px;margin-top:4px}}
.embed-title{{font-weight:600;font-size:15px;color:#fff;margin-bottom:4px}}
.embed-description{{font-size:14px;color:#dbdee1;white-space:pre-wrap}}
.embed-fields{{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}}
.embed-field{{min-width:120px}}
.embed-field-name{{font-size:12px;font-weight:700;color:#dbdee1;text-transform:uppercase;letter-spacing:.04em;margin-bottom:2px}}
.embed-field-value{{font-size:13px;color:#dbdee1}}
.attachment{{display:inline-flex;align-items:center;gap:8px;background:#2b2d31;border:1px solid #1e1f22;border-radius:4px;padding:8px 12px;margin-top:4px;font-size:14px;color:#00aff4;text-decoration:none;max-width:400px}}
.attachment:hover{{text-decoration:underline}}
.img-attachment img.img-attachment{{max-width:400px;max-height:300px;border-radius:4px;margin-top:4px;display:block}}
.footer{{background:#1e1f22;border-top:1px solid #232428;padding:16px 24px;text-align:center;font-size:13px;color:#949ba4}}
.footer strong{{color:#dbdee1}}
</style>
</head>
<body>
<div class="header">
  <div class="header-icon">&#127903;</div>
  <div class="header-info">
    <h1>#{_html_escape(channel_name)}</h1>
    <p>{_html_escape(cat_label)} Ticket &bull; Ticket #{_html_escape(ticket_num_str)}</p>
  </div>
</div>
<div class="stats-bar">
  <div class="stat"><span class="stat-label">Ticket</span><span class="stat-value">#{_html_escape(ticket_num_str)}</span></div>
  <div class="stat"><span class="stat-label">Category</span><span class="stat-value">{_html_escape(cat_label)}</span></div>
  <div class="stat"><span class="stat-label">Opened by</span><span class="stat-value">{_html_escape(opener_name)}</span></div>
  <div class="stat"><span class="stat-label">Closed by</span><span class="stat-value">{_html_escape(closed_by_name)}</span></div>
  <div class="stat"><span class="stat-label">Duration</span><span class="stat-value">{_html_escape(duration_str)}</span></div>
  <div class="stat"><span class="stat-label">Opened</span><span class="stat-value">{_html_escape(opened_at)}</span></div>
  <div class="stat"><span class="stat-label">Messages</span><span class="stat-value">{total_count}</span></div>
</div>
<div class="messages">
{messages_html}
</div>
<div class="footer">
  Transcript generated <strong>{generated_at}</strong> &bull; {total_count} messages &bull; <strong>#{_html_escape(channel_name)}</strong>
</div>
</body>
</html>"""


class CloseConfirmModal(discord.ui.Modal, title="Close Ticket"):
    reason = discord.ui.TextInput(
        label="Reason for closing",
        placeholder="e.g. Issue resolved, No response, etc.",
        required=False,
        max_length=200,
        style=discord.TextStyle.short,
    )

    async def on_submit(self, interaction: discord.Interaction):
        close_reason = self.reason.value.strip() or "No reason provided"
        await close_ticket(interaction, reason=close_reason)


class AddUserModal(discord.ui.Modal, title="Add User to Ticket"):
    user_id_input = discord.ui.TextInput(
        label="User ID",
        placeholder="Right-click a user > Copy ID and paste it here",
        min_length=15,
        max_length=20,
        style=discord.TextStyle.short,
    )

    async def on_submit(self, interaction: discord.Interaction):
        channel = interaction.channel
        raw = self.user_id_input.value.strip().lstrip("<@!>").rstrip(">")
        try:
            uid = int(raw)
        except ValueError:
            await _reply_v2(
                interaction,
                ui_v2.err_card(f"Invalid user ID: `{raw}`", "Right-click the user, then Copy ID."),
            )
            return

        member = interaction.guild.get_member(uid)
        if not member:
            try:
                member = await interaction.guild.fetch_member(uid)
            except discord.NotFound:
                await _reply_v2(
                    interaction,
                    Card(description=f"No member found with ID `{uid}`.", color=ui_v2.ERROR_COLOR, icon="error"),
                )
                return

        await channel.set_permissions(
            member,
            view_channel=True,
            send_messages=True,
            read_message_history=True,
        )
        await _reply_v2(
            interaction,
            Card(
                description=f"{member.mention} (`{member.name}`) **was added to this ticket** by {interaction.user.mention}.",
                color=ui_v2.OK_COLOR,
                icon="user",
            ),
            ephemeral=False,
        )
        log.info("Added %s (%d) to ticket %s by %s", member, uid, channel.name, interaction.user)


class TicketPanelView(discord.ui.View):
    def __init__(self):
        super().__init__(timeout=None)
        for cat_id, cat in TICKET_CATEGORIES.items():
            btn = discord.ui.Button(
                label=cat["label"],
                emoji=None,  # buttons handled by persistent view, emoji shown in Components v2 panel
                style=discord.ButtonStyle.secondary,
                custom_id=f"ticket_open_{cat_id}",
            )
            btn.callback = self._make_callback(cat_id)
            self.add_item(btn)

        # Re-Setup button: for existing customers needing setup help again
        resetup_btn = discord.ui.Button(
            label="Re-Setup",
            style=discord.ButtonStyle.secondary,
            custom_id="ticket_open_resetup",
        )
        resetup_btn.callback = self._resetup_callback
        self.add_item(resetup_btn)

    def _make_callback(self, cat_id: str):
        async def callback(interaction: discord.Interaction):
            if cat_id == "setup":
                # Show invoice modal first - validates purchase and pulls build info
                await interaction.response.send_modal(SetupInvoiceModal())
            else:
                await open_ticket(interaction, cat_id)
        return callback

    async def _resetup_callback(self, interaction: discord.Interaction):
        """Re-Setup ticket - validates invoice like setup, opens a setup ticket marked Re-Setup."""
        await interaction.response.send_modal(SetupInvoiceModal(resetup=True))


# ─── TICKET CARDS (redone 2026-12-15) ─────────────────────────────────────────
# Every ticket in the customer Discord opens with the same kind of card: a header with the ticket type, number
# and the opener's picture, a short list of details, what happens next, and the buttons. Setup and re-setup
# tickets have Confirm Setup and Ping Setup Team; FAC Resetting tickets have Ping Management, and management
# authorise FAC with or without a re-setup payment (each gives its own role).

BUILD_ROLE_NAMES = {"private": ("Private",), "public": ("Public",), "group": ("Group Bypass", "Group")}
BUILD_LABELS = {"private": "Private", "public": "Public", "group": "Group Bypass"}
RESETUP_LABEL = "Re-Setup"                       # tickets.category of a re-setup ticket (its type stays "setup")
PING_COOLDOWN_S = 10 * 60                        # one team ping per ticket every 10 minutes
_last_team_ping: dict = {}                       # channel id -> unix time of the last Ping button press

TICKET_LOOK = {   # kind -> (title, icon, accent)
    "setup":      ("First Time Setup Ticket",   "file",    BRAND_COLOR),
    "resetup":    ("Re-Setup Ticket",           "refresh", 0xA78BFA),
    "hwid_reset": ("FAC Resetting Ticket",      "chip",    0xFEE75C),
    "purchase":   ("Purchase / Renewal Ticket", "crown",   0xF0B232),
    "support":    ("Support Ticket",            "ticket",  BRAND_COLOR),
    "management": ("Management Ticket",         "shield",  0x5865F2),
}
TICKET_HELP = {   # what the opener should do, for the tickets without their own steps
    "purchase":   "Tell us which build you want (**Public**, **Private** or **Group Bypass**), how long for, "
                  "and how you'd like to pay.",
    "support":    "Describe the problem in one message. Screenshots, error messages and your invoice ID help us "
                  "answer faster.",
    "management": "Tell us what you need from management. Add your invoice ID if it's about a purchase.",
}


def _build_label(product) -> str:
    p = (product or "").strip().lower()
    return BUILD_LABELS.get(p, p.title() or "Unknown")


def _build_role(guild: discord.Guild, product) -> Optional[discord.Role]:
    """The role for a build, found by name (None when the server has no such role)."""
    names = BUILD_ROLE_NAMES.get((product or "").strip().lower(), ((product or "").strip(),))
    for name in names:
        role = discord.utils.find(lambda r: r.name.lower() == name.lower(), guild.roles) if name else None
        if role:
            return role
    return None


def _setup_team_role(guild: discord.Guild) -> Optional[discord.Role]:
    return discord.utils.find(lambda r: r.name.lower() == "setup team", guild.roles)


def _can_confirm_setup(member) -> bool:
    """Setup Team, Support Team (ADMIN_ROLE_ID), Management or an owner."""
    ids = {CONFIG["admin_role_id"], CONFIG["management_role_id"]} - {0}
    roles = getattr(member, "roles", [])
    return (_is_owner(member) or any(r.id in ids for r in roles)
            or any(r.name.lower() == "setup team" for r in roles))


def _needs_resetup(member) -> tuple:
    """(re-setup?, payment needed?) from the opener's Reset Up roles."""
    ids = {r.id for r in getattr(member, "roles", [])}
    paid = bool(CONFIG["resetup_needed_payment_role_id"]) and CONFIG["resetup_needed_payment_role_id"] in ids
    free = bool(CONFIG["resetup_needed_role_id"]) and CONFIG["resetup_needed_role_id"] in ids
    return (paid or free), paid


def _btn(label: str, style: int, custom_id: str, emoji: Optional[str] = None, disabled: bool = False) -> dict:
    b = {"type": 2, "label": label, "style": style, "custom_id": custom_id}
    em = ui_v2.emoji_obj(emoji) if emoji else None
    if em:
        b["emoji"] = em
    if disabled:
        b["disabled"] = True
    return b


def _staff_buttons() -> list:
    return [_btn("Claim", 2, "ticket_claim", "pin"), _btn("Add User", 2, "ticket_add_user", "plus"),
            _btn("Close Ticket", 4, "ticket_close", "lock")]


def _ticket_payload(kind: str, *, member_id: int, member_name: str, avatar_url: str, ticket_num: str,
                    opened_ts: int, details: list, steps: str, buttons: list, ping_line: str = "",
                    accent: Optional[int] = None) -> dict:
    """One ticket card (Components V2): header + picture, details, next steps, buttons."""
    title, icon_key, colour = TICKET_LOOK.get(kind, TICKET_LOOK["support"])
    head = f"## {icon(icon_key)}{title}\n-# Ticket #{ticket_num} · opened <t:{opened_ts}:R>"
    lines = [f"{icon('user')}**Customer** <@{member_id}> · `{member_name}`", *details]
    body = [
        {"type": 9, "components": [{"type": 10, "content": head}],
         "accessory": {"type": 11, "media": {"url": avatar_url}}} if avatar_url else {"type": 10, "content": head},
        {"type": 14},
        {"type": 10, "content": "\n".join(lines)},
        {"type": 14},
        {"type": 10, "content": steps},
        {"type": 14},
        {"type": 1, "components": buttons[:5]},
    ]
    payload = _v2_container(body, accent=colour if accent is None else accent)
    if ping_line:
        payload["components"].insert(0, {"type": 10, "content": ping_line})
    return payload


def _alt_accounts_payload() -> dict:
    """Sent under a first-time setup ticket's card: asks for the name and ID of every alt account (added 2026-12-15)."""
    body = [
        {"type": 10, "content": (
            f"## {icon('user')}Discord Accounts\n"
            "List the **name** and **ID** of your **main** Discord account and every **alt** account you have, one per line:\n"
            "```\nMain Discord\n* Name - ID\n\nDiscord Alt Accounts\n* Name - ID\n* Name - ID\n```\n"
            "-# Copy it, fill it in and send it here. No alts? Write **none** under Discord Alt Accounts.")},
    ]
    return _v2_container(body, accent=TICKET_LOOK["setup"][2])


def _group_kind(product, invoice_id) -> Optional[str]:
    """For a Group invoice: "owner" or "member" (2026-12-16). None for other builds."""
    if (product or "").lower() != "group" or not invoice_id:
        return None
    try:
        with get_db() as conn:
            member = conn.execute("SELECT 1 FROM group_members WHERE UPPER(invoice_id) = ?",
                                  (str(invoice_id).upper(),)).fetchone()
        return "member" if member else "owner"
    except Exception:
        return "owner"


def _group_info(invoice_id) -> Optional[dict]:
    """For a Group invoice: whose group it is and who's in it (2026-12-16). None when it isn't one."""
    inv = str(invoice_id or "").upper()
    try:
        with get_db() as conn:
            row = conn.execute("SELECT owner_discord_id, owner_invoice_id FROM group_members "
                               "WHERE UPPER(invoice_id) = ?", (inv,)).fetchone()
            if row:                                              # an add-on
                owner_id, owner_inv, role = str(row[0]), str(row[1]).upper(), "member"
            else:
                pay = conn.execute("SELECT discord_id, product FROM payments WHERE UPPER(invoice_id) = ?",
                                   (inv,)).fetchone()
                if not pay or str(pay[1] or "").lower() != "group":
                    return None
                owner_id, owner_inv, role = str(pay[0]), inv, "owner"
            addons = conn.execute("SELECT COUNT(*) FROM group_members WHERE UPPER(owner_invoice_id) = ? "
                                  "AND removed_at IS NULL", (owner_inv,)).fetchone()[0]
    except Exception:
        return None
    user = bot.get_user(int(owner_id)) if owner_id.isdigit() else None
    return {"role": role, "owner_id": owner_id, "owner_name": user.name if user else "",
            "owner_invoice": owner_inv, "addons": int(addons)}


def _invoice_label(invoice_id) -> str:
    """ "Group Owner Invoice ID", "Group Member Invoice ID" or "Invoice ID" (2026-12-16)."""
    try:
        with get_db() as conn:
            row = conn.execute("SELECT product FROM payments WHERE UPPER(invoice_id) = ?",
                               (str(invoice_id).upper(),)).fetchone()
    except Exception:
        row = None
    kind = _group_kind(row[0] if row else None, invoice_id)
    return {"owner": "Group Owner Invoice ID", "member": "Group Member Invoice ID"}.get(kind, "Invoice ID")


def _setup_ticket_payload(*, member_id: int, member_name: str, avatar_url: str, product, invoice_id,
                          expires_at, fac_authorised: bool, ticket_num: str, opened_ts: int,
                          ping_line: str = "", role_name: Optional[str] = None, resetup: bool = False,
                          payment_needed: bool = False, confirmed_by: Optional[int] = None,
                          confirmed_ts: Optional[int] = None, group_owner: bool = False) -> dict:
    """Setup / re-setup ticket card. With confirmed_by it shows the confirmed state."""
    build = _build_label(product)
    role_name = role_name or build
    kind = _group_kind(product, invoice_id)
    inv_label = {"owner": "Group Owner Invoice", "member": "Group Member Invoice"}.get(kind, "Invoice")
    details = [f"{icon('package')}**Build** {build}", f"{icon('card')}**{inv_label}** `{invoice_id}`"]
    group = _group_info(invoice_id) if kind else None
    if group and group["role"] == "member":                 # 2026-12-16: show staff whose group this add-on is in
        owner = f"<@{group['owner_id']}>" + (f" ({group['owner_name']})" if group["owner_name"] else "")
        details.append(f"{icon('user')}**Group add-on** of {owner} · `{group['owner_id']}`")
        details.append(f"{icon('users') or icon('user')}**Group** {1 + group['addons']} people "
                       f"(owner + {group['addons']} add-on{'' if group['addons'] == 1 else 's'})")
    elif group:
        details.append(f"{icon('crown') or icon('user')}**Group owner** · {group['addons']} add-on"
                       f"{'' if group['addons'] == 1 else 's'} so far")
    if expires_at:
        try:
            details.append(f"{icon('calendar')}**Expires** <t:{int(datetime.fromisoformat(expires_at).timestamp())}:D>")
        except Exception:
            details.append(f"{icon('calendar')}**Expires** {expires_at}")
    if fac_authorised:
        details.append(f"{icon('shield')}**FAC** Authorised")
    if resetup:
        details.append(f"{icon('refresh')}**Re-setup payment** " + ("Needed" if payment_needed else "Not needed"))
    if confirmed_by:
        steps = (f"### {icon('yes')}Setup complete\n"
                 f"<@{member_id}> has the **{role_name}** role. Confirmed by <@{confirmed_by}>"
                 + (f" <t:{confirmed_ts}:R>." if confirmed_ts else ".")
                 + f"\n### {icon('clock')}Waiting for key creation\n"           # 2026-12-16: key is made on the key website
                 "Staff are making your key now. You'll get a message here when it's ready.")
    else:
        if resetup:
            first = (f"{icon('arrow')}Your re-setup needs a payment. Staff will tell you how to pay before they start.\n"
                     if payment_needed else "")
        else:                                    # first-time setup: ask for every alt account (added 2026-12-15)
            first = (f"{icon('arrow')}You opened a **First Time Setup** ticket.\n"
                     f"{icon('arrow')}**First, list your main Discord and all your alt Discord accounts in this ticket**: "
                     "the name and ID of each one, like the card below. No alts? Say so.\n")
            if group_owner:                      # 2026-12-16: the Group's owner, not one of its members
                first += (f"{icon('user')}**You own a Group.** Tell each of your members to open a **Purchase** ticket "
                          "in the void Discord and say they're joining your group. Staff add them, and each gets "
                          "their own Invoice ID.\n")
        steps = (f"### {icon('clock')}What happens next\n{first}"
                 f"{icon('arrow')}A setup team member will claim your ticket and set you up"
                 + (" again" if resetup else "") + ".\n"
                 f"{icon('arrow')}Once it works, they press **Confirm Setup** and you get the **{role_name}** role.\n"
                 "-# Nobody here yet? Press **Ping Setup Team** once instead of pinging staff.")
    buttons = [_btn("Setup Confirmed" if confirmed_by else "Confirm Setup", 3, "ticket_confirm_setup", "yes",
                    disabled=bool(confirmed_by)),
               _btn("Ping Setup Team", 1, "ticket_ping_setup", "bell", disabled=bool(confirmed_by)),
               *_staff_buttons()]
    return _ticket_payload("resetup" if resetup else "setup", member_id=member_id, member_name=member_name,
                           avatar_url=avatar_url, ticket_num=ticket_num, opened_ts=opened_ts, details=details,
                           steps=steps, buttons=buttons, ping_line=ping_line,
                           accent=0x57F287 if confirmed_by else None)


def _fac_ticket_payload(*, member_id: int, member_name: str, avatar_url: str, ticket_num: str, opened_ts: int,
                        ping_line: str = "") -> dict:
    steps = (f"### {icon('clock')}What happens next\n"
             f"{icon('arrow')}Management will review your request here.\n"
             f"{icon('arrow')}If it's approved, they authorise FAC and tell you if your re-setup is free or needs a payment.\n"
             f"{icon('arrow')}Then open a **Re-Setup** ticket to get set up again.\n"
             "-# Nobody here yet? Press **Ping Management** once instead of pinging staff.")
    return _ticket_payload("hwid_reset", member_id=member_id, member_name=member_name, avatar_url=avatar_url,
                           ticket_num=ticket_num, opened_ts=opened_ts,
                           details=[f"{icon('key')}**Request** FAC authorisation"], steps=steps,
                           buttons=[_btn("Ping Management", 1, "ticket_ping_mgmt", "bell"), *_staff_buttons()],
                           ping_line=ping_line)


def _other_ticket_payload(cat_id: str, *, member_id: int, member_name: str, avatar_url: str, ticket_num: str,
                          opened_ts: int, ping_line: str = "") -> dict:
    cat = TICKET_CATEGORIES[cat_id]
    steps = (f"### {icon('chat')}How we can help\n{TICKET_HELP.get(cat_id, TICKET_HELP['support'])}\n"
             "-# A staff member will reply here. Please don't ping staff.")
    return _ticket_payload(cat_id, member_id=member_id, member_name=member_name, avatar_url=avatar_url,
                           ticket_num=ticket_num, opened_ts=opened_ts,
                           details=[f"{icon(cat.get('emoji_key') or 'ticket')}**Topic** {cat['desc']}"], steps=steps,
                           buttons=_staff_buttons(), ping_line=ping_line)


async def _edit_channel_v2(channel_id: int, message_id: int, payload: dict) -> None:
    """PATCH a Components V2 message (the bot's own) through Discord's REST API."""
    url = f"https://discord.com/api/v10/channels/{channel_id}/messages/{message_id}"
    headers = {"Authorization": f"Bot {CONFIG['token']}", "Content-Type": "application/json"}
    body = {k: v for k, v in payload.items() if k != "allowed_mentions"}
    async with aiohttp.ClientSession() as session:
        async with session.patch(url, json=body, headers=headers) as resp:
            if resp.status not in (200, 201):
                text = await resp.text()
                log.error("_edit_channel_v2 %s/%s failed %d: %s", channel_id, message_id, resp.status, text)
                raise RuntimeError(f"Discord API {resp.status}")


def _setup_ticket_ping(guild: discord.Guild, member_id: int) -> str:
    admin_role = guild.get_role(CONFIG["admin_role_id"])
    return f"<@{member_id}> {admin_role.mention if admin_role else ''}".strip()


async def _find_member(guild: discord.Guild, member_id: Optional[int]):
    """The member, or None. This bot runs without the member list (intents.members is off), so
    guild.get_member() is usually empty: ask Discord when it is (fixed 2026-12-15, roles weren't given)."""
    if not member_id:
        return None
    member = guild.get_member(member_id)
    if member is None:
        try:
            member = await guild.fetch_member(member_id)
        except discord.HTTPException:
            member = None
    return member


def _ticket_opener_id(channel) -> Optional[int]:
    m = re.search(r"\((\d+)\)", getattr(channel, "topic", None) or "")
    return int(m.group(1)) if m else None


async def _ping_team(interaction: discord.Interaction, role: Optional[discord.Role], team: str) -> None:
    """Ping Setup Team / Ping Management: the opener (or staff) pings the team once every 10 minutes."""
    channel, user = interaction.channel, interaction.user
    opener = _ticket_opener_id(channel)
    staff = _can_confirm_setup(user)
    if not staff and user.id != opener:
        await _reply_v2(interaction, Card(description="Only the person who opened this ticket can use this.",
                                          color=ui_v2.ERROR_COLOR, icon="error"))
        return
    if role is None:
        await _reply_v2(interaction, Card(description=f"There's no {team} role set up. Please wait for staff.",
                                          color=ui_v2.WARN_COLOR, icon="warn"))
        return
    now = int(datetime.now(timezone.utc).timestamp())
    last = _last_team_ping.get(channel.id, 0)
    if now - last < PING_COOLDOWN_S:
        await _reply_v2(interaction, Card(
            description=f"The team was already pinged <t:{last}:R>. You can ping again <t:{last + PING_COOLDOWN_S}:R>.",
            color=ui_v2.WARN_COLOR, icon="clock"))
        return
    _last_team_ping[channel.id] = now
    await channel.send(
        view=Card(description=f"{role.mention} {user.mention} is waiting for help in this ticket.",
                  color=ui_v2.INFO_COLOR, icon="bell").view(),
        allowed_mentions=discord.AllowedMentions(everyone=False, users=False, roles=[role]),
    )
    await _reply_v2(interaction, Card(description=f"{team} pinged. They'll be with you as soon as they can.",
                                      color=ui_v2.OK_COLOR, icon="ok"))
    log.info("%s pinged in %s by %s", team, channel.id, user.id)


class TicketControlView(discord.ui.View):
    def __init__(self):
        super().__init__(timeout=None)

    @discord.ui.button(label="Confirm Setup", style=discord.ButtonStyle.success, custom_id="ticket_confirm_setup")
    async def confirm_setup_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        """Setup works: give the buyer their build's role and mark the ticket confirmed (added 2026-12-15)."""
        if not _can_confirm_setup(interaction.user):
            await _reply_v2(interaction, Card(description="Only the setup team can confirm a setup.",
                                              color=ui_v2.ERROR_COLOR, icon="error"))
            return
        guild, channel = interaction.guild, interaction.channel
        with get_db() as _db:
            row = _db.execute("SELECT * FROM tickets WHERE channel_id = ?", (str(channel.id),)).fetchone()
        if not row or row["type"] != "setup":
            await _reply_v2(interaction, Card(description="This button is for setup tickets.",
                                              color=ui_v2.ERROR_COLOR, icon="error"))
            return
        if (row["resolution"] or "") == "setup_confirmed":
            await _reply_v2(interaction, Card(description="This setup was already confirmed.",
                                              color=ui_v2.WARN_COLOR, icon="warn"))
            return
        member_id = int(row["discord_id"])
        member = await _find_member(guild, member_id)
        if member is None:
            await _reply_v2(interaction, Card(description=f"<@{member_id}> isn't in this server any more.",
                                              color=ui_v2.ERROR_COLOR, icon="error"))
            return
        await interaction.response.defer(ephemeral=True, thinking=True)

        resetup = (row["category"] or "") == RESETUP_LABEL
        _, payment_needed = _needs_resetup(member)
        build_role = _build_role(guild, row["product"])
        verified = guild.get_role(CONFIG["verified_role_id"])
        give = [r for r in (build_role, verified) if r and r not in member.roles]
        take = [r for r in (guild.get_role(CONFIG["resetup_needed_role_id"]),
                            guild.get_role(CONFIG["resetup_needed_payment_role_id"])) if r and r in member.roles]
        reason = f"Setup confirmed by {interaction.user} ({interaction.user.id}) in ticket #{row['ticket_num']}"
        try:
            if give:
                await member.add_roles(*give, reason=reason)
            if take:
                await member.remove_roles(*take, reason=reason)
        except discord.Forbidden:
            await interaction.followup.send(view=Card(
                description="I'm not allowed to give that role. My role must be above it in Server Settings > Roles.",
                color=ui_v2.ERROR_COLOR, icon="error").view(), ephemeral=True)
            return
        except discord.HTTPException as ex:
            await interaction.followup.send(view=Card(description=f"Discord refused the role change: {ex}",
                                                      color=ui_v2.ERROR_COLOR, icon="error").view(), ephemeral=True)
            return

        now = datetime.now(timezone.utc)
        with get_db() as _db:
            _db.execute(
                "UPDATE tickets SET resolution = 'setup_confirmed', assigned_to = COALESCE(assigned_to, ?), "
                "notes = TRIM(COALESCE(notes, '') || ' ' || ?) WHERE channel_id = ?",
                (str(interaction.user.id), f"Setup confirmed by {interaction.user.id} at {now.isoformat()}.",
                 str(channel.id)),
            )
            _db.commit()
            fac = _db.execute("SELECT 1 FROM tickets WHERE discord_id = ? AND fac_authorised = 1 LIMIT 1",
                              (str(member_id),)).fetchone()

        try:
            opened_ts = int(datetime.fromisoformat(row["opened_at"]).timestamp())
        except Exception:
            opened_ts = int(now.timestamp())
        try:
            await _edit_channel_v2(channel.id, interaction.message.id, _setup_ticket_payload(
                member_id=member_id, member_name=member.name, avatar_url=member.display_avatar.url,
                product=row["product"], invoice_id=row["invoice_id"], expires_at=row["expires_at"],
                fac_authorised=bool(fac), ticket_num=row["ticket_num"], opened_ts=opened_ts,
                ping_line=_setup_ticket_ping(guild, member_id), role_name=build_role.name if build_role else None,
                resetup=resetup, payment_needed=payment_needed,
                confirmed_by=interaction.user.id, confirmed_ts=int(now.timestamp())))
        except Exception as ex:
            log.warning("Confirm Setup: couldn't update the ticket card in %s: %s", channel.id, ex)

        given = ", ".join(f"**{r.name}**" for r in give) or "nothing new (they already had their roles)"
        lines = [f"{member.mention} was given {given}."]
        if take:
            lines.append(f"Taken off: {', '.join(f'**{r.name}**' for r in take)}.")
        lines.append(f"Confirmed by {interaction.user.mention}.")
        lines.append(f"\n{icon('clock')}**Waiting for key creation.** You'll get a message here when your key is ready.")
        if not build_role:
            lines.append(f"-# This server has no role for the **{_build_label(row['product'])}** build, "
                         "so no build role was given.")
        await channel.send(
            view=Card("Setup complete", "\n".join(lines), color=ui_v2.OK_COLOR, icon="ok").view(),
            allowed_mentions=discord.AllowedMentions(everyone=False, roles=False, users=[member]),
        )
        await interaction.followup.send(view=Card(description=f"Setup confirmed for {member.mention}.",
                                                  color=ui_v2.OK_COLOR, icon="ok").view(), ephemeral=True)
        log.info("Setup confirmed for %s in ticket %s by %s (gave %s, took %s)", member_id, row["ticket_num"],
                 interaction.user.id, [r.name for r in give], [r.name for r in take])

    @discord.ui.button(label="Ping Setup Team", style=discord.ButtonStyle.primary, custom_id="ticket_ping_setup")
    async def ping_setup_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        await _ping_team(interaction, _setup_team_role(interaction.guild), "Setup Team")

    @discord.ui.button(label="Ping Management", style=discord.ButtonStyle.primary, custom_id="ticket_ping_mgmt")
    async def ping_mgmt_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        await _ping_team(interaction, interaction.guild.get_role(CONFIG["management_role_id"]), "Management")

    @discord.ui.button(label="Close Ticket", style=discord.ButtonStyle.danger, custom_id="ticket_close")
    async def close_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        await interaction.response.send_modal(CloseConfirmModal())

    @discord.ui.button(label="Claim", style=discord.ButtonStyle.secondary, custom_id="ticket_claim")
    async def claim_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        if not _can_confirm_setup(interaction.user):
            await _reply_v2(
                interaction,
                Card(description="Only staff can claim tickets.", color=ui_v2.ERROR_COLOR, icon="error"),
            )
            return

        channel = interaction.channel
        # Update topic to include claimed-by
        current_topic = channel.topic or ""
        # Remove any existing Claimed: segment first
        new_topic = re.sub(r'\s*\|\s*Claimed:[^\|]*', '', current_topic).strip()
        new_topic = f"{new_topic} | Claimed:{interaction.user.id}"
        try:
            await channel.edit(topic=new_topic[:1024])
        except Exception:
            pass
        with get_db() as _db:
            _db.execute("UPDATE tickets SET claimed_by = ? WHERE channel_id = ?", (str(interaction.user.id), str(channel.id)))
            _db.commit()

        await _reply_v2(
            interaction,
            Card(
                description=f"{interaction.user.mention} **claimed this ticket** and will help you from here.",
                color=ui_v2.INFO_COLOR,
                icon="handshake",
            ),
            ephemeral=False,
        )
        log.info("Ticket %s claimed by %s (%d)", channel.name, interaction.user, interaction.user.id)

    @discord.ui.button(label="Add User", style=discord.ButtonStyle.primary, custom_id="ticket_add_user")
    async def add_user_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        if not _can_confirm_setup(interaction.user):
            await _reply_v2(
                interaction,
                Card(description="Only staff can add users to tickets.", color=ui_v2.ERROR_COLOR, icon="error"),
            )
            return
        await interaction.response.send_modal(AddUserModal())


def _fac_action_card() -> Card:
    """Card of the management-action message in FAC Resetting tickets (sent with FACAuthoriseView)."""
    return Card(
        "Authorise FAC",
        "Management only. Once you've approved the request, pick whether their re-setup is free:\n"
        f"{icon('arrow')}**No Payment Needed** gives the **Re-Setup (No Payment)** role.\n"
        f"{icon('arrow')}**Payment Needed** gives the **Re-Setup (Payment Needed)** role.",
        color=0xFEE75C,
        icon="shield",
    )


class FACAuthoriseView(discord.ui.ActionRow):
    """Management-only action row, sent under _fac_action_card() inside FAC Resetting tickets.
    Since 2026-12-15 management choose whether the re-setup needs a payment; each choice gives its own role.
    (The old single button had the id fac_authorise; it keeps that id and means "no payment needed".)"""
    def __init__(self):
        super().__init__()

    @discord.ui.button(label="No Payment Needed", style=discord.ButtonStyle.success, custom_id="fac_authorise")
    async def authorise_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        await _authorise_fac(interaction, payment_needed=False)

    @discord.ui.button(label="Payment Needed", style=discord.ButtonStyle.primary, custom_id="fac_authorise_paid")
    async def authorise_paid_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        await _authorise_fac(interaction, payment_needed=True)


async def _authorise_fac(interaction: discord.Interaction, *, payment_needed: bool) -> None:
    mgmt_role = interaction.guild.get_role(CONFIG["management_role_id"])
    if not ((mgmt_role and mgmt_role in interaction.user.roles) or _is_owner(interaction.user)):
        await _reply_v2(
            interaction,
            Card(description="Only management can authorise FAC.", color=ui_v2.ERROR_COLOR, icon="error"),
        )
        return

    channel = interaction.channel
    opener_id = _ticket_opener_id(channel)
    opener = await _find_member(channel.guild, opener_id)
    opener_mention = opener.mention if opener else f"<@{opener_id}>" if opener_id else "the user"

    with get_db() as _db:
        _row = _db.execute("SELECT invoice_id, fac_authorised FROM tickets WHERE channel_id = ?",
                           (str(channel.id),)).fetchone()
    ticket_invoice_id = _row["invoice_id"] if _row else None
    if _row and _row["fac_authorised"]:
        await _reply_v2(interaction, Card(description="FAC was already authorised in this ticket.",
                                          color=ui_v2.WARN_COLOR, icon="warn"))
        return

    # The role for the choice; the other Reset Up role is taken off so they never have both
    want = interaction.guild.get_role(CONFIG["resetup_needed_payment_role_id" if payment_needed else "resetup_needed_role_id"])
    other = interaction.guild.get_role(CONFIG["resetup_needed_role_id" if payment_needed else "resetup_needed_payment_role_id"])
    role_note = ""
    if opener and want:
        try:
            await opener.add_roles(want, reason=f"FAC authorised by {interaction.user} ({'payment needed' if payment_needed else 'no payment needed'})")
            if other and other in opener.roles:
                await opener.remove_roles(other, reason="FAC authorised: the other Reset Up role")
        except Exception as _ex:
            log.warning("Could not give the Reset Up role to %s: %s", opener_id, _ex)
            role_note = f"\n-# Couldn't give the **{want.name}** role: give it by hand."
    elif not opener:
        role_note = "\n-# They're not in the server, so no role was given."

    now_iso = datetime.now(timezone.utc).isoformat()
    with get_db() as _db:
        _db.execute(
            "UPDATE tickets SET fac_authorised = 1, fac_authorised_at = ?, payment_status = ? WHERE channel_id = ?",
            (now_iso, "resetup_payment_needed" if payment_needed else "resetup_free", str(channel.id)),
        )
        _db.commit()

    # Both buttons go grey, the chosen one says what was picked. The row is shared by every FAC message,
    # so the whole card is re-sent with a fresh row.
    done = FACAuthoriseView()
    for b in (done.authorise_btn, done.authorise_paid_btn):
        b.disabled = True
    chosen = done.authorise_paid_btn if payment_needed else done.authorise_btn
    chosen.label = "Authorised · " + ("Payment Needed" if payment_needed else "No Payment Needed")
    (done.authorise_btn if payment_needed else done.authorise_paid_btn).style = discord.ButtonStyle.secondary
    await interaction.message.edit(view=_fac_action_card().view(done), allowed_mentions=ui_v2.NO_PINGS)

    inv_line = f"**Invoice** `{ticket_invoice_id}`\n" if ticket_invoice_id else ""
    await _reply_v2(
        interaction,
        Card(
            "FAC Authorised",
            f"{opener_mention} can now use FAC.\n\n"
            f"**Re-setup** {'Payment needed' if payment_needed else 'Free'}"
            + (f" · {want.mention}" if want else "") + "\n"
            f"{inv_line}"
            f"**Authorised by** {interaction.user.mention}\n\n"
            f"{icon('arrow')}Next, open a **Re-Setup** ticket to get set up again."
            + (" Staff will tell you how to pay first." if payment_needed else "")
            + f"{role_note}\n-# Staff: close this ticket once they've seen this.",
            color=ui_v2.OK_COLOR,
            icon="verify",
        ),
        ephemeral=False,
    )

    await send_log(
        title="FAC Authorised",
        icon_key="verify",
        description=(
            f"{opener_mention}\n"
            f"`{opener.name if opener else opener_id}` - `{opener_id}`"
        ),
        color=0x57F287,
        webhook_key="wh_tickets_opened",
        fields=[
            {"name": "Authorised by", "value": f"{interaction.user.mention} (`{interaction.user.name}`)", "inline": True},
            {"name": "Re-setup",      "value": "Payment needed" if payment_needed else "Free",            "inline": True},
            {"name": "Invoice",       "value": f"`{ticket_invoice_id}`" if ticket_invoice_id else "N/A",  "inline": True},
            {"name": "Channel",       "value": f"[#{channel.name}]({channel.jump_url})",                  "inline": True},
        ],
        footer=f"Opener ID: {opener_id}",
    )
    log.info("FAC authorised for %s (invoice=%s, payment needed=%s) by %s in %s",
             opener_id, ticket_invoice_id, payment_needed, interaction.user, channel.name)


class SetupInvoiceModal(discord.ui.Modal, title="Enter Your Invoice ID"):
    """Shown when a user opens a setup or re-setup ticket - validates invoice and pulls build info."""
    invoice_input = discord.ui.TextInput(
        label="Invoice ID",
        placeholder="e.g. INV-XXXX-XXXX-XXXX-XXXX",
        min_length=5,
        max_length=40,
    )

    def __init__(self, resetup: bool = False):
        super().__init__(title="Re-Setup: Enter Your Invoice ID" if resetup else "Enter Your Invoice ID")
        self.resetup = resetup

    async def on_submit(self, interaction: discord.Interaction):
        await interaction.response.defer(ephemeral=True)
        invoice_id = self.invoice_input.value.strip().upper()
        member     = interaction.user

        # Call void_bot's /verify API - no discord_id check for setup (just validate invoice exists)
        try:
            result = await _void_verify(invoice_id, str(member.id))
        except Exception as ex:
            log.error("Setup invoice API failed user=%s invoice=%s: %s", member.id, invoice_id, ex)
            await interaction.followup.send(
                "Could not reach auth server. Contact staff.", ephemeral=True
            )
            return

        if result.get("error") or not result.get("valid"):
            reason = result.get("reason", "unknown")
            if reason == "wrong_user":
                await interaction.followup.send(
                    "That Invoice ID belongs to a different Discord account. Contact staff if this is wrong.",
                    ephemeral=True,
                )
            else:
                await interaction.followup.send(
                    "Invoice ID not found. Make sure your purchase has been confirmed by staff.",
                    ephemeral=True,
                )
            return

        product    = result.get("product")
        expires_at = None  # /verify endpoint doesn't return expires_at; shown as N/A

        await open_ticket(
            interaction, "setup",
            invoice_id=invoice_id,
            product=product,
            expires_at=expires_at,
            resetup=self.resetup,
        )


async def open_ticket(
    interaction: discord.Interaction,
    cat_id: str,
    *,
    invoice_id: Optional[str] = None,
    product:    Optional[str] = None,
    expires_at: Optional[str] = None,
    resetup:    bool = False,
):
    guild  = interaction.guild
    member = interaction.user
    cat_info = TICKET_CATEGORIES[cat_id]
    # Re-setup (2026-12-15): opened with the Re-Setup button, or the opener has a Reset Up role
    payment_needed = False
    if cat_id == "setup":
        has_reset_role, payment_needed = _needs_resetup(member)
        resetup = resetup or has_reset_role
    else:
        resetup = False
    cat_label = RESETUP_LABEL if resetup else cat_info["label"]

    # Check if the user already has any open ticket (search by user ID in topic)
    user_id_tag = f"({member.id})"
    existing = next(
        (ch for ch in guild.text_channels if ch.topic and user_id_tag in ch.topic),
        None,
    )
    if existing:
        await _reply_v2(
            interaction,
            Card(
                description=(
                    f"You already have an open ticket: [{existing.name}]({existing.jump_url})\n\n"
                    "-# Close your existing ticket before opening a new one."
                ),
                color=ui_v2.WARN_COLOR,
                icon="warn",
            ),
        )
        return

    # Assign ticket number before creating the channel
    ticket_num = get_next_ticket_number()
    ticket_num_str = str(ticket_num).zfill(4)

    # Setup tickets: name includes username + build so staff can see at a glance
    if cat_id == "setup" and product:
        # Clean product to slug: lowercase, spaces -> hyphens, max 16 chars
        prod_slug = re.sub(r"[^a-z0-9-]", "", product.lower().replace(" ", "-"))[:16]
        # Clean username: lowercase, strip special chars, max 12 chars
        uname_slug = re.sub(r"[^a-z0-9]", "", member.name.lower())[:12]
        prefix = "resetup" if resetup else "setup"
        channel_name = f"{prefix}-{uname_slug}-{prod_slug}" if prod_slug else f"{prefix}-{uname_slug}-{ticket_num_str}"
    else:
        # Build a clean channel name: {prefix}-{ticket_num}
        channel_name = f"{cat_info['channel_prefix']}-{ticket_num_str}"

    admin_role = guild.get_role(CONFIG["admin_role_id"])
    mgmt_role  = guild.get_role(CONFIG["management_role_id"])

    # FAC resetting tickets: visible to management only, not regular staff
    is_fac = cat_id == "hwid_reset"

    overwrites = {
        guild.default_role: discord.PermissionOverwrite(view_channel=False),
        member: discord.PermissionOverwrite(
            view_channel=True, send_messages=True, read_message_history=True,
        ),
    }
    if is_fac:
        # Only management (and owner via Discord perms) can see FAC tickets
        if mgmt_role:
            overwrites[mgmt_role] = discord.PermissionOverwrite(
                view_channel=True, send_messages=True,
                read_message_history=True, manage_channels=True,
            )
    else:
        if admin_role:
            overwrites[admin_role] = discord.PermissionOverwrite(
                view_channel=True, send_messages=True,
                read_message_history=True, manage_channels=True,
            )
        # Setup and re-setup tickets: the Setup Team sees them too (Ping Setup Team pings them, 2026-12-15)
        setup_team = _setup_team_role(guild) if cat_id == "setup" else None
        if setup_team:
            overwrites[setup_team] = discord.PermissionOverwrite(
                view_channel=True, send_messages=True, read_message_history=True, attach_files=True,
            )

    # Get or create the per-type Discord category on demand (re-setups: their own, at the bottom)
    ticket_category = await _get_or_create_ticket_category(guild, "resetup" if resetup else cat_id)
    if resetup and ticket_category is not None:
        await _move_category_to_bottom(guild, ticket_category)
    log.info(
        "open_ticket: resolved category for %s = %s",
        cat_id,
        f"{ticket_category.name}({ticket_category.id})" if ticket_category else "None - channel will land at top level",
    )

    # Topic stores all parseable metadata: category | user (id) | #num
    topic = f"{cat_label} | {member.name} ({member.id}) | #{ticket_num_str}"
    channel = await guild.create_text_channel(
        name=channel_name,
        category=ticket_category,
        overwrites=overwrites,
        topic=topic,
    )

    # Persist the ticket to DB so FAC authorisation can be linked later
    _opened_at_iso = datetime.now(timezone.utc).isoformat()
    with get_db() as _db:
        _db.execute(
            """INSERT OR IGNORE INTO tickets
               (ticket_num, channel_id, guild_id, discord_id, type, category, status, opened_at, invoice_id, product, expires_at)
               VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)""",
            (
                ticket_num_str,
                str(channel.id),
                str(guild.id),
                str(member.id),
                cat_id,
                cat_label,
                _opened_at_iso,
                invoice_id,
                product,
                expires_at,
            ),
        )
        _db.commit()

    # Check if this user has been FAC-authorised (shown in setup/re-setup tickets)
    fac_authorised = False
    if cat_id == "setup":
        with get_db() as _db:
            _fa = _db.execute(
                "SELECT 1 FROM tickets WHERE discord_id = ? AND fac_authorised = 1 LIMIT 1",
                (str(member.id),),
            ).fetchone()
            fac_authorised = bool(_fa)

    # --- Ticket card (Components V2, redone 2026-12-15) ---
    now_ts = int(discord.utils.utcnow().timestamp())
    # FAC tickets ping management; all others ping admin (Support Team)
    if is_fac:
        mention_str = mgmt_role.mention if mgmt_role else ""
    else:
        mention_str = admin_role.mention if admin_role else ""
    ping_line = f"{member.mention} {mention_str}".strip()
    who = dict(member_id=member.id, member_name=member.name, avatar_url=member.display_avatar.url,
               ticket_num=ticket_num_str, opened_ts=now_ts, ping_line=ping_line)
    if cat_id == "setup" and invoice_id:
        build_role = _build_role(guild, product)
        group_owner = False
        if (product or "").lower() == "group" and not resetup:
            try:
                with get_db() as conn:
                    group_owner = conn.execute("SELECT 1 FROM group_members WHERE UPPER(invoice_id) = ?",
                                               (invoice_id.upper(),)).fetchone() is None
            except Exception:
                group_owner = True            # no group_members table yet: nobody has been added as a member
        _ticket_payload = _setup_ticket_payload(
            **who, product=product, invoice_id=invoice_id, expires_at=expires_at, fac_authorised=fac_authorised,
            role_name=build_role.name if build_role else None, resetup=resetup, payment_needed=payment_needed,
            group_owner=group_owner)
    elif is_fac:
        _ticket_payload = _fac_ticket_payload(**who)
    else:
        _ticket_payload = _other_ticket_payload(cat_id, **who)
    _ticket_payload["allowed_mentions"] = {"parse": ["roles"], "users": [str(member.id)]}   # not the group owner it names
    await _post_channel_v2(channel, _ticket_payload)

    # First-time setup tickets get a second card asking for their alt accounts (added 2026-12-15)
    if cat_id == "setup" and invoice_id and not resetup:
        try:
            await _post_channel_v2(channel, _alt_accounts_payload())
        except Exception as ex:
            log.warning("Setup ticket %s: couldn't post the alt accounts card: %s", ticket_num_str, ex)

    # FAC tickets get a second management-action message with the Authorise buttons.
    # Sent via discord.py (not raw JSON) so the authorise click can re-send the same layout.
    if is_fac:
        await channel.send(
            view=_fac_action_card().view(FACAuthoriseView()),
            allowed_mentions=ui_v2.NO_PINGS,
        )

    await _reply_v2(
        interaction,
        Card(
            f"Ticket #{ticket_num_str} opened",
            f"Head to your private channel: [{channel.name}]({channel.jump_url})",
            color=ui_v2.OK_COLOR,
            icon="ticket",
        ),
    )

    account_age = (datetime.now(timezone.utc) - member.created_at).days
    await send_log(
        title="Ticket Opened",
        icon_key="ticket",
        description=(
            f"{member.mention}\n"
            f"`{member.name}` - `{member.id}`"
        ),
        color=0x57F287,
        webhook_key="wh_tickets_opened",
        thumbnail_url=str(member.display_avatar.url),
        fields=[
            {"name": "Ticket",        "value": f"#{ticket_num_str}",                                "inline": True},
            {"name": "Category",      "value": cat_label,                                           "inline": True},
            {"name": "Channel",       "value": f"[#{channel.name}]({channel.jump_url})",            "inline": True},
            {"name": "Account Age",   "value": f"{account_age:,} days",                             "inline": True},
            {"name": "Joined Server", "value": f"<t:{int(member.joined_at.timestamp())}:R>" if member.joined_at else "Unknown", "inline": True},
        ],
        footer=f"User ID: {member.id}",
    )


async def _dm_ticket_closed(
    channel: discord.TextChannel,
    closed_by: discord.Member,
    html_transcript: str,
    ticket_num_str: str,
    cat_label: str,
    duration_str: str,
    close_reason: str,
) -> None:
    """DM the ticket opener when their ticket is closed, with an HTML transcript."""
    if not channel.topic:
        return
    match = re.search(r'\((\d+)\)', channel.topic)
    if not match:
        return

    try:
        opener_id = int(match.group(1))
        opener = await _find_member(channel.guild, opener_id)
        if not opener:
            return

        summary = Card(
            f"Ticket Closed - #{ticket_num_str}",
            f"**Category** {cat_label}\n"
            f"**Channel** #{channel.name}\n"
            f"**Closed by** {closed_by.name}\n"
            f"**Duration** {duration_str}\n"
            f"**Reason** {close_reason}\n\n"
            "Your full conversation transcript is attached as an HTML file. "
            "Open it in your browser to view it.",
            color=ui_v2.INFO_COLOR,
            icon="ticket",
        )

        file = discord.File(
            io.BytesIO(html_transcript.encode("utf-8")),
            filename=f"transcript-{channel.name}.html",
        )
        summary.add_file(file.filename)
        await opener.send(
            view=_branded(summary).view(),
            file=file,
            allowed_mentions=ui_v2.NO_PINGS,
        )
        log.info("DMed HTML transcript to %s (%d) for %s", opener, opener_id, channel.name)

    except discord.Forbidden:
        log.info("Cannot DM ticket opener %s - DMs are disabled", match.group(1))
    except Exception as exc:
        log.warning("Failed to DM ticket opener: %s", exc)


_closing_channels: dict = {}   # channel id -> when Close started: a second Close within a minute does nothing (2026-12-15)


async def close_ticket(interaction: discord.Interaction, reason: str = "No reason provided"):
    channel = interaction.channel
    admin_role = interaction.guild.get_role(CONFIG["admin_role_id"])
    is_admin = (admin_role and admin_role in interaction.user.roles) or _is_owner(interaction.user)

    # Check the channel looks like a ticket channel (has a topic with user ID)
    is_ticket_channel = channel.topic and re.search(r'\((\d+)\)', channel.topic)
    if not is_admin and not is_ticket_channel:
        await _reply_v2(
            interaction,
            Card(description="You cannot close this ticket.", color=ui_v2.ERROR_COLOR, icon="error"),
        )
        return

    # Close pressed twice (or by two people): only the first one runs, so one transcript and one DM
    started = _closing_channels.get(channel.id, 0)
    if time.time() - started < 60:
        await _reply_v2(interaction, Card(description="This ticket is already closing.",
                                          color=ui_v2.WARN_COLOR, icon="clock"))
        return
    _closing_channels[channel.id] = time.time()

    # Acknowledge immediately with a closing card inside the channel
    close_card = Card(
        "Closing Ticket",
        f"**Closed by** {interaction.user.mention}\n"
        f"**Reason** {reason}\n\n"
        "-# Saving the transcript, then this channel is deleted. The opener gets a copy by DM.",
        color=ui_v2.ERROR_COLOR,
        icon="lock",
    )
    await _reply_v2(interaction, close_card, ephemeral=False)

    # --- Parse topic metadata ---
    # Topic format: "{cat_label} | {username} ({user_id}) | #{ticket_num} | Claimed:{staff_id}"
    cat_label      = "Unknown"
    opener_mention = "Unknown"
    opener_name    = "Unknown"
    opener_avatar  = None
    ticket_num_str = "????"

    if channel.topic and " | " in channel.topic:
        parts = channel.topic.split(" | ")
        cat_label = parts[0].strip()

    uid_match = re.search(r'\((\d+)\)', channel.topic or "")
    if uid_match:
        opener_id  = int(uid_match.group(1))
        opener_obj = await _find_member(channel.guild, opener_id)
        if opener_obj:
            opener_mention = f"{opener_obj.mention} `{opener_obj.name}` (`{opener_id}`)"
            opener_name    = opener_obj.name
            opener_avatar  = str(opener_obj.display_avatar.url)
        else:
            opener_mention = f"<@{opener_id}> (`{opener_id}`)"
            opener_name    = str(opener_id)

    num_match = re.search(r'#(\d{4,})', channel.topic or "")
    if num_match:
        ticket_num_str = num_match.group(1)

    # --- Collect ALL messages for the HTML transcript ---
    all_messages   = []
    user_msgs_txt  = []
    first_msg_ts   = None
    async for msg in channel.history(limit=1000, oldest_first=True):
        all_messages.append(msg)
        if first_msg_ts is None:
            first_msg_ts = msg.created_at
        if not msg.author.bot and msg.content:
            ts = msg.created_at.strftime("%Y-%m-%d %H:%M")
            user_msgs_txt.append(f"[{ts}] {msg.author.display_name}: {msg.content}")

    total_count = len(all_messages)
    user_count  = len(user_msgs_txt)

    # --- Duration ---
    duration_str = "Unknown"
    opened_at_str = "Unknown"
    if first_msg_ts:
        delta = datetime.now(timezone.utc) - first_msg_ts
        h, rem = divmod(int(delta.total_seconds()), 3600)
        m = rem // 60
        duration_str  = f"{h}h {m}m" if h else f"{m}m"
        opened_at_str = first_msg_ts.strftime("%Y-%m-%d %H:%M UTC")

    # --- Build HTML transcript ---
    html_transcript = _build_html_transcript(
        messages     = all_messages,
        channel_name = channel.name,
        opener_name  = opener_name,
        closed_by_name = interaction.user.name,
        cat_label    = cat_label,
        ticket_num_str = ticket_num_str,
        duration_str = duration_str,
        opened_at    = opened_at_str,
    )

    # --- Ticket Closed log ---
    await send_log(
        title="Ticket Closed",
        icon_key="lock",
        description=(
            f"**Opened by** {opener_mention}\n"
            f"**Closed by** {interaction.user.mention} `{interaction.user.name}`\n"
            f"**Reason** {reason}"
        ),
        color=0xED4245,
        webhook_key="wh_tickets_closed",
        thumbnail_url=opener_avatar,
        fields=[
            {"name": "Ticket",    "value": f"#{ticket_num_str}",                                 "inline": True},
            {"name": "Category",  "value": cat_label,                                            "inline": True},
            {"name": "Channel",   "value": f"#{channel.name}",                                   "inline": True},
            {"name": "Duration",  "value": duration_str,                                         "inline": True},
            {"name": "Messages",  "value": f"{user_count} user / {total_count} total",           "inline": True},
        ],
        footer=f"User ID: {uid_match.group(1) if uid_match else 'Unknown'}",
    )

    # --- Transcript log - preview in the log + full HTML attached to same message ---
    preview_lines = user_msgs_txt[-15:] if user_msgs_txt else ["No user messages in this ticket."]
    preview       = "\n".join(preview_lines)
    html_bytes    = html_transcript.encode("utf-8")
    await send_log(
        title=f"Transcript - {channel.name}",
        icon_key="file",
        description=f"```\n{preview[:1800]}\n```",
        color=BRAND_COLOR,
        webhook_key="wh_ticket_transcripts",
        fields=[
            {"name": "Ticket",         "value": f"#{ticket_num_str}",  "inline": True},
            {"name": "Category",       "value": cat_label,              "inline": True},
            {"name": "Duration",       "value": duration_str,           "inline": True},
            {"name": "Total Messages", "value": str(total_count),       "inline": True},
            {"name": "User Messages",  "value": str(user_count),        "inline": True},
        ],
        footer=f"Full transcript attached above",
        attachment_bytes=html_bytes,
        attachment_filename=f"transcript-{channel.name}.html",
    )

    # --- DM opener with HTML transcript file ---
    await _dm_ticket_closed(
        channel        = channel,
        closed_by      = interaction.user,
        html_transcript = html_transcript,
        ticket_num_str = ticket_num_str,
        cat_label      = cat_label,
        duration_str   = duration_str,
        close_reason   = reason,
    )

    # --- Ask the opener to rate the ticket: the staff who helped, and the product if they bought it (2026-12-20) ---
    if uid_match:
        try:
            with get_db() as _db:
                _row = _db.execute("SELECT id, product FROM tickets WHERE channel_id = ?", (str(channel.id),)).fetchone()
            _opener = await _find_member(channel.guild, int(uid_match.group(1)))
            if _row and _opener:
                _extra = [interaction.user] if isinstance(interaction.user, discord.Member) else []
                await ticket_reviews.send_prompt(
                    _opener, ticket_id=_row["id"], ticket_num=ticket_num_str, category=cat_label,
                    staff=ticket_reviews.staff_from_messages(all_messages, _opener.id, _can_confirm_setup, _extra),
                    product=_row["product"])
        except Exception as ex:
            log.warning("Review card for %s failed: %s", channel.name, ex)

    # Stash cat_id before the channel is deleted
    closing_cat_id = _cat_id_for_channel(channel)

    # Record the close, so the key website's Orders page knows the ticket is gone (2026-12-16)
    try:
        with get_db() as conn:
            conn.execute("UPDATE tickets SET status = 'closed', closed_at = ?, closed_by = ? "
                         "WHERE channel_id = ? AND status != 'closed'",
                         (datetime.now(timezone.utc).isoformat(), str(interaction.user.id), str(channel.id)))
    except Exception as ex:
        log.warning("Could not mark ticket closed channel=%s: %s", channel.id, ex)

    await asyncio.sleep(3)
    try:
        await channel.delete(reason=f"Ticket #{ticket_num_str} closed by {interaction.user}: {reason}")
    except discord.NotFound:
        pass                                  # already deleted
    finally:
        _closing_channels.pop(channel.id, None)

    # Delete the category if it is now empty
    if closing_cat_id:
        await _cleanup_empty_category(interaction.guild, closing_cat_id)

# ─── VERIFICATION VIEW ────────────────────────────────────────────────────────

async def _verify_invoice(interaction: discord.Interaction, invoice_id: str) -> Card:
    """Check an Invoice ID with the main bot and give the verified role. Returns the card to show them."""
    invoice_id = (invoice_id or "").strip().upper()
    member     = interaction.user
    guild      = interaction.guild

    # Call void_bot's /verify API (avoids shared-volume requirement)
    try:
        result = await _void_verify(invoice_id, str(member.id))
    except Exception as ex:
        log.error("Verify API call failed user=%s invoice=%s: %s", member.id, invoice_id, ex)
        return ui_v2.err_card("Verification Failed", "Could not reach the auth server. Contact staff.")

    if result.get("error"):
        log.error("Verify API error user=%s invoice=%s: %s", member.id, invoice_id, result["error"])
        return ui_v2.err_card("Verification Failed", "The auth server had an error. Contact staff.")

    if not result.get("valid"):
        if result.get("reason", "unknown") == "wrong_user":
            return ui_v2.err_card("Wrong Account", "That Invoice ID does not match your Discord account. "
                                                   "Contact staff if you think this is wrong.")
        return ui_v2.err_card("Invoice ID Not Found", "Double-check the ID from your DM and try again.")

    log.info("Verify API hit user=%s invoice=%s", member.id, invoice_id)

    # Assign verified role
    verified_role = guild.get_role(CONFIG["verified_role_id"]) if guild else None
    role_assigned = False
    if verified_role:
        if verified_role not in member.roles:
            try:
                await member.add_roles(verified_role, reason=f"Invoice {invoice_id}")
                role_assigned = True
            except Exception as ex:
                log.warning("Could not assign verified role user=%s: %s", member.id, ex)
        else:
            role_assigned = True  # already had it

    log.info("Verified user=%s invoice=%s role_assigned=%s", member.id, invoice_id, role_assigned)
    # Record it, so the key website's Orders page shows who has verified (2026-12-16)
    try:
        with get_db() as conn:
            conn.execute("INSERT INTO audit_log (timestamp, bot_source, action, actor_id, target_id, detail) "
                         "VALUES (?,?,?,?,?,?)",
                         (datetime.now(timezone.utc).isoformat(), "customer", "VERIFIED", str(member.id), invoice_id,
                          "role given" if role_assigned else "role not given"))
    except Exception as ex:
        log.warning("Could not record verify user=%s: %s", member.id, ex)
    try:
        await send_log(
            title="User Verified",
            icon_key="verify",
            description=f"{member.mention} (`{member.name}` - `{member.id}`)",
            color=0x57F287,
            webhook_key="wh_verifications",
            fields=[{"name": _invoice_label(invoice_id), "value": f"`{invoice_id}`", "inline": True}],
            footer=f"User ID: {member.id}",
        )
    except Exception as ex:
        log.warning("Verify log failed: %s", ex)

    if role_assigned:
        label = _invoice_label(invoice_id)
        extra = f"\nThat's your **{label}**." if label != "Invoice ID" else ""
        return ui_v2.ok_card("Verified", "You now have access to the server." + extra)
    return ui_v2.warn_card("Verified", "Role could not be assigned - contact staff.")


class VerifyModal(discord.ui.Modal, title="Purchase Verification"):
    """The old Invoice-ID-only form (kept for anything still opening it). Verify buttons and /verify now go
    through the picture captcha first: _start_verify_captcha."""
    invoice_input = discord.ui.TextInput(
        label="Invoice ID",
        placeholder="e.g. INV-XXXX-XXXX-XXXX-XXXX",
        min_length=5,
        max_length=32,
    )

    async def on_submit(self, interaction: discord.Interaction):
        await interaction.response.defer(ephemeral=True)
        await _reply_v2(interaction, await _verify_invoice(interaction, self.invoice_input.value))


async def _start_verify_captcha(interaction: discord.Interaction) -> None:
    """Verify button and /verify: a picture captcha, then the Invoice ID in the same form (added 2026-12-11)."""
    async def after_captcha(i: discord.Interaction, values: dict) -> Card:
        return _branded(await _verify_invoice(i, values.get("invoice", "")))

    await captcha_gate.start(
        interaction, after_captcha, scope="customer-verify", title="Purchase Verification", color=BRAND_COLOR,
        note="Type it in the form, together with your **Invoice ID** (from your DMs).",
        fields=[captcha_gate.Field("invoice", "Invoice ID", placeholder="e.g. INV-XXXX-XXXX-XXXX-XXXX",
                                   min_length=5, max_length=32)],
    )


class VerifyView(discord.ui.View):
    def __init__(self):
        super().__init__(timeout=None)

    @discord.ui.button(label="Verify", style=discord.ButtonStyle.success, custom_id="verify_button")
    async def verify_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        await _start_verify_captcha(interaction)

# ─── HWID RESET VIEW ──────────────────────────────────────────────────────────

class HWIDView(discord.ui.View):
    def __init__(self):
        super().__init__(timeout=None)

    @discord.ui.button(label="Reset HWID", style=discord.ButtonStyle.secondary, custom_id="hwid_reset_button")
    async def hwid_btn(self, interaction: discord.Interaction, button: discord.ui.Button):
        success, message = reset_hwid(str(interaction.user.id))
        if success:
            await _reply_v2(
                interaction,
                Card("HWID Reset Successful", message, color=ui_v2.OK_COLOR, icon="chip"),
            )
            u = interaction.user
            await send_log(
                title="HWID Reset",
                icon_key="chip",
                description=f"{u.mention}\n`{u.name}` - `{u.id}`",
                color=0xFEE75C,
                webhook_key="wh_hwid_resets",
                thumbnail_url=str(u.display_avatar.url),
                fields=[
                    {"name": "User",   "value": f"`{u.name}`",  "inline": True},
                    {"name": "ID",     "value": f"`{u.id}`",    "inline": True},
                    {"name": "Result", "value": "Success",      "inline": True},
                ],
                footer=f"User ID: {u.id}",
            )
        else:
            await _reply_v2(interaction, ui_v2.err_card("HWID Reset Failed", message))

# ─── SETUP PINGS VIEW ─────────────────────────────────────────────────────────

class SetupPingsView(discord.ui.View):
    def __init__(self):
        super().__init__(timeout=None)

    @discord.ui.button(
        label="Setup Pings",
        style=discord.ButtonStyle.secondary,
        custom_id="setup_pings_toggle",
    )
    async def toggle_setup_pings(self, interaction: discord.Interaction, button: discord.ui.Button):
        role_id = CONFIG["setup_pings_role_id"]
        if not role_id:
            await _reply_v2(
                interaction,
                Card(description="Setup pings role is not configured.", color=ui_v2.ERROR_COLOR, icon="error"),
            )
            return
        role = interaction.guild.get_role(role_id)
        if not role:
            await _reply_v2(
                interaction,
                Card(description="Setup pings role not found.", color=ui_v2.ERROR_COLOR, icon="error"),
            )
            return
        member = interaction.user
        if role in member.roles:
            await member.remove_roles(role, reason="Setup pings toggle")
            await _reply_v2(
                interaction,
                Card(
                    description=f"Removed **{role.name}** - you will no longer receive setup pings.",
                    color=ui_v2.WARN_COLOR,
                    icon="error",
                ),
            )
        else:
            await member.add_roles(role, reason="Setup pings toggle")
            await _reply_v2(
                interaction,
                Card(
                    description=f"Added **{role.name}** - you will be pinged when setup team is available.",
                    color=ui_v2.OK_COLOR,
                    icon="verify",
                ),
            )

# ─── BOT ──────────────────────────────────────────────────────────────────────

intents = discord.Intents.default()
intents.members = False
intents.message_content = False

bot = commands.Bot(command_prefix="!", intents=intents)


# ─── KEY DELIVERY QUEUE ───────────────────────────────────────────────────────
# Staff /keygen writes rows to key_deliveries. The staff bot usually does not
# share a server with customers, so it cannot DM them. This bot lives in the
# customer guild, so it polls the queue and delivers the key by DM.

KEY_DELIVERY_MAX_ATTEMPTS = 5


def _key_dm_card(key: str, product: str, expires_label: str) -> Card:
    prod_icon = icon("globe") if (product or "").lower() == "public" else icon("lock")
    card = Card(
        "Your License Key",
        "Your key is ready. Open the loader and enter it to activate your license.",
        color=BRAND_COLOR,
        icon="key",
    )
    card.add_field(name="Key", value=f"```{key}```", inline=False)
    card.add_field(name="Product", value=f"{prod_icon}{product or 'private'}", inline=True)
    card.add_field(name="Valid For", value=expires_label or "Lifetime", inline=True)
    card.set_footer(text="Keep this key private - do not share it with anyone.")
    return card


async def _dm_key(discord_id: str, key: str, product: str, expires_label: str) -> dict:
    """DM a license key to a user from this bot. Returns {ok, error}. Never raises."""
    try:
        user = bot.get_user(int(discord_id)) or await bot.fetch_user(int(discord_id))
        await user.send(view=_key_dm_card(key, product, expires_label).view(), allowed_mentions=ui_v2.NO_PINGS)
        log.info("[deliver_key] DM sent user=%s key=%s", discord_id, key[:12])
        try:
            await send_log(
                title="Key Delivered",
                icon_key="key",
                description=f"<@{discord_id}> (`{discord_id}`) received their license key via DM.",
                color=0x57F287,
                webhook_key="wh_key_generated",
                fields=[
                    {"name": "Product", "value": f"`{product or 'private'}`", "inline": True},
                    {"name": "Valid For", "value": f"`{expires_label or 'Lifetime'}`", "inline": True},
                ],
                footer=f"User ID: {discord_id}",
            )
        except Exception:
            pass
        return {"ok": True}
    except discord.Forbidden:
        log.warning("[deliver_key] Forbidden user=%s (DMs closed or not in server)", discord_id)
        return {"ok": False, "error": "User has DMs closed or is not in the customer server"}
    except discord.NotFound:
        log.warning("[deliver_key] user not found id=%s", discord_id)
        return {"ok": False, "error": "User not found by ID"}
    except Exception as ex:
        log.warning("[deliver_key] failed user=%s: %s", discord_id, ex)
        return {"ok": False, "error": str(ex)}


def _fetch_pending_deliveries() -> list:
    """Read pending delivery rows. Returns [] on any error (never raises)."""
    conn = None
    try:
        conn = get_db()
        rows = conn.execute(
            "SELECT * FROM key_deliveries WHERE status='pending' AND attempts < ? "
            "ORDER BY id ASC LIMIT 10",
            (KEY_DELIVERY_MAX_ATTEMPTS,),
        ).fetchall()
        return list(rows)
    except Exception as ex:
        log.warning("[delivery] queue read failed: %s", ex)
        return []
    finally:
        if conn is not None:
            conn.close()


def _mark_delivery(row_id: int, delivered: bool, attempt_no: int, err: Optional[str]):
    """Update a delivery row's status. Never raises."""
    conn = None
    try:
        conn = get_db()
        if delivered:
            conn.execute(
                "UPDATE key_deliveries SET status='delivered', delivered_at=?, "
                "attempts=?, last_error=NULL WHERE id=?",
                (datetime.now(timezone.utc).isoformat(), attempt_no, row_id),
            )
        else:
            new_status = "failed" if attempt_no >= KEY_DELIVERY_MAX_ATTEMPTS else "pending"
            conn.execute(
                "UPDATE key_deliveries SET status=?, attempts=?, last_error=? WHERE id=?",
                (new_status, attempt_no, err, row_id),
            )
        conn.commit()
    except Exception as ex:
        log.warning("[delivery] status update failed id=%s: %s", row_id, ex)
    finally:
        if conn is not None:
            conn.close()


@tasks.loop(seconds=10)
async def deliver_pending_keys():
    """Poll the shared key_deliveries queue and DM each pending key from this bot.

    Wrapped so no single failure can kill the loop - a dead loop would stop all
    future deliveries silently.
    """
    try:
        rows = _fetch_pending_deliveries()
        if not rows:
            return
        log.info("[delivery] %d pending key delivery(ies) to process", len(rows))

        for row in rows:
            did = str(row["discord_id"])
            key = row["key"]
            product = row["product"]
            expires_label = row["expires_label"]
            attempt_no = row["attempts"] + 1
            delivered = False
            err = None
            try:
                user = bot.get_user(int(did)) or await bot.fetch_user(int(did))
                await user.send(view=_key_dm_card(key, product, expires_label).view(), allowed_mentions=ui_v2.NO_PINGS)
                delivered = True
            except discord.Forbidden:
                err = "User has DMs closed or does not share this server"
            except discord.NotFound:
                err = "User not found by ID"
            except Exception as ex:
                err = str(ex)

            _mark_delivery(row["id"], delivered, attempt_no, err)

            if delivered:
                log.info("[delivery] key delivered user=%s key=%s", did, key[:12])
                try:
                    await send_log(
                        title="Key Delivered",
                        icon_key="key",
                        description=f"<@{did}> (`{did}`) received their license key via DM.",
                        color=0x57F287,
                        webhook_key="wh_key_generated",
                        fields=[
                            {"name": "Product", "value": f"`{product or 'private'}`", "inline": True},
                            {"name": "Valid For", "value": f"`{expires_label or 'Lifetime'}`", "inline": True},
                        ],
                        footer=f"User ID: {did}",
                    )
                except Exception:
                    pass
            else:
                log.warning("[delivery] DM failed user=%s attempt=%d/%d err=%s",
                            did, attempt_no, KEY_DELIVERY_MAX_ATTEMPTS, err)
                if attempt_no >= KEY_DELIVERY_MAX_ATTEMPTS:
                    try:
                        await send_log(
                            title="Key Delivery Failed",
                            icon_key="error",
                            description=(
                                f"Could not DM a license key to <@{did}> (`{did}`) after "
                                f"{KEY_DELIVERY_MAX_ATTEMPTS} attempts."
                            ),
                            color=0xED4245,
                            webhook_key="wh_key_generated",
                            fields=[
                                {"name": "Reason", "value": err or "Unknown", "inline": False},
                                {"name": "Key", "value": f"`{key}`", "inline": False},
                            ],
                            footer=f"User ID: {did}",
                        )
                    except Exception:
                        pass
    except Exception as ex:
        # Last-resort guard: keep the loop alive no matter what.
        log.exception("[delivery] poller tick crashed (loop stays alive): %s", ex)


@deliver_pending_keys.before_loop
async def _before_delivery_loop():
    await bot.wait_until_ready()


@deliver_pending_keys.error
async def _delivery_loop_error(exc: Exception):
    """If the loop ever errors out, log it and restart it so delivery resumes."""
    log.exception("[delivery] poller stopped on error, restarting: %s", exc)
    try:
        deliver_pending_keys.restart()
    except Exception:
        pass


@bot.event
async def on_ready():
    _ensure_tables()
    log.info(f"Customer Bot ready as {bot.user} ({bot.user.id})")
    if _webhooks_loaded:
        log.info("Loaded %d webhook URL(s) from /data/webhooks.env", _webhooks_loaded)
    else:
        log.warning("No /data/webhooks.env found - logs will not reach staff Discord until staff bot runs /setup")

    # Log webhook URL status so it's visible in Railway logs on every boot
    _WEBHOOK_STATUS = {
        "wh_verifications":      "WEBHOOK_CUSTOMER_VERIFICATIONS",
        "wh_hwid_resets":        "WEBHOOK_CUSTOMER_HWID_RESETS",
        "wh_tickets_opened":     "WEBHOOK_CUSTOMER_TICKETS_OPENED",
        "wh_tickets_closed":     "WEBHOOK_CUSTOMER_TICKETS_CLOSED",
        "wh_ticket_transcripts": "WEBHOOK_CUSTOMER_TICKET_TRANSCRIPTS",
        "wh_key_generated":      "WEBHOOK_CUSTOMER_KEY_GENERATED",
        "wh_bans":               "WEBHOOK_CUSTOMER_BANS",
        "log_webhook_url":       "LOG_WEBHOOK_URL (fallback)",
    }
    any_missing = False
    for cfg_key, label in _WEBHOOK_STATUS.items():
        val = CONFIG.get(cfg_key)
        if val:
            log.info("[webhooks] OK      %s", label)
        else:
            log.warning("[webhooks] MISSING %s", label)
            any_missing = True
    if any_missing:
        log.warning("[webhooks] Some webhooks are not set. Ensure staff bot has run its startup setup and both services share the same Railway volume.")
    bot.add_view(TicketPanelView())
    bot.add_view(TicketControlView())
    bot.add_view(ui_v2.layout(FACAuthoriseView()))
    bot.add_view(VerifyView())
    bot.add_view(HWIDView())
    bot.add_view(SetupPingsView())
    ticket_reviews.setup(bot, db_path=CONFIG["db_path"], source="customer", server_name="Void | Customers")

    if not deliver_pending_keys.is_running():
        deliver_pending_keys.start()
        # Boot diagnostic: confirm the poller is live and can see the shared queue.
        try:
            _dconn = get_db()
            _pending = _dconn.execute(
                "SELECT COUNT(*) FROM key_deliveries WHERE status='pending'"
            ).fetchone()[0]
            _dconn.close()
            log.info("Key delivery poller started (db=%s, %d pending in queue)",
                     CONFIG["db_path"], _pending)
        except Exception as ex:
            log.warning("Key delivery poller started, but queue read failed: %s", ex)

    guild = bot.get_guild(CONFIG["guild_id"])
    if not guild:
        log.warning("Guild %s not found on ready", CONFIG["guild_id"])
    # Shared ui_v2 icon set, uploaded as application emojis (no guild slot limits)
    await ui_v2.sync_emojis(bot)

    try:
        synced = await bot.tree.sync()
        log.info(f"Synced {len(synced)} slash commands")
        # The commands are registered for every server at once. Remove per-server copies left by an older
        # version: they made every command show twice in the / menu (fixed 2026-12-10).
        for g in bot.guilds:
            try:
                stale = await bot.tree.fetch_commands(guild=g)
                if stale:
                    bot.tree.clear_commands(guild=g)
                    await bot.tree.sync(guild=g)
                    log.info("Removed %d duplicate server copies of the commands in %s", len(stale), g.name)
            except Exception as ex:
                log.warning("Could not check for duplicate commands in %s: %s", g.name, ex)
    except Exception as e:
        log.error(f"Slash sync failed: {e}")

    log.info("Customer Bot fully started.")

# ─── SLASH COMMANDS ───────────────────────────────────────────────────────────

# /setup-tickets, /setup-verify, /setup-rules and /setup-info were taken off 2026-12-20 (the panels they posted
# keep working); they are in customer_bot.py.bak-20261220-setupcmds.

@bot.tree.command(name="setup-hwid", description="[Admin] Post the HWID reset panel in the current channel.")
@app_commands.checks.has_any_role(*SETUP_ROLE_IDS)
async def setup_hwid(interaction: discord.Interaction):
    await interaction.response.defer(ephemeral=True)
    await _post_channel_v2(interaction.channel, _hwid_panel_payload())
    await interaction.followup.send(f"{icon('verify')}HWID panel posted.", ephemeral=True)


# /open-guide (2026-12-20): shows the customer how to open Void, in their setup ticket. Only in setup and re-setup
# tickets, and only for Management and the roles above it. The steps are the "In FiveM" part of the staff bot's
# /setupguide.
def _is_management_plus(member) -> bool:
    """Management or any role ranked above it (owners and Discord administrators too)."""
    if _is_owner(member) or getattr(getattr(member, "guild_permissions", None), "administrator", False):
        return True
    mgmt = member.guild.get_role(CONFIG["management_role_id"]) if CONFIG["management_role_id"] else None
    return bool(mgmt) and any(r >= mgmt for r in getattr(member, "roles", []))


def _open_guide_card() -> Card:
    card = Card(title="How to open Void", icon="file", color=BRAND_COLOR,
                description="Your setup is done. This is how you open Void each time you play.")
    card.add_field(name="Open it", value=(
        "1. Open FiveM and join a server\n"
        "2. Press **F5** to inject\n"
        "3. Log in with your Discord ID and password"))
    card.add_field(name="Keys", value=(
        "**F5** inject\n"
        "**F7** clean\n"
        "**F11** unload"))
    card.add_field(name="Good to know", value=(
        "- One inject per PC session\n"
        "- Closed your game? To inject again, open the menu and click **Reinject**\n"
        "- Before you close the game, unload it (F11 or from the menu)"))
    return card


@bot.tree.command(name="open-guide", description="[Management] Show the customer how to open Void (setup tickets only).")
async def open_guide_cmd(interaction: discord.Interaction):
    if not _is_management_plus(interaction.user):
        await _reply_v2(interaction, Card(description="Only Management and above can use this.",
                                          color=ui_v2.ERROR_COLOR, icon="error"))
        return
    channel = interaction.channel
    with get_db() as _db:
        row = _db.execute("SELECT * FROM tickets WHERE channel_id = ?", (str(channel.id),)).fetchone()
    is_setup = (row is not None and row["type"] == "setup") or (
        isinstance(channel, discord.TextChannel) and _cat_id_for_channel(channel) in ("setup", "resetup"))
    if not is_setup:
        await _reply_v2(interaction, Card(description="This only works in a setup ticket.",
                                          color=ui_v2.ERROR_COLOR, icon="error"))
        return
    await interaction.response.defer(ephemeral=True)
    payload = ui_v2.payload(_branded(_open_guide_card()))
    if row is not None and row["discord_id"]:
        payload["components"].insert(0, {"type": 10, "content": f"<@{row['discord_id']}>"})
        payload["allowed_mentions"] = {"users": [str(row["discord_id"])]}   # ping the customer, nobody else
    await _post_channel_v2(channel, payload)
    log.info("/open-guide posted in #%s by %s", channel.name, interaction.user.id)
    await interaction.followup.send(f"{icon('verify')}Guide posted.", ephemeral=True)


@bot.tree.command(name="key", description="Check your license key status.")
async def key_cmd(interaction: discord.Interaction):
    row = lookup_user(str(interaction.user.id))
    if not row:
        await _reply_v2(
            interaction,
            ui_v2.err_card(
                "No key linked",
                "Use `/verify` or the verification panel to link your license key.",
            ),
        )
        return

    expires = row["expires_at"] or "Never"
    hwid_used = row["hwid"] is not None
    max_resets = CONFIG.get("max_hwid_resets", 1)
    resets_left = max(0, int(max_resets) - int(row["hwid_resets"]))

    text = (
        f"**Key** `{row['key']}`\n"
        f"**Product** {row['product'] or 'default'}\n"
        f"**Status** {row['status'].capitalize()}\n"
        f"**Expires** {expires}\n\n"
        f"{icon('chip')}**HWID Bound** {'Yes' if hwid_used else 'No'}\n"
        f"{icon('dot')}**Resets Remaining** {resets_left}"
    )
    await _reply_v2(interaction, Card("Your License", text, color=BRAND_COLOR, icon="key"))


@bot.tree.command(name="hwid-reset", description="Reset your HWID (limited uses).")
async def hwid_reset_cmd(interaction: discord.Interaction):
    success, message = reset_hwid(str(interaction.user.id))
    if success:
        await _reply_v2(
            interaction,
            Card("HWID Reset Successful", message, color=ui_v2.OK_COLOR, icon="chip"),
        )
        u = interaction.user
        await send_log(
            title="HWID Reset",
            icon_key="chip",
            description=f"{u.mention}\n`{u.name}` - `{u.id}`",
            color=0xFEE75C,
            webhook_key="wh_hwid_resets",
            thumbnail_url=str(u.display_avatar.url),
            fields=[
                {"name": "User",   "value": f"`{u.name}`", "inline": True},
                {"name": "ID",     "value": f"`{u.id}`",   "inline": True},
                {"name": "Result", "value": "Success",     "inline": True},
            ],
            footer=f"User ID: {u.id}",
        )
    else:
        await _reply_v2(interaction, ui_v2.err_card("HWID Reset Failed", message))


@bot.tree.command(name="verify", description="Link your license key to your Discord account.")
async def verify_cmd(interaction: discord.Interaction):
    verified_role = interaction.guild.get_role(CONFIG["verified_role_id"])
    if verified_role and verified_role in interaction.user.roles:
        await _reply_v2(
            interaction,
            Card(description="You are already verified.", color=ui_v2.OK_COLOR, icon="verify"),
        )
        return
    await _start_verify_captcha(interaction)   # picture captcha first, same as the Verify button


@bot.tree.command(name="lookup", description="[Admin] Look up a user's key by Discord ID.")
@app_commands.checks.has_any_role(*SETUP_ROLE_IDS)
async def lookup_cmd(interaction: discord.Interaction, user: discord.Member):
    row = lookup_user(str(user.id))
    if not row:
        await _reply_v2(
            interaction,
            Card(description=f"No key linked to {user.mention}.", color=ui_v2.ERROR_COLOR, icon="error"),
        )
        return

    expires = row["expires_at"] or "Never"
    hwid_val = f"`{row['hwid']}`" if row["hwid"] else "Not bound"

    text = (
        f"**Key** `{row['key']}`\n"
        f"**Product** {row['product'] or 'default'}\n"
        f"**Status** {row['status'].capitalize()}\n"
        f"**Expires** {expires}\n\n"
        f"{icon('chip')}**HWID** {hwid_val}\n"
        f"{icon('dot')}**HWID Resets Used** {row['hwid_resets']}"
    )
    await _reply_v2(interaction, Card(f"Key Lookup: {user}", text, color=BRAND_COLOR, icon="shield"))


@bot.tree.command(name="test-logs", description="[Admin] Send a test message to every configured webhook.")
@app_commands.checks.has_any_role(*SETUP_ROLE_IDS)
async def test_logs_cmd(interaction: discord.Interaction):
    await interaction.response.defer(ephemeral=True)
    _refresh_webhook_config()  # pull latest URLs from webhooks.env before testing
    results = []
    test_keys = {
        "wh_verifications":      "Verifications",
        "wh_hwid_resets":        "HWID Resets",
        "wh_tickets_opened":     "Tickets Opened",
        "wh_tickets_closed":     "Tickets Closed",
        "wh_ticket_transcripts": "Ticket Transcripts",
        "wh_key_generated":      "Key Generated",
        "wh_bans":               "Bans",
        "log_webhook_url":       "Fallback Log",
    }
    for key, label in test_keys.items():
        url = CONFIG.get(key)
        if not url:
            results.append(f"{icon('error')}**{label}** - not configured")
            continue
        try:
            async with aiohttp.ClientSession() as session:
                # Hand-rolled POST (not ui_v2.post_webhook) so the HTTP status/body can be reported
                payload = ui_v2.info_card(
                    f"Test - {label}", f"Webhook test from `/test-logs` by {interaction.user}",
                ).payload()
                async with session.post(ui_v2.with_components(url), json=payload) as resp:
                    if resp.status in (200, 204):
                        results.append(f"{icon('verify')}**{label}** - OK")
                    else:
                        body = await resp.text()
                        results.append(f"{icon('error')}**{label}** - HTTP {resp.status}: {body[:80]}")
        except Exception as exc:
            results.append(f"{icon('warn')}**{label}** - error: {exc}")

    await _reply_v2(
        interaction,
        Card("Webhook Test Results", "\n".join(results), color=0x2b2d31, icon="link"),
    )


@bot.tree.command(name="close", description="[Admin] Force-close a ticket channel.")
@app_commands.checks.has_any_role(*SETUP_ROLE_IDS)
async def close_cmd(interaction: discord.Interaction):
    if not interaction.channel.name.startswith("ticket-"):
        await _reply_v2(
            interaction,
            Card(description="This is not a ticket channel.", color=ui_v2.ERROR_COLOR, icon="error"),
        )
        return
    await close_ticket(interaction)

@bot.tree.command(name="debug-verify", description="[Admin] Test invoice lookup via void_bot API.")
@app_commands.describe(invoice_id="Invoice ID to test", discord_id="Discord user ID to check against")
@app_commands.checks.has_any_role(*SETUP_ROLE_IDS)
async def debug_verify(interaction: discord.Interaction, invoice_id: str, discord_id: str = "0"):
    await interaction.response.defer(ephemeral=True)
    inv = invoice_id.strip().upper()
    void_url = CONFIG.get("void_bot_url", "(not set)")
    lines = [f"**void_bot_url:** `{void_url}`", f"**Lookup:** `{inv}` for discord_id=`{discord_id}`"]
    try:
        result = await _void_verify(inv, discord_id)
        lines.append(f"**Response:** `{result}`")
    except Exception as ex:
        lines.append(f"**Error:** `{ex}`")
    await interaction.followup.send("\n".join(lines), ephemeral=True)


# ─── ENTRY POINT ──────────────────────────────────────────────────────────────

if __name__ == "__main__":
    start_health_server(CONFIG["api_port"])
    bot.run(CONFIG["token"])
