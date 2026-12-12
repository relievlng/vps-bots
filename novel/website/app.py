"""Settings website - a separate process from the bot. Run: python website/app.py"""
import asyncio
import hashlib
import hmac
import io
import ipaddress
import json
import logging
import os
import re
import secrets
import sys
import time
import zipfile
from datetime import datetime, timedelta
from decimal import Decimal
from pathlib import Path
from urllib.parse import urlencode

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import aiohttp  # noqa: E402
import aiohttp_jinja2  # noqa: E402
import jinja2  # noqa: E402
from aiohttp import web  # noqa: E402

import config  # noqa: E402
from database.db import db  # noqa: E402
from utils import anticheats, cloudflare, fivem_players, plans  # noqa: E402

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
log = logging.getLogger("website")

HERE = Path(__file__).parent
API = "https://discord.com/api/v10"
COOKIE = "site_session"
SECURE_COOKIE = config.SITE_URL.startswith("https://")

# All origins we trust for OAuth callbacks (SITE_URL + any EXTRA_ORIGINS)
_KNOWN_ORIGINS: set[str] = {config.SITE_URL} | set(config.EXTRA_ORIGINS)


def _redirect_uri(request: web.Request) -> str:
    """Pick the OAuth callback URL that matches the host the user is on."""
    host = request.headers.get("Host", "").split(":")[0]
    for origin in _KNOWN_ORIGINS:
        from urllib.parse import urlparse
        if urlparse(origin).hostname == host:
            return f"{origin}/callback"
    return f"{config.SITE_URL}/callback"
INTERNAL = f"http://127.0.0.1:{config.INTERNAL_PORT}"

# field -> (kind, *args). Single source of truth for what the site may change and how it's validated.
SPEC: dict[str, tuple] = {
    # Verification
    "verify_channel": ("channel",), "verified_role": ("role", "assignable"), "unverified_role": ("role", "assignable"),
    "verify_method": ("enum", ["button", "captcha", "web"]), "min_account_age": ("int", 0, 3650),
    "verify_panel_title": ("str", 256), "verify_panel_desc": ("str", 2000),
    # Alt detection
    "alt_detection": ("bool",), "alt_action": ("enum", ["flag", "review", "block"]),
    "alt_threshold": ("int", 10, 100), "alt_log_channel": ("channel",),
    # Security log
    "security_log_channel": ("channel",), "log_joins": ("bool",), "log_leaves": ("bool",), "log_profile": ("bool",),
    "raid_threshold": ("int", 0, 200), "new_account_days": ("int", 0, 365),
    # Welcome & roles
    "welcome_enabled": ("bool",), "welcome_channel": ("channel",), "welcome_message": ("str", 1500),
    "autorole": ("role", "assignable"),
    # Tickets
    "ticket_mode": ("enum", ["discord", "web"]), "ticket_category": ("category",), "support_role": ("role",), "ticket_log_chan": ("channel",),
    "max_open_tickets": ("int", 0, 25), "ticket_name_format": ("str", 50), "ticket_ping_staff": ("bool",),
    "ticket_ratings": ("bool",), "ticket_dm_transcript": ("bool",), "ticket_open_message": ("str", 1000),
    "panel_title": ("str", 256), "panel_description": ("str", 2000),
    # Moderation
    "mod_log_channel": ("channel",), "warn_timeout_at": ("int", 0, 50), "warn_timeout_minutes": ("int", 1, 40320),
    "warn_kick_at": ("int", 0, 50), "warn_ban_at": ("int", 0, 50), "dm_on_action": ("bool",),
    # Appearance
    "embed_color": ("int", 0, 0xFFFFFF),
    # Anti-spam
    "spam_enabled": ("bool",), "spam_rate": ("int", 0, 30), "spam_duplicates": ("int", 0, 20),
    "spam_mentions": ("int", 0, 50), "spam_invites": ("bool",), "spam_link_minutes": ("int", 0, 1440),
    "spam_action": ("enum", ["delete", "warn", "timeout", "kick", "ban"]), "spam_timeout_minutes": ("int", 1, 40320),
    "spam_ignore_role": ("role",),
    # Anti-raid (raid_threshold above is the trigger)
    "raid_action": ("enum", ["alert", "kick", "ban"]), "raid_minutes": ("int", 1, 1440),
    "raid_account_days": ("int", 0, 3650), "raid_pause_invites": ("bool",),
    # Trust score
    "trust_min": ("int", 0, 100), "trust_action": ("enum", ["flag", "kick", "ban"]), "trust_share": ("bool",),
}
# Which plan feature each setting belongs to (settings for a locked feature can't be changed)
FIELD_FEATURE = {
    **{k: "verification" for k in ("verify_channel", "verified_role", "unverified_role", "verify_method",
                                   "min_account_age", "verify_panel_title", "verify_panel_desc")},
    **{k: "alt_detection" for k in ("alt_detection", "alt_action", "alt_threshold", "alt_log_channel")},
    **{k: "security_log" for k in ("security_log_channel", "log_joins", "log_leaves", "log_profile",
                                   "raid_threshold", "new_account_days")},
    **{k: "welcome" for k in ("welcome_enabled", "welcome_channel", "welcome_message", "autorole")},
    **{k: "tickets" for k in ("ticket_mode", "ticket_category", "support_role", "ticket_log_chan", "max_open_tickets",
                              "ticket_name_format", "ticket_ping_staff", "ticket_ratings", "ticket_dm_transcript",
                              "ticket_open_message", "panel_title", "panel_description")},
    **{k: "moderation" for k in ("mod_log_channel", "warn_timeout_at", "warn_timeout_minutes", "warn_kick_at",
                                 "warn_ban_at", "dm_on_action")},
    **{k: "anti_spam" for k in ("spam_enabled", "spam_rate", "spam_duplicates", "spam_mentions", "spam_invites",
                                "spam_link_minutes", "spam_action", "spam_timeout_minutes", "spam_ignore_role")},
    **{k: "anti_raid" for k in ("raid_action", "raid_minutes", "raid_account_days", "raid_pause_invites")},
    **{k: "trust" for k in ("trust_min", "trust_action", "trust_share")},
}
NOT_NULL = {"verify_method", "min_account_age", "welcome_enabled", "max_open_tickets", "ticket_name_format",
            "ticket_ping_staff", "ticket_ratings", "ticket_dm_transcript", "warn_timeout_at", "warn_timeout_minutes",
            "warn_kick_at", "warn_ban_at", "dm_on_action", "embed_color", "alt_detection", "alt_action",
            "alt_threshold", "ticket_mode", "log_joins", "log_leaves", "log_profile", "raid_threshold", "new_account_days",
            "spam_enabled", "spam_rate", "spam_duplicates", "spam_mentions", "spam_invites", "spam_link_minutes",
            "spam_action", "spam_timeout_minutes", "raid_action", "raid_minutes", "raid_account_days",
            "raid_pause_invites", "trust_min", "trust_action", "trust_share"}


class StaticVersion:
    """?v= for /static links: the newest file time in static/, so an edited CSS or JS file gets a new URL straight
    away (Cloudflare and browsers cache them for hours) without restarting the site."""
    def __str__(self) -> str:
        try:
            return str(int(max(f.stat().st_mtime for f in (HERE / "static").iterdir() if f.is_file())))
        except (OSError, ValueError):
            return str(int(time.time()) // 3600)


class BotOffline(Exception):
    pass


# ─── Internal API client ────────────────────────────────────────────────────
async def internal(app: web.Application, method: str, path: str, body: dict | None = None):
    try:
        async with app["http"].request(method, INTERNAL + path, json=body,
                                       headers={"X-Internal-Key": config.INTERNAL_API_KEY},
                                       timeout=aiohttp.ClientTimeout(total=15)) as r:
            try:
                data = await r.json(content_type=None)
            except ValueError:
                data = {"error": (await r.text())[:200]}
            if r.status >= 400:
                raise web.HTTPBadRequest(text=(data or {}).get("error") or f"Bot API error {r.status}")
            return data
    except (aiohttp.ClientConnectionError, asyncio.TimeoutError):
        raise BotOffline()


# ─── Sessions / auth ────────────────────────────────────────────────────────
def csrf_for(sid: str) -> str:
    return hmac.new(config.INTERNAL_API_KEY.encode(), b"site:" + sid.encode(), hashlib.sha256).hexdigest()[:40]


@web.middleware
async def middleware(request: web.Request, handler):
    request["user"] = None
    sid = request.cookies.get(COOKIE)
    if sid:
        session = await db.get_session(sid)
        if session:
            session["csrf"] = csrf_for(sid)
            request["user"] = session
    is_api = request.path.startswith("/api/")
    if request.method in ("POST", "PUT", "PATCH", "DELETE") and is_api:
        if not request["user"]:
            return web.json_response({"error": "Not logged in"}, status=401)
        if not hmac.compare_digest(request.headers.get("X-CSRF", ""), request["user"]["csrf"]):
            return web.json_response({"error": "Session expired. Reload the page."}, status=403)
    try:
        return await handler(request)
    except BotOffline:
        msg = "Novel is offline, so settings can't be loaded right now. Start the bot and try again."
        if is_api:
            return web.json_response({"error": msg}, status=503)
        return page(request, "error.html", status=503, message=msg, code=503)
    except web.HTTPException as e:
        if is_api and e.status >= 400:
            return web.json_response({"error": e.text}, status=e.status)
        if e.status >= 400:
            return page(request, "error.html", status=e.status, message=e.text, code=e.status)
        raise


def season() -> str:
    """'christmas' from 1 December to 6 January (or always / never with SEASON in .env), else ''."""
    if config.SEASON in ("christmas", "off"):
        return "" if config.SEASON == "off" else config.SEASON
    today = datetime.now()
    return "christmas" if today.month == 12 or (today.month == 1 and today.day <= 6) else ""


def page(request: web.Request, template: str, status: int = 200, **ctx):
    return aiohttp_jinja2.render_template(template, request, {
        "user": request["user"], "config": config, "owner": is_owner(request), "bot_staff": is_bot_staff(request),
        "season": season(), **ctx}, status=status)


def is_owner(request: web.Request) -> bool:
    return bool(request["user"]) and request["user"]["user_id"] in config.OWNER_IDS


def is_bot_staff(request: web.Request) -> bool:
    """The people running the bot. Server owners who use it are never bot staff."""
    return bool(request["user"]) and request["user"]["user_id"] in config.BOT_STAFF_IDS


def need_bot_staff(request: web.Request):
    need_login(request)
    if not is_bot_staff(request):
        raise web.HTTPNotFound(text="Page not found.")  # don't reveal the page exists


async def need_feature(gid: int, feature: str):
    """402 with a plain explanation if the server's plan doesn't include the feature."""
    if not await plans.has(gid, feature):
        raise web.HTTPPaymentRequired(text=plans.lock_message(feature, await plans.status(gid)).replace("**", ""))


async def plan_json(gid: int, fresh: bool = False) -> dict:
    st = await plans.status(gid, fresh=fresh)
    return {**plans.as_json(st), "features": await plans.features(gid)}


def need_login(request: web.Request) -> dict:
    if not request["user"]:
        if request.path.startswith("/api/"):
            raise web.HTTPUnauthorized(text="Not logged in")
        raise web.HTTPFound("/login?" + urlencode({"next": request.path}))
    return request["user"]


async def guild_access(request: web.Request) -> dict:
    """{"admin", "staff", "perms"} for the logged-in user in the URL's server, or {} if they're neither."""
    user = need_login(request)
    gid = request.match_info["guild_id"]
    access = await internal(request.app, "POST", "/access", {"user_id": user["user_id"], "guild_ids": [gid]})
    return access.get(gid) or {}


async def need_admin(request: web.Request) -> int:
    if not (await guild_access(request)).get("admin"):
        raise web.HTTPForbidden(text="You need the Manage Server permission in that server to change its settings.")
    return int(request.match_info["guild_id"])


async def need_staff(request: web.Request) -> tuple[int, dict]:
    """Admins and ticket staff (the support role or a ticket type's role)."""
    access = await guild_access(request)
    if not access.get("staff"):
        raise web.HTTPForbidden(text="You need to be an admin or ticket staff in that server.")
    return int(request.match_info["guild_id"]), access


async def login(request: web.Request):
    form = await request.post() if request.method == "POST" else {}
    nxt = form.get("next") or request.query.get("next", "/servers")
    if not nxt.startswith("/") or nxt.startswith("//"):
        nxt = "/servers"
    if config.TURNSTILE:
        if request.method == "GET":
            return page(request, "login.html", next=nxt, failed=request.query.get("e") == "check")
        if not await cloudflare.turnstile_ok(request, form.get("cf-turnstile-response")):
            raise web.HTTPFound("/login?" + urlencode({"next": nxt, "e": "check"}))
    state = secrets.token_urlsafe(24)
    redir = _redirect_uri(request)
    params = {"client_id": config.CLIENT_ID, "redirect_uri": redir, "response_type": "code",
              "scope": "identify guilds", "state": state, "prompt": "none"}
    resp = web.HTTPFound(f"https://discord.com/oauth2/authorize?{urlencode(params)}")
    resp.set_cookie("site_oauth", json.dumps({"s": state, "n": nxt, "r": redir}), max_age=600, httponly=True,
                    samesite="Lax", secure=SECURE_COOKIE)
    raise resp


async def callback(request: web.Request):
    try:
        saved = json.loads(request.cookies.get("site_oauth", "{}"))
    except json.JSONDecodeError:
        saved = {}
    code, state = request.query.get("code"), request.query.get("state")
    if not code or not state or state != saved.get("s"):
        if saved.get("v") and request.query.get("error"):
            raise web.HTTPFound(f"/verify/{saved['v']}")
        raise web.HTTPBadRequest(text="Login failed. Please try again.")
    http = request.app["http"]
    # Use the redirect_uri that was stored when the login flow started (host-aware)
    cb_uri = saved.get("r") or _redirect_uri(request)
    async with http.post(f"{API}/oauth2/token", data={
        "client_id": config.CLIENT_ID, "client_secret": config.CLIENT_SECRET, "grant_type": "authorization_code",
        "code": code, "redirect_uri": cb_uri,
    }) as r:
        if r.status != 200:
            log.warning("OAuth exchange failed: %s", await r.text())
            raise web.HTTPBadRequest(text=f"Login failed. Make sure {cb_uri} is added as a redirect in the "
                                          "Discord developer portal (OAuth2 → Redirects).")
        token = (await r.json())["access_token"]
    headers = {"Authorization": f"Bearer {token}"}
    async with http.get(f"{API}/users/@me", headers=headers) as r:
        me = await r.json()
    if saved.get("v"):
        return await finish_web_verify(request, saved["v"], me, state)
    async with http.get(f"{API}/users/@me/guilds", headers=headers) as r:
        guilds = await r.json() if r.status == 200 else []
    avatar = (f"https://cdn.discordapp.com/avatars/{me['id']}/{me['avatar']}.png?size=128" if me.get("avatar")
              else "https://cdn.discordapp.com/embed/avatars/0.png")
    slim = [{"id": g["id"], "name": g["name"], "icon": g.get("icon"), "perms": int(g.get("permissions", 0))}
            for g in guilds]
    sid = secrets.token_urlsafe(32)
    await db.create_session(sid, int(me["id"]), me.get("global_name") or me["username"], avatar, "", json.dumps(slim))
    resp = web.HTTPFound(saved.get("n") or "/servers")
    _ckw = {"max_age": int(timedelta(days=7).total_seconds()), "httponly": True, "samesite": "Lax",
            "secure": SECURE_COOKIE, **({"domain": config.COOKIE_DOMAIN} if config.COOKIE_DOMAIN else {})}
    resp.set_cookie(COOKIE, sid, **_ckw)
    resp.del_cookie("site_oauth")
    raise resp


async def logout(request: web.Request):
    if sid := request.cookies.get(COOKIE):
        await db.delete_session(sid)
    resp = web.HTTPFound("/")
    resp.del_cookie(COOKIE)
    raise resp


# ─── Web verification ───────────────────────────────────────────────────────
def network_of(request: web.Request) -> str:
    ip = cloudflare.client_ip(request)
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return ip
    if addr.version == 6:  # one household gets a whole /64, so compare networks, not addresses
        return str(ipaddress.ip_network(f"{addr}/64", strict=False))
    return str(addr)


def fingerprint(kind: str, value: str) -> str:
    """One-way keyed hash of an IP or user agent, used for alt matching."""
    return hmac.new(config.INTERNAL_API_KEY.encode(), f"{kind}:{value}".encode(), hashlib.sha256).hexdigest()


DEVICE_COOKIE = "vdid"
HEX32 = re.compile(r"^[a-f0-9]{32}$")
# Browser details the verify page sends. Anything else is dropped; strings are capped.
FP_KEYS = {"storage_id", "cookie_id", "had_ls", "had_idb", "ua", "platform", "languages", "timezone", "tz_offset",
           "locale", "calendar", "screen", "avail", "dpr", "cores", "memory", "touch", "cookies", "dnt", "webdriver",
           "headless", "plugins", "pdf", "gpu_vendor", "gpu", "fonts", "canvas", "audio", "gl", "display", "net", "apis",
           "codecs", "window_props", "history", "webp", "refresh", "hints", "devices", "battery", "keyboard", "perms",
           "bench", "activity", "brave"}
# What identifies the machine itself (not the browser version, which changes on every update)
FP_STABLE = ("platform", "timezone", "screen", "dpr", "cores", "memory", "touch", "gpu_vendor", "gpu", "fonts",
             "canvas", "audio")
# The font list the fingerprint hash was first built from. The page now checks more fonts, but the hash keeps
# using only these so the same machine still matches its older verifications.
HASH_FONTS = ("Arial", "Calibri", "Cambria", "Comic Sans MS", "Consolas", "Courier New", "Georgia", "Helvetica",
              "Impact", "Lucida Console", "Segoe UI", "Tahoma", "Times New Roman", "Trebuchet MS", "Verdana", "Menlo",
              "Monaco", "San Francisco", "Roboto", "Ubuntu", "Noto Sans", "Fira Code", "Source Code Pro", "Garamond")
# Values Brave shields and anti-fingerprinting extensions randomise on every visit. Left out of the hash for
# those browsers so the same machine still matches itself.
FARBLED = ("canvas", "audio", "cores", "memory")
RANDOM_PLUGIN = re.compile(r"^[A-Za-z0-9]{5,12}$")  # Brave adds fake plugins with random names like "Eh368mT"
PENDING: dict[str, dict] = {}  # OAuth state -> fingerprint, kept only until Discord sends the user back


def _clean_value(v, depth: int = 0):
    if isinstance(v, str):
        return v[:200]
    if isinstance(v, bool) or v is None:
        return v
    if isinstance(v, (int, float)):
        return v if abs(v) < 1e12 else None
    if isinstance(v, list):
        return [str(x)[:60] for x in v[:90]]
    if isinstance(v, dict) and depth == 0:  # one level of grouping (gl, display, net, hints, ...)
        return {str(k)[:30]: _clean_value(x, 1) for k, x in list(v.items())[:20]
                if not isinstance(x, (dict, list))}
    return None


def clean_fp(raw: str) -> dict:
    try:
        data = json.loads(raw[:16000]) if raw else {}
    except ValueError:
        return {}
    if not isinstance(data, dict):
        return {}
    fp = {k: _clean_value(data[k]) for k in FP_KEYS & data.keys()}
    if fp:
        fp["farbled"] = is_farbled(fp)
    return fp


def is_farbled(fp: dict) -> bool:
    plugins = fp.get("plugins") if isinstance(fp.get("plugins"), list) else []
    return bool(fp.get("brave")) or any(RANDOM_PLUGIN.match(p or "") for p in plugins)


def fp_hash(fp: dict) -> str | None:
    stable = {k: fp.get(k) for k in FP_STABLE if not (k in FARBLED and is_farbled(fp))}
    if isinstance(stable.get("fonts"), list):
        found = set(stable["fonts"])
        stable["fonts"] = [f for f in HASH_FONTS if f in found]
    if not stable.get("canvas") and not stable.get("gpu"):
        return None  # JavaScript blocked: not enough to fingerprint
    return hashlib.sha256(json.dumps(stable, sort_keys=True).encode()).hexdigest()


async def verify_page(request: web.Request):
    gid = request.match_info["guild_id"]
    try:
        info = await internal(request.app, "GET", f"/guilds/{gid}/verify-info")
    except web.HTTPBadRequest:
        raise web.HTTPNotFound(text="That server doesn't use Novel.")
    if not await plans.has(int(gid), "web_verify"):
        raise web.HTTPPaymentRequired(text=f"Web verification on {info['name']} isn't available right now. Ask the server's admins.")
    device = request.cookies.get(DEVICE_COOKIE, "")
    if not HEX32.match(device):
        device = secrets.token_hex(16)
    resp = page(request, "verify.html", guild=info, failed=request.query.get("e") == "check", device_id=device)
    resp.set_cookie(DEVICE_COOKIE, device, max_age=400 * 86400, httponly=True, samesite="Lax", secure=SECURE_COOKIE)
    return resp


async def verify_start(request: web.Request):
    gid = request.match_info["guild_id"]
    form = await request.post() if request.method == "POST" else {}
    if config.TURNSTILE and not await cloudflare.turnstile_ok(request, form.get("cf-turnstile-response")):
        raise web.HTTPFound(f"/verify/{gid}?e=check")
    fp = clean_fp(form.get("fp", ""))
    cookie = request.cookies.get(DEVICE_COOKIE, "")
    storage = fp.get("storage_id") or ""
    # The browser's oldest ID wins, so clearing cookies alone doesn't give a fresh device
    device = storage if HEX32.match(storage) else (cookie if HEX32.match(cookie) else None)
    state = secrets.token_urlsafe(24)
    now = time.time()
    for k in [k for k, v in PENDING.items() if now - v["at"] > 900]:
        del PENDING[k]
    PENDING[state] = {"at": now, "fp": fp, "device": device}
    redir_v = _redirect_uri(request)
    params = {"client_id": config.CLIENT_ID, "redirect_uri": redir_v, "response_type": "code",
              "scope": "identify email" if config.VERIFY_EMAIL else "identify", "state": state, "prompt": "none"}
    resp = web.HTTPFound(f"https://discord.com/oauth2/authorize?{urlencode(params)}")
    resp.set_cookie("site_oauth", json.dumps({"s": state, "v": gid, "r": redir_v}), max_age=600, httponly=True,
                    samesite="Lax", secure=SECURE_COOKIE)
    raise resp


GMAIL = {"gmail.com", "googlemail.com"}


def email_key(email: str) -> str:
    """The inbox an address really delivers to: no +tags, and no dots for Gmail (j.ohn+x@gmail = john@gmail)."""
    local, _, domain = email.strip().lower().partition("@")
    local = local.split("+", 1)[0]
    if domain in GMAIL:
        local, domain = local.replace(".", ""), "gmail.com"
    return f"{local}@{domain}"


def mask_email(email: str) -> str:
    local, _, domain = email.partition("@")
    return f"{local[:2]}{'•' * max(3, min(8, len(local) - 2))}@{domain}"


def account_details(me: dict) -> dict:
    """What Discord's login tells us about the account, for staff. The email is masked; only its match key is kept."""
    email = me.get("email")
    return {
        "mfa": me.get("mfa_enabled"), "locale": me.get("locale"), "nitro": {0: None, 1: "Classic", 2: "Nitro", 3: "Basic"}.get(me.get("premium_type") or 0),
        "custom_avatar": bool(me.get("avatar")), "global_name": me.get("global_name"), "flags": me.get("public_flags"),
        "email": mask_email(email) if email else None, "email_domain": email.partition("@")[2].lower() if email else None,
        "email_verified": me.get("verified") if email else None,
    }


async def finish_web_verify(request: web.Request, gid: str, me: dict, state: str):
    if not str(gid).isdigit():
        raise web.HTTPBadRequest(text="Invalid server")
    pending = PENDING.pop(state, None) or {}
    fp = pending.get("fp") or {}
    result = await internal(request.app, "POST", f"/guilds/{gid}/web-verify", {
        "device_id": pending.get("device"),
        "fp_hash": fp_hash(fp),
        "fp": fp,
        "account": account_details(me),
        "email_hash": fingerprint("email", email_key(me["email"])) if me.get("email") else None,
        "user_id": me["id"],
        "ip_hash": fingerprint("ip", network_of(request)),
        "ua_hash": fingerprint("ua", request.headers.get("User-Agent", ""))[:64],
        # Raw details for the staff-only verification log (never shown to server owners)
        "ip": cloudflare.client_ip(request),
        "country": cloudflare.client_country(request),
        "user_agent": request.headers.get("User-Agent", "")[:255],
    })
    resp = page(request, "verify_result.html", result=result, guild_id=gid,
                name=me.get("global_name") or me["username"])
    resp.del_cookie("site_oauth")
    return resp


# ─── Pages ──────────────────────────────────────────────────────────────────
async def landing(request: web.Request):
    # Staff subdomain goes straight to the server picker
    host = request.headers.get("Host", "").split(":")[0]
    for origin in config.EXTRA_ORIGINS:
        from urllib.parse import urlparse
        if urlparse(origin).hostname == host:
            raise web.HTTPFound("/servers")
    try:
        stats = await internal(request.app, "GET", "/stats")
    except BotOffline:
        stats = None
    rows, summary = await db.public_reviews()
    guilds = (stats or {}).get("guild_info") or {}
    reviews = []
    for r in rows:
        if not (r["review"] or "").strip():     # star-only ratings count in the average, but aren't shown as cards
            continue
        g = guilds.get(str(r["guild_id"])) or {}
        reviews.append({"id": r["id"], "stars": r["rating"], "text": r["review"],
                        "server": g.get("name") or r["guild_name"] or "A Discord server", "icon": g.get("icon"),
                        "date": r["rated_at"].strftime("%b %d, %Y") if r["rated_at"] else ""})
    # Two sliding rows. Each row repeats its cards until it's wide enough to loop without a gap.
    lanes = []
    if len(reviews) >= 6:
        for part in (reviews[::2], reviews[1::2]):
            lanes.append(part * max(1, -(-8 // len(part))))
    return page(request, "landing.html", stats=stats, reviews=reviews, lanes=lanes,
                rating={"avg": float(summary["avg"] or 0), "count": int(summary["n"] or 0)})


async def api_review_hide(request: web.Request):
    """Bot staff can take a review off the front page (spam, abuse, personal info)."""
    need_bot_staff(request)
    await db.update_ticket(int(request.match_info["ticket_id"]), review_hidden=1)
    return web.json_response({"ok": True})


async def servers_page(request: web.Request):
    need_login(request)
    return page(request, "servers.html")


async def guild_page(request: web.Request):
    gid, access = await need_staff(request)
    return page(request, "guild.html", guild_id=str(gid), admin=access["admin"], perms=access.get("perms", {}),
                plan=await plan_json(gid, fresh=True), feature_names=plans.FEATURE_NAMES,
                tier_names=plans.TIER_NAMES, needed={f: plans.needed_tier(f) for f in plans.FEATURES})


async def bot_page(request: web.Request):
    need_login(request)
    if not is_owner(request):
        raise web.HTTPForbidden(text="Only the bot owner can change bot-wide settings.")
    return page(request, "bot.html")


# ─── JSON API ───────────────────────────────────────────────────────────────
async def api_servers(request: web.Request):
    user = need_login(request)
    bot_guilds = {g["id"]: g for g in await internal(request.app, "GET", "/guilds")}
    user_guilds = {g["id"] for g in json.loads(user["guilds_json"] or "[]")}
    check = None if is_owner(request) else [gid for gid in bot_guilds if gid in user_guilds]
    access = await internal(request.app, "POST", "/access", {"user_id": user["user_id"], "guild_ids": check})
    manage, staff_only, invite = [], [], []
    for gid, a in access.items():
        g = bot_guilds.get(gid)
        if g:
            st = await plans.status(int(gid))
            g["plan"] = {"tier": st["tier"], "trial": st["trial"], "label": plans.describe(st)}
            (manage if a["admin"] else staff_only).append(g)
    for g in json.loads(user["guilds_json"] or "[]"):
        if g["id"] not in bot_guilds and (g["perms"] & 0x20 or g["perms"] & 0x8):
            invite.append({"id": g["id"], "name": g["name"],
                           "icon": f"https://cdn.discordapp.com/icons/{g['id']}/{g['icon']}.png?size=128"
                           if g.get("icon") else None})
    key = lambda g: g["name"].lower()  # noqa: E731
    return web.json_response({"manage": sorted(manage, key=key), "staff": sorted(staff_only, key=key),
                              "invite": sorted(invite, key=key), "invite_url": config.INVITE_URL})


def _serialize(row: dict) -> dict:
    return {k: (str(v) if isinstance(v, int) and v > 2**53 else v) for k, v in row.items()
            if k in SPEC or k in ("guild_id", "guild_name")}


async def api_guild(request: web.Request):
    gid = await need_admin(request)
    meta = await internal(request.app, "GET", f"/guilds/{gid}")
    await db.ensure_guild(gid, meta["name"])
    settings = _serialize(await db.get_guild(gid))
    types = [{**t, "support_role": str(t["support_role"]) if t["support_role"] else None}
             for t in await db.get_categories(gid)]
    for t in types:
        t.pop("guild_id", None)
    stats = await db.ticket_stats(gid)
    verified = await db.fetchone("SELECT COUNT(*) AS c FROM members WHERE guild_id = %s AND is_verified = 1", gid)
    return web.json_response({
        "meta": meta, "settings": settings, "types": types, "plan": await plan_json(gid),
        "stats": {"open": int(stats["open_count"]) + int(stats["pending_count"]), "closed": int(stats["closed_count"]),
                  "verified": int(verified["c"])},
    })


def _validate(field: str, value, meta: dict):
    kind, *args = SPEC[field]
    if value in (None, "") and field not in NOT_NULL:
        return None
    if kind == "bool":
        return 1 if value in (True, 1, "1", "true") else 0
    if kind == "int":
        try:
            n = int(value)
        except (TypeError, ValueError):
            raise web.HTTPBadRequest(text=f"{field} must be a number")
        if not args[0] <= n <= args[1]:
            raise web.HTTPBadRequest(text=f"{field} must be between {args[0]} and {args[1]}")
        return n
    if kind == "enum":
        if value not in args[0]:
            raise web.HTTPBadRequest(text=f"Invalid value for {field}")
        return value
    if kind == "str":
        text = str(value).strip()
        if field == "ticket_name_format":
            text = re.sub(r"[^a-z0-9\-_{}]", "", text.lower().replace(" ", "-")) or "ticket-{number}"
        return text[:args[0]] or None
    sid = str(value)
    if kind == "channel":
        if not any(c["id"] == sid for c in meta["text_channels"]):
            raise web.HTTPBadRequest(text=f"That channel no longer exists ({field})")
    elif kind == "category":
        if not any(c["id"] == sid for c in meta["categories"]):
            raise web.HTTPBadRequest(text="That category no longer exists")
    elif kind == "role":
        role = next((r for r in meta["roles"] if r["id"] == sid), None)
        if not role:
            raise web.HTTPBadRequest(text=f"That role no longer exists ({field})")
        if args and args[0] == "assignable" and not role["assignable"]:
            raise web.HTTPBadRequest(text=f"I can't assign @{role['name']}. Drag my role ({meta['bot_role']}) "
                                          "above it in Server Settings → Roles.")
    return int(sid)


async def api_save_settings(request: web.Request):
    gid = await need_admin(request)
    body = await request.json()
    unknown = [k for k in body if k not in SPEC]
    if unknown:
        raise web.HTTPBadRequest(text=f"Unknown setting: {unknown[0]}")
    for k in body:
        if k in FIELD_FEATURE:
            await need_feature(gid, FIELD_FEATURE[k])
    if body.get("verify_method") == "web":
        await need_feature(gid, "web_verify")
    meta = await internal(request.app, "GET", f"/guilds/{gid}")
    clean = {k: _validate(k, v, meta) for k, v in body.items()}
    await db.ensure_guild(gid, meta["name"])
    await db.update_guild(gid, **clean)
    return web.json_response({"ok": True, "settings": _serialize(await db.get_guild(gid))})


async def _type_fields(request: web.Request, gid: int) -> dict:
    body = await request.json()
    name = str(body.get("name") or "").strip()[:50]
    if not name:
        raise web.HTTPBadRequest(text="Give the ticket type a name")
    role = body.get("support_role") or None
    if role:
        meta = await internal(request.app, "GET", f"/guilds/{gid}")
        if not any(r["id"] == str(role) for r in meta["roles"]):
            raise web.HTTPBadRequest(text="That role no longer exists")
    return {"name": name, "emoji": (str(body.get("emoji") or "").strip() or "🎫")[:10],
            "description": str(body.get("description") or "").strip()[:100] or None,
            "support_role": int(role) if role else None,
            "sort_order": int(body.get("sort_order") or 0)}


async def api_add_type(request: web.Request):
    gid = await need_admin(request)
    await need_feature(gid, "tickets")
    if len(await db.get_categories(gid)) >= 25:
        raise web.HTTPBadRequest(text="Discord allows at most 25 options in the panel")
    f = await _type_fields(request, gid)
    await db.add_category(gid, f["name"], f["emoji"], f["description"], f["support_role"])
    return web.json_response({"ok": True})


async def api_update_type(request: web.Request):
    gid = await need_admin(request)
    await need_feature(gid, "tickets")
    f = await _type_fields(request, gid)
    await db.update_category(gid, int(request.match_info["type_id"]), **f)
    return web.json_response({"ok": True})


async def api_delete_type(request: web.Request):
    gid = await need_admin(request)
    await need_feature(gid, "tickets")
    await db.delete_category(gid, int(request.match_info["type_id"]))
    return web.json_response({"ok": True})


async def api_panel(request: web.Request):
    gid = await need_admin(request)
    kind = request.match_info["kind"]
    body = await request.json() if kind == "tickets" else {}
    result = await internal(request.app, "POST", f"/guilds/{gid}/panel/{kind}", body)
    return web.json_response(result)


async def staff_page(request: web.Request):
    need_bot_staff(request)
    return page(request, "staff.html")


IP_RE = re.compile(r"^[0-9a-fA-F:.]+$")


async def api_staff_verifications(request: web.Request):
    need_bot_staff(request)
    q = request.query.get("q", "").strip()[:100]
    outcome = request.query.get("outcome", "")
    before = request.query.get("before", "")
    where, args = [], []
    if q:
        if HEX32.match(q):
            where.append("v.device_id = %s"); args.append(q)
        elif re.fullmatch(r"[a-f0-9]{64}", q):
            where.append("v.fp_hash = %s"); args.append(q)
        elif IP_RE.match(q) and ("." in q or ":" in q):
            where.append("v.ip = %s"); args.append(q)
        elif q.isdigit():
            where.append("(v.user_id = %s OR v.guild_id = %s)"); args += [int(q), int(q)]
        else:
            where.append("(v.username LIKE %s OR g.guild_name LIKE %s)"); args += [f"%{q}%", f"%{q}%"]
    if outcome in ("verified", "review", "blocked", "error", "pending", "approved", "kicked", "banned"):
        where.append("v.outcome = %s"); args.append(outcome)
    if before.isdigit():
        where.append("v.id < %s"); args.append(int(before))
    sql = (
        "SELECT v.id, UNIX_TIMESTAMP(v.created_at) AS ts, v.guild_id, g.guild_name, v.user_id, v.username, "
        "v.avatar_url, UNIX_TIMESTAMP(v.account_created) AS account_ts, v.method, v.outcome, v.ip, v.country, "
        "v.user_agent, v.score, v.reasons, v.handled_by, v.device_id, v.ip_type, v.isp, v.asn, "
        "IF(v.ip IS NULL, 0, (SELECT COUNT(DISTINCT v2.user_id) FROM verification_log v2 "
        "   WHERE v2.ip = v.ip AND v2.user_id != v.user_id)) AS shared, "
        "IF(v.device_id IS NULL, 0, (SELECT COUNT(DISTINCT v3.user_id) FROM verification_log v3 "
        "   WHERE v3.device_id = v.device_id AND v3.user_id != v.user_id)) AS shared_device "
        "FROM verification_log v LEFT JOIN guilds g ON g.guild_id = v.guild_id "
        + ("WHERE " + " AND ".join(where) if where else "") + " ORDER BY v.id DESC LIMIT 50")
    rows = await db.fetchall(sql, *args)
    for r in rows:
        for k in ("guild_id", "user_id", "handled_by"):
            r[k] = str(r[k]) if r[k] else None
        for k in ("ts", "account_ts"):
            r[k] = int(r[k]) if r[k] is not None else None
        r["shared"] = int(r["shared"] or 0)
        r["shared_device"] = int(r["shared_device"] or 0)
        r["reasons"] = json.loads(r["reasons"]) if r["reasons"] else []
    day = await db.fetchone(
        "SELECT COUNT(*) AS total, SUM(outcome = 'verified') AS verified, SUM(outcome IN ('review','blocked')) AS stopped, "
        "COUNT(DISTINCT ip) AS ips FROM verification_log WHERE created_at > NOW() - INTERVAL 1 DAY")
    return web.json_response({
        "rows": rows, "more": len(rows) == 50, "retention_days": config.IP_RETENTION_DAYS,
        "day": {k: int(day[k] or 0) for k in ("total", "verified", "stopped", "ips")},
    })


def _ids(rows: list[dict], *keys):
    for r in rows:
        for k in keys:
            if r.get(k) is not None:
                r[k] = str(r[k])
        for k in ("ts", "account_ts"):
            if r.get(k) is not None:
                r[k] = int(r[k])
    return rows


async def api_staff_user(request: web.Request):
    """Everything known about one account: verifications, linked accounts, fingerprint and history."""
    need_bot_staff(request)
    uid = request.match_info["uid"]
    if not uid.isdigit():
        raise web.HTTPBadRequest(text="Invalid user ID")
    uid = int(uid)
    checks = _ids(await db.fetchall(
        "SELECT v.id, UNIX_TIMESTAMP(v.created_at) AS ts, v.guild_id, g.guild_name, v.method, v.outcome, v.ip, "
        "v.country, v.ip_type, v.isp, v.asn, v.user_agent, v.device_id, v.fp_hash, v.score, v.reasons, "
        "v.username, v.avatar_url, UNIX_TIMESTAMP(v.account_created) AS account_ts, v.email_hash, v.geo, v.ip_tz "
        "FROM verification_log v LEFT JOIN guilds g ON g.guild_id = v.guild_id "
        "WHERE v.user_id = %s ORDER BY v.id DESC LIMIT 100", uid), "guild_id")
    for c in checks:
        c["reasons"] = json.loads(c["reasons"]) if c["reasons"] else []
    devices = {c["device_id"] for c in checks if c["device_id"]}
    fps = {c["fp_hash"] for c in checks if c["fp_hash"]}
    ips = {c["ip"] for c in checks if c["ip"]}
    emails = {c["email_hash"] for c in checks if c["email_hash"]}
    for c in checks:
        c.pop("email_hash", None)  # match key only; never sent to the browser

    linked: dict[str, dict] = {}

    async def link(col: str, values: set, via: str):
        if not values:
            return
        marks = ", ".join(["%s"] * len(values))
        for r in await db.fetchall(
                f"SELECT user_id, MAX(username) AS username, MAX(avatar_url) AS avatar_url, "
                f"UNIX_TIMESTAMP(MAX(created_at)) AS ts, COUNT(*) AS n FROM verification_log "
                f"WHERE {col} IN ({marks}) AND user_id != %s GROUP BY user_id LIMIT 50", *values, uid):
            entry = linked.setdefault(str(r["user_id"]), {
                "user_id": str(r["user_id"]), "username": r["username"], "avatar_url": r["avatar_url"],
                "ts": int(r["ts"] or 0), "via": []})
            entry["via"].append(via)
    await link("device_id", devices, "device")
    await link("email_hash", emails, "email")
    await link("fp_hash", fps, "fingerprint")
    await link("ip", ips, "ip")
    if linked:
        marks = ", ".join(["%s"] * len(linked))
        for b in await db.fetchall(f"SELECT user_id, COUNT(*) AS n FROM banned_users WHERE user_id IN ({marks}) "
                                   "GROUP BY user_id", *linked.keys()):
            linked[str(b["user_id"])]["bans"] = int(b["n"])
    order = {"device": 0, "email": 1, "fingerprint": 2, "ip": 3}
    linked_list = sorted(linked.values(), key=lambda x: (min(order[v] for v in x["via"]), -x["ts"]))

    fp_row = await db.fetchone("SELECT fp_json FROM verification_log WHERE user_id = %s AND fp_json IS NOT NULL "
                               "ORDER BY id DESC LIMIT 1", uid)
    fp = json.loads(fp_row["fp_json"]) if fp_row else None
    acc_row = await db.fetchone("SELECT account_json FROM verification_log WHERE user_id = %s AND account_json IS NOT NULL "
                                "ORDER BY id DESC LIMIT 1", uid)
    account = json.loads(acc_row["account_json"]) if acc_row else None
    events = _ids(await db.fetchall(
        "SELECT e.kind, e.detail, UNIX_TIMESTAMP(e.created_at) AS ts, e.guild_id, g.guild_name "
        "FROM member_events e LEFT JOIN guilds g ON g.guild_id = e.guild_id "
        "WHERE e.user_id = %s ORDER BY e.id DESC LIMIT 100", uid), "guild_id")
    for e in events:
        e["detail"] = json.loads(e["detail"]) if e["detail"] else {}
    bans = _ids(await db.fetchall(
        "SELECT b.guild_id, g.guild_name, b.reason FROM banned_users b LEFT JOIN guilds g ON g.guild_id = b.guild_id "
        "WHERE b.user_id = %s", uid), "guild_id")
    first = checks[0] if checks else {}
    return web.json_response({
        "user_id": str(uid), "username": first.get("username"), "avatar_url": first.get("avatar_url"),
        "account_ts": first.get("account_ts"), "checks": checks, "linked": linked_list, "fingerprint": fp,
        "account": account, "events": events, "bans": bans, "devices": len(devices), "ips": len(ips),
    })


# ─── Tickets inbox (staff) ──────────────────────────────────────────────────
def _j(row: dict | None) -> dict | None:
    """Make a DB row JSON-safe: datetimes to unix time, Discord IDs to strings."""
    if row is None:
        return None
    out = {}
    for k, v in row.items():
        if isinstance(v, datetime):
            out[k] = int(v.timestamp())
        elif isinstance(v, Decimal):
            out[k] = float(v)
        elif isinstance(v, int) and not isinstance(v, bool) and v > 2**53:
            out[k] = str(v)
        else:
            out[k] = v
    return out


def _msg(m: dict) -> dict:
    return {"id": m["id"], "author": m["author_name"], "author_id": str(m["author_id"]), "avatar": m["author_avatar"],
            "staff": bool(m["is_staff"]), "content": m["content"], "ts": int(m["sent_at"].timestamp())}


async def _guild_ticket(request: web.Request, gid: int) -> dict:
    ticket = await db.get_ticket(int(request.match_info["ticket_id"]))
    if not ticket or ticket["guild_id"] != gid:
        raise web.HTTPNotFound(text="Ticket not found.")
    return ticket


async def api_summary(request: web.Request):
    """What the server page needs for anyone who can open it, admin or ticket staff."""
    gid, access = await need_staff(request)
    meta = next((g for g in await internal(request.app, "GET", "/guilds") if g["id"] == str(gid)), None)
    if not meta:
        raise web.HTTPNotFound(text="The bot isn't in that server.")
    s = await db.get_guild(gid) or {}
    return web.json_response({"meta": meta, "admin": access["admin"], "perms": access.get("perms", {}),
                              "ticket_mode": s.get("ticket_mode") or "discord", "plan": await plan_json(gid),
                              "me": str(request["user"]["user_id"])})


async def api_tickets(request: web.Request):
    gid, _ = await need_staff(request)
    await need_feature(gid, "tickets")
    me = request["user"]["user_id"]
    status = request.query.get("status", "active")
    q = request.query.get("q", "").strip()[:100]
    page_n = int(request.query["page"]) if request.query.get("page", "").isdigit() else 0
    where, args = ["t.guild_id = %s"], [gid]
    if status == "active":
        where.append("t.status != 'closed'")
    elif status == "mine":
        where.append("t.status != 'closed' AND t.assigned_to = %s"); args.append(me)
    elif status in ("open", "pending", "closed"):
        where.append("t.status = %s"); args.append(status)
    if q:
        num = int(q.lstrip("#")) if q.lstrip("#").isdigit() else -1
        where.append("(t.subject LIKE %s OR t.ticket_number = %s OR t.creator_id = %s OR cm.username LIKE %s)")
        args += [f"%{q}%", num, num, f"%{q}%"]
    rows = await db.fetchall(
        "SELECT t.id, t.ticket_number, t.subject, t.status, t.priority, t.channel_id, t.creator_id, t.assigned_to, "
        "t.rating, t.created_at, t.updated_at, c.name AS category_name, c.emoji AS category_emoji, "
        "cm.username AS creator_username, am.username AS assigned_name, "
        "(SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id = t.id) AS message_count, "
        "(SELECT m.author_avatar FROM ticket_messages m WHERE m.ticket_id = t.id AND m.author_id = t.creator_id "
        " ORDER BY m.id LIMIT 1) AS creator_avatar, "
        "(SELECT m.author_name FROM ticket_messages m WHERE m.ticket_id = t.id AND m.author_id = t.creator_id "
        " ORDER BY m.id LIMIT 1) AS creator_name, "
        "(SELECT m.content FROM ticket_messages m WHERE m.ticket_id = t.id ORDER BY m.id DESC LIMIT 1) AS last_message "
        "FROM tickets t LEFT JOIN ticket_categories c ON c.id = t.category_id "
        "LEFT JOIN members cm ON cm.user_id = t.creator_id AND cm.guild_id = t.guild_id "
        "LEFT JOIN members am ON am.user_id = t.assigned_to AND am.guild_id = t.guild_id "
        f"WHERE {' AND '.join(where)} "
        "ORDER BY t.status = 'closed', t.status = 'pending', FIELD(t.priority, 'urgent', 'high', 'normal', 'low'), "
        "t.updated_at DESC LIMIT 31 OFFSET %s", *args, page_n * 30)
    counts = await db.fetchone(
        "SELECT SUM(status = 'open') AS open, SUM(status = 'pending') AS pending, SUM(status = 'closed') AS closed, "
        "SUM(status != 'closed' AND assigned_to = %s) AS mine, AVG(rating) AS rating, COUNT(rating) AS ratings, "
        "SUM(status = 'closed' AND closed_at > NOW() - INTERVAL 7 DAY) AS closed_week "
        "FROM tickets WHERE guild_id = %s", me, gid)
    for r in rows:
        r["last_message"] = (r["last_message"] or "")[:160]
    return web.json_response({"tickets": [_j(r) for r in rows[:30]], "more": len(rows) > 30,
                              "counts": {k: (float(v) if k == "rating" and v is not None else int(v or 0))
                                         for k, v in counts.items()}})


async def api_ticket(request: web.Request):
    gid, _ = await need_staff(request)
    await need_feature(gid, "tickets")
    t = await _guild_ticket(request, gid)
    messages = await db.get_ticket_messages(t["id"])
    notes = await db.get_notes(t["id"])
    member_row = await db.get_member(t["creator_id"], gid)
    history = await db.fetchall(
        "SELECT id, ticket_number, subject, status, created_at FROM tickets WHERE guild_id = %s AND creator_id = %s "
        "AND id != %s ORDER BY created_at DESC LIMIT 10", gid, t["creator_id"], t["id"])
    creator = await internal(request.app, "GET", f"/guilds/{gid}/members/{t['creator_id']}")
    assigned = None
    if t["assigned_to"]:
        found = await internal(request.app, "POST", f"/guilds/{gid}/members/lookup", {"ids": [str(t["assigned_to"])]})
        a = await db.get_member(t["assigned_to"], gid)
        assigned = found.get(str(t["assigned_to"])) or {"name": a["username"] if a else str(t["assigned_to"])}
    return web.json_response({
        "ticket": _j(t), "messages": [_msg(m) for m in messages], "notes": [_j(n) for n in notes],
        "creator": creator, "assigned": assigned, "history": [_j(h) for h in history],
        "member": _j({k: member_row[k] for k in ("is_verified", "total_warnings")}) if member_row else None,
        "me": str(request["user"]["user_id"]), "fivem": await _fivem_of(gid, t["creator_id"]),
    })


async def api_ticket_messages(request: web.Request):
    gid, _ = await need_staff(request)
    await need_feature(gid, "tickets")
    t = await _guild_ticket(request, gid)
    after = request.query.get("after", "0")
    rows = await db.get_ticket_messages(t["id"], int(after) if after.isdigit() else 0)
    return web.json_response({"status": t["status"], "messages": [_msg(m) for m in rows]})


async def api_ticket_action(request: web.Request):
    gid, _ = await need_staff(request)
    t = await _guild_ticket(request, gid)
    user = request["user"]
    action = request.match_info["action"]
    body = await request.json()
    if action in ("note", "unclaim"):
        await need_feature(gid, "tickets")
    if action == "note":
        text = str(body.get("content") or "").strip()[:2000]
        if not text:
            raise web.HTTPBadRequest(text="Write a note first.")
        await db.add_note(t["id"], user["user_id"], user["username"], text)
        return web.json_response({"ok": True, "notes": [_j(n) for n in await db.get_notes(t["id"])]})
    if action == "unclaim":
        await db.update_ticket(t["id"], assigned_to=None)
        return web.json_response({"ok": True})
    if action not in ("reply", "claim", "priority", "close"):
        raise web.HTTPBadRequest(text="Unknown action")
    await internal(request.app, "POST", f"/guilds/{gid}/tickets/{t['id']}/{action}", {
        "user_id": user["user_id"], "name": user["username"], "avatar": user["avatar"],
        "content": body.get("content"), "level": body.get("level"), "reason": body.get("reason")})
    return web.json_response({"ok": True})


async def transcript_page(request: web.Request):
    gid, _ = await need_staff(request)
    await need_feature(gid, "tickets")
    t = await _guild_ticket(request, gid)
    g = await db.get_guild(gid)
    from utils import transcript
    return web.Response(text=transcript.build_html(t, await db.get_ticket_messages(t["id"]),
                                                   (g or {}).get("guild_name") or "Server"),
                        content_type="text/html")


# ─── Members (staff) ────────────────────────────────────────────────────────
async def api_members(request: web.Request):
    gid, _ = await need_staff(request)
    await need_feature(gid, "moderation")
    q = request.query.get("q", "").strip()[:100]
    show = request.query.get("show", "all")
    page_n = int(request.query["page"]) if request.query.get("page", "").isdigit() else 0
    where, args = ["m.guild_id = %s"], [gid]
    if q:
        where.append("(m.username LIKE %s OR m.user_id = %s)")
        args += [f"%{q}%", int(q) if q.isdigit() else -1]
    if show == "warned":
        where.append("m.total_warnings > 0")
    elif show == "unverified":
        where.append("m.is_verified = 0")
    rows = await db.fetchall(
        "SELECT m.user_id, m.username, m.is_verified, m.total_warnings, m.joined_at, "
        "(SELECT COUNT(*) FROM tickets t WHERE t.guild_id = m.guild_id AND t.creator_id = m.user_id) AS ticket_count "
        f"FROM members m WHERE {' AND '.join(where)} "
        "ORDER BY m.total_warnings DESC, m.joined_at DESC LIMIT 41 OFFSET %s", *args, page_n * 40)
    rows = rows[:41]
    info = await internal(request.app, "POST", f"/guilds/{gid}/members/lookup",
                          {"ids": [str(r["user_id"]) for r in rows[:40]]})
    out = []
    for r in rows[:40]:
        r = _j(r)
        r.update(info.get(r["user_id"]) or {"in_server": False})
        out.append(r)
    counts = await db.fetchone("SELECT COUNT(*) AS total, SUM(is_verified = 1) AS verified, "
                               "SUM(total_warnings > 0) AS warned FROM members WHERE guild_id = %s", gid)
    return web.json_response({"members": out, "more": len(rows) > 40,
                              "counts": {k: int(v or 0) for k, v in counts.items()}})


async def api_member(request: web.Request):
    gid, access = await need_staff(request)
    await need_feature(gid, "moderation")
    uid = int(request.match_info["user_id"])
    info = await internal(request.app, "GET", f"/guilds/{gid}/members/{uid}")
    row = await db.get_member(uid, gid)
    warnings = await db.fetchall(
        "SELECT w.id, w.reason, w.created_at, w.moderator_id, mm.username AS moderator FROM warnings w "
        "LEFT JOIN members mm ON mm.user_id = w.moderator_id AND mm.guild_id = w.guild_id "
        "WHERE w.user_id = %s AND w.guild_id = %s ORDER BY w.created_at DESC LIMIT 50", uid, gid)
    tickets = await db.fetchall(
        "SELECT id, ticket_number, subject, status, created_at FROM tickets WHERE guild_id = %s AND creator_id = %s "
        "ORDER BY created_at DESC LIMIT 25", gid, uid)
    events = await db.fetchall(
        "SELECT kind, detail, created_at FROM member_events WHERE guild_id = %s AND user_id = %s "
        "ORDER BY id DESC LIMIT 30", gid, uid)
    banned = await db.fetchone("SELECT reason FROM banned_users WHERE guild_id = %s AND user_id = %s", gid, uid)
    for e in events:
        e["detail"] = json.loads(e["detail"]) if e["detail"] else {}
    trust = None
    if await plans.has(gid, "trust"):
        try:
            trust = await internal(request.app, "GET", f"/guilds/{gid}/trust/{uid}")
        except (BotOffline, web.HTTPException):
            trust = None
    return web.json_response({
        "user": info, "row": _j(row), "warnings": [_j(w) for w in warnings], "tickets": [_j(t) for t in tickets],
        "events": [_j(e) for e in events], "banned": banned is not None,
        "ban_reason": banned["reason"] if banned else None, "perms": access.get("perms", {}), "trust": trust,
        "fivem": await _fivem_of(gid, uid),
    })


# ─── Bot profile, trust lookups, raid mode ──────────────────────────────────
async def api_profile(request: web.Request):
    """Novel's name, avatar and bio in this server. The bio always ends with the credit line (utils/profile.py)."""
    gid = await need_admin(request)
    await need_feature(gid, "bot_profile")
    if request.method == "GET":
        return web.json_response(await internal(request.app, "GET", f"/guilds/{gid}/profile"))
    body = await request.json()
    payload = {k: body[k] for k in ("nick", "bio", "avatar", "reset") if k in body}
    payload["actor_id"] = request["user"]["user_id"]
    return web.json_response(await internal(request.app, "POST", f"/guilds/{gid}/profile", payload))


async def api_trust(request: web.Request):
    gid, _ = await need_staff(request)
    await need_feature(gid, "trust")
    return web.json_response(await internal(request.app, "GET", f"/guilds/{gid}/trust/{request.match_info['user_id']}"))


async def api_raid(request: web.Request):
    gid = await need_admin(request)
    await need_feature(gid, "anti_raid")
    body = await request.json()
    return web.json_response(await internal(request.app, "POST", f"/guilds/{gid}/raid",
                                            {"on": bool(body.get("on")), "actor_id": request["user"]["user_id"]}))


async def api_member_action(request: web.Request):
    gid, _ = await need_staff(request)
    body = await request.json()
    result = await internal(request.app, "POST",
                            f"/guilds/{gid}/members/{request.match_info['user_id']}/{request.match_info['action']}",
                            {"actor_id": request["user"]["user_id"], "reason": body.get("reason"),
                             "minutes": body.get("minutes")})
    return web.json_response(result)


# ─── Member support pages ───────────────────────────────────────────────────
async def support_member(request: web.Request) -> tuple[int, dict]:
    """The logged-in user must be in the server to use its support pages."""
    user = need_login(request)
    gid = int(request.match_info["guild_id"])
    try:
        info = await internal(request.app, "GET", f"/guilds/{gid}/members/{user['user_id']}")
    except web.HTTPBadRequest:
        raise web.HTTPNotFound(text="The bot isn't in that server.")
    if not info.get("in_server"):
        raise web.HTTPForbidden(text="You need to be in that server to open tickets there.")
    return gid, user


async def _own_ticket(request: web.Request, gid: int, user: dict) -> dict:
    t = await db.get_ticket(int(request.match_info["ticket_id"]))
    if not t or t["guild_id"] != gid or t["creator_id"] != user["user_id"]:
        raise web.HTTPNotFound(text="Ticket not found.")
    return t


async def my_tickets_page(request: web.Request):
    user = need_login(request)
    rows = await db.fetchall(
        "SELECT t.id, t.guild_id, t.ticket_number, t.subject, t.status, t.channel_id, t.updated_at, g.guild_name, "
        "(SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id = t.id) AS message_count "
        "FROM tickets t LEFT JOIN guilds g ON g.guild_id = t.guild_id WHERE t.creator_id = %s "
        "ORDER BY t.status = 'closed', t.updated_at DESC LIMIT 50", user["user_id"])
    return page(request, "tickets.html", tickets=rows)


async def support_page(request: web.Request):
    gid, user = await support_member(request)
    guild = next((g for g in await internal(request.app, "GET", "/guilds") if g["id"] == str(gid)), {})
    s = await db.get_guild(gid) or {}
    tickets = await db.fetchall(
        "SELECT t.id, t.ticket_number, t.subject, t.status, t.channel_id, t.updated_at, c.name AS category_name, "
        "(SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id = t.id) AS message_count "
        "FROM tickets t LEFT JOIN ticket_categories c ON c.id = t.category_id "
        "WHERE t.guild_id = %s AND t.creator_id = %s ORDER BY t.status = 'closed', t.updated_at DESC LIMIT 50",
        gid, user["user_id"])
    access = await internal(request.app, "POST", "/access", {"user_id": user["user_id"], "guild_ids": [str(gid)]})
    return page(request, "support.html", guild=guild, tickets=tickets, types=await db.get_categories(gid),
                web_mode=s.get("ticket_mode") == "web", staff=bool(access.get(str(gid))),
                locked=not await plans.has(gid, "tickets"))


async def support_ticket_page(request: web.Request):
    gid, user = await support_member(request)
    t = await _own_ticket(request, gid, user)
    guild = next((g for g in await internal(request.app, "GET", "/guilds") if g["id"] == str(gid)), {})
    s = await db.get_guild(gid) or {}
    return page(request, "support_ticket.html", guild=guild, ticket=t, ratings=bool(s.get("ticket_ratings")),
                locked=not await plans.has(gid, "tickets"),
                messages=[_msg(m) for m in await db.get_ticket_messages(t["id"])])


async def api_support_new(request: web.Request):
    gid, user = await support_member(request)
    body = await request.json()
    result = await internal(request.app, "POST", f"/guilds/{gid}/tickets/open", {
        "user_id": user["user_id"], "category_id": body.get("type"),
        "subject": body.get("subject"), "details": body.get("details")})
    return web.json_response({"ok": True, "url": f"/support/{gid}/ticket/{result['ticket_id']}"})


async def api_support_action(request: web.Request):
    gid, user = await support_member(request)
    t = await _own_ticket(request, gid, user)
    action = request.match_info["action"]
    body = await request.json()
    if action == "rate":
        stars = int(body.get("stars") or 0)
        s = await db.get_guild(gid) or {}
        if t["status"] != "closed" or not 1 <= stars <= 5 or not s.get("ticket_ratings"):
            raise web.HTTPBadRequest(text="You can rate a ticket once it's closed.")
        if t["rating"]:
            raise web.HTTPBadRequest(text="You've already rated this ticket.")
        await db.save_review(t["id"], stars, str(body.get("review") or ""), user["username"], user.get("avatar"))
        return web.json_response({"ok": True})
    if action not in ("reply", "close"):
        raise web.HTTPBadRequest(text="Unknown action")
    await internal(request.app, "POST", f"/guilds/{gid}/tickets/{t['id']}/{'member-reply' if action == 'reply' else 'close'}",
                   {"user_id": user["user_id"], "content": body.get("content"), "reason": body.get("reason"),
                    "member": True})
    return web.json_response({"ok": True})


async def api_support_messages(request: web.Request):
    user = need_login(request)
    gid = int(request.match_info["guild_id"])
    t = await _own_ticket(request, gid, user)
    after = request.query.get("after", "0")
    rows = await db.get_ticket_messages(t["id"], int(after) if after.isdigit() else 0)
    return web.json_response({"status": t["status"], "messages": [_msg(m) for m in rows]})


async def api_alts(request: web.Request):
    gid = await need_admin(request)
    await need_feature(gid, "alt_detection")
    return web.json_response(await internal(request.app, "GET", f"/guilds/{gid}/alts"))


async def api_presence(request: web.Request):
    need_login(request)
    if not is_owner(request):
        raise web.HTTPForbidden(text="Owner only")
    if request.method == "GET":
        data = await internal(request.app, "GET", "/presence")
        data["stats"] = await internal(request.app, "GET", "/stats")
        return web.json_response(data)
    return web.json_response(await internal(request.app, "POST", "/presence", await request.json()))


# ─── Subscriptions ──────────────────────────────────────────────────────────
async def pricing_page(request: web.Request):
    tiers = [{"key": k, "name": plans.TIER_NAMES[k], "features": plans.PLAN_FEATURES[k],
              "price": {"basic": config.PRICE_BASIC, "pro": config.PRICE_PRO}[k]} for k in plans.TIERS]
    compare = [(group, [(what, plans.FEATURES.get(key, "pro") if key else "basic") for what, key in rows])
               for group, rows in plans.COMPARE]
    return page(request, "pricing.html", tiers=tiers, compare=compare)


async def api_plan(request: web.Request):
    gid = await need_admin(request)
    return web.json_response(await plan_json(gid, fresh=True))


REDEEM_TRIES: dict[int, list[float]] = {}


async def api_redeem(request: web.Request):
    gid = await need_admin(request)
    uid = request["user"]["user_id"]
    now = time.time()
    tries = [t for t in REDEEM_TRIES.get(uid, []) if now - t < 600]
    if len(tries) >= 8:  # stops key guessing
        raise web.HTTPTooManyRequests(text="Too many tries. Wait a few minutes and try again.")
    REDEEM_TRIES[uid] = tries + [now]
    body = await request.json()
    ok, message = await plans.redeem(gid, str(body.get("code") or ""), uid)
    if not ok:
        raise web.HTTPBadRequest(text=message.replace("`", "").replace("**", ""))
    return web.json_response({"ok": True, "message": message.replace("**", ""), "plan": await plan_json(gid, True)})


def need_owner(request: web.Request) -> dict:
    user = need_login(request)
    if not is_owner(request):
        raise web.HTTPForbidden(text="Owner only")
    return user


def _ts(v) -> int | None:
    return int(v.timestamp()) if isinstance(v, datetime) else None


async def api_bot_subs(request: web.Request):
    """Everything for the owner's Subscriptions panel: active and ended plans, keys and recent changes."""
    need_owner(request)
    try:
        names = {g["id"]: g for g in await internal(request.app, "GET", "/guilds")}
    except BotOffline:
        names = {}
    subs = await db.fetchall(
        "SELECT s.guild_id, s.tier, s.expires_at, s.source, s.note, (s.expires_at IS NULL OR s.expires_at > NOW()) "
        "AS active, g.guild_name FROM subscriptions s LEFT JOIN guilds g ON g.guild_id = s.guild_id "
        "ORDER BY active DESC, s.expires_at IS NULL DESC, s.expires_at DESC LIMIT 300")
    keys = await db.fetchall(
        "SELECT k.code, k.tier, k.days, k.note, k.created_at, k.redeemed_at, k.redeemed_by, k.redeemed_guild, k.revoked, "
        "g.guild_name FROM license_keys k LEFT JOIN guilds g ON g.guild_id = k.redeemed_guild "
        "ORDER BY k.redeemed_at IS NOT NULL, k.revoked, k.created_at DESC LIMIT 300")
    out_subs = []
    for s in subs:
        g = names.get(str(s["guild_id"])) or {}
        out_subs.append({"guild_id": str(s["guild_id"]), "name": g.get("name") or s["guild_name"] or str(s["guild_id"]),
                         "icon": g.get("icon"), "in_server": bool(g), "tier": s["tier"], "source": s["source"],
                         "note": s["note"], "active": bool(s["active"]), "expires": _ts(s["expires_at"])})
    out_keys = [{"code": k["code"], "tier": k["tier"], "days": k["days"], "length": plans.length_text(k["days"]),
                 "note": k["note"], "created": _ts(k["created_at"]), "redeemed": _ts(k["redeemed_at"]),
                 "redeemed_by": str(k["redeemed_by"]) if k["redeemed_by"] else None,
                 "server": k["guild_name"] or (str(k["redeemed_guild"]) if k["redeemed_guild"] else None),
                 "revoked": bool(k["revoked"])} for k in keys]
    guilds = sorted(({"id": g["id"], "name": g["name"]} for g in names.values()), key=lambda g: g["name"].lower())
    return web.json_response({"subs": out_subs, "keys": out_keys, "trial_days": config.TRIAL_DAYS,
                              "tiers": plans.TIER_NAMES, "guilds": guilds})


def _days(body: dict) -> int:
    try:
        days = int(body.get("days"))
    except (TypeError, ValueError):
        raise web.HTTPBadRequest(text="Pick a length")
    if not 0 <= days <= 3650:
        raise web.HTTPBadRequest(text="Length must be 0 (lifetime) to 3650 days")
    return days


async def api_bot_keys(request: web.Request):
    user = need_owner(request)
    body = await request.json()
    if body.get("tier") not in plans.TIERS:
        raise web.HTTPBadRequest(text="Pick a plan")
    count = int(body.get("count") or 1)
    if not 1 <= count <= 50:
        raise web.HTTPBadRequest(text="Make between 1 and 50 keys at a time")
    codes = await plans.create_keys(body["tier"], _days(body), count, user["user_id"], str(body.get("note") or "").strip())
    return web.json_response({"ok": True, "codes": codes})


async def api_bot_key_revoke(request: web.Request):
    need_owner(request)
    code = plans.clean_code(request.match_info["code"])
    n = await db.execute("UPDATE license_keys SET revoked = 1 WHERE code = %s AND redeemed_at IS NULL", code)
    if not n:
        raise web.HTTPBadRequest(text="That key was already used or doesn't exist.")
    return web.json_response({"ok": True})


async def api_bot_grant(request: web.Request):
    user = need_owner(request)
    body = await request.json()
    gid = str(body.get("guild_id") or "").strip()
    if not gid.isdigit():
        raise web.HTTPBadRequest(text="Enter a server ID")
    if body.get("tier") not in plans.TIERS:
        raise web.HTTPBadRequest(text="Pick a plan")
    if not await db.fetchone("SELECT guild_id FROM guilds WHERE guild_id = %s", int(gid)):
        raise web.HTTPBadRequest(text="Novel has never been in that server. Invite it first.")
    st = await plans.grant(int(gid), body["tier"], _days(body), "manual", user["user_id"],
                           str(body.get("note") or "").strip())
    return web.json_response({"ok": True, "label": plans.describe(st)})


async def api_bot_end(request: web.Request):
    user = need_owner(request)
    await plans.end(int(request.match_info["guild_id"]), user["user_id"], "ended from the Bot page")
    return web.json_response({"ok": True})


# ─── FiveM resource (novel_staff) ────────────────────────────────────────────
# The resource reports players, joins, txAdmin actions and anticheat bans; staff see them beside tickets.

RESOURCE_DIR = ROOT / "fivem_resource" / "novel_staff"
_resource_zip: tuple[float, bytes] | None = None


def _resource_zip_bytes() -> bytes:
    """The novel_staff FiveM resource as a zip (a novel_staff/ folder), rebuilt when one of its files changes. It
    holds no keys or IDs: the resource reads those from server.cfg."""
    global _resource_zip
    files = sorted(f for f in RESOURCE_DIR.iterdir() if f.is_file() and f.suffix in (".lua", ".md"))
    stamp = max(f.stat().st_mtime for f in files)
    if not _resource_zip or _resource_zip[0] != stamp:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            for f in files:
                z.write(f, f"novel_staff/{f.name}")
        _resource_zip = (stamp, buf.getvalue())
    return _resource_zip[1]


async def fivem_resource_zip(request: web.Request):
    await need_admin(request)
    return web.Response(body=_resource_zip_bytes(), content_type="application/zip",
                        headers={"Content-Disposition": 'attachment; filename="novel_staff.zip"',
                                 "Cache-Control": "no-store"})


# ─── FiveM Direct Resource API ───────────────────────────────────────────────
# Rate limit bucket: guild_id -> list of timestamps
_FIVEM_RATE: dict[int, list] = {}
_FIVEM_RATE_LIMIT = 120   # max requests per window
_FIVEM_RATE_WINDOW = 60   # seconds
# Online player cache: guild_id -> {ts, players}
_FIVEM_ONLINE: dict[int, dict] = {}


async def _fivem_of(gid: int, uid: int) -> dict | None:
    """The member's FiveM details for staff (utils/fivem_players.py), or None when the server has no resource"""
    data = _FIVEM_ONLINE.get(gid)
    live = data["players"] if data and time.time() - data["ts"] <= 90 else None
    try:
        return await fivem_players.profile(gid, uid, live)
    except Exception:
        log.warning("FiveM details for a member failed", exc_info=True)
        return None

# Resources before v1.4 also ask /poll for kicks, warnings and bans staff issued on the old Staff Management page.
# There are none any more: /poll holds the request for the wait it asks for (so they don't re-ask in a tight loop)
# and answers with nothing.
POLL_WAIT = 20

ALLOWED_EVENT_TYPES = {"ban", "kick", "warn", "unban", "note", "connect", "disconnect"}


async def _fivem_bearer_auth(request: web.Request) -> int | None:
    """Shared Bearer token check for resource endpoints. Returns guild_id or None."""
    gid_str = request.match_info.get("guild_id", "")
    if not gid_str.isdigit():
        return None
    gid = int(gid_str)
    auth = request.headers.get("Authorization", "")
    if not auth.startswith("Bearer "):
        return None
    provided = auth[7:].strip()
    stored = await db.get_fivem_resource_key(gid)
    if not stored or not secrets.compare_digest(provided, stored):
        return None
    return gid


async def api_fivem_setup(request: web.Request):
    """What the dashboard's FiveM section shows: the server.cfg values (the key is made on first use) and whether
    the resource is reporting."""
    gid = await need_admin(request)
    key = await db.get_fivem_resource_key(gid)
    if not key:
        key = secrets.token_urlsafe(40)
        await db.set_fivem_resource_key(gid, key)
    data = _FIVEM_ONLINE.get(gid)
    ts = data["ts"] if data else 0
    players = await db.fetchone("SELECT COUNT(*) AS n FROM fivem_players WHERE guild_id = %s", gid)
    return web.json_response({"key": key, "guild_id": str(gid), "endpoint": f"{config.SITE_URL}/fivem/{gid}/event",
                              "connected": bool(ts) and time.time() - ts <= 90, "last_report": int(ts) or None,
                              "online": len(data["players"]) if data else 0, "players_seen": players["n"] if players else 0})


async def api_fivem_resource_key_regen(request: web.Request):
    """A new resource key: the old one stops working straight away, so server.cfg needs the new one."""
    gid = await need_admin(request)
    await db.set_fivem_resource_key(gid, secrets.token_urlsafe(40))
    return await api_fivem_setup(request)


async def api_fivem_event(request: web.Request):
    """
    Authenticated endpoint for the FiveM resource (no CSRF — server-to-server).
    Security layers:
      1. Bearer token (resource API key from DB)
      2. X-Timestamp header — reject requests >30 s old (replay protection)
      3. In-memory rate limit per guild
    """
    gid_str = request.match_info["guild_id"]
    try:
        gid = int(gid_str)
    except ValueError:
        return web.json_response({"error": "bad guild"}, status=400)

    # ── 1. Bearer auth ────────────────────────────────────────────────────
    auth = request.headers.get("Authorization", "")
    if not auth.startswith("Bearer "):
        return web.json_response({"error": "unauthorized"}, status=401)
    provided = auth[7:].strip()
    stored = await db.get_fivem_resource_key(gid)
    if not stored or not secrets.compare_digest(provided, stored):
        return web.json_response({"error": "unauthorized"}, status=401)

    # ── 2. Timestamp replay protection ───────────────────────────────────
    ts_hdr = request.headers.get("X-Timestamp", "")
    try:
        req_ts = int(ts_hdr)
    except (ValueError, TypeError):
        return web.json_response({"error": "missing timestamp"}, status=400)
    if abs(time.time() - req_ts) > 30:
        return web.json_response({"error": "timestamp out of window"}, status=400)

    # ── 3. Rate limit ────────────────────────────────────────────────────
    now = time.time()
    bucket = _FIVEM_RATE.setdefault(gid, [])
    _FIVEM_RATE[gid] = [t for t in bucket if now - t < _FIVEM_RATE_WINDOW]
    if len(_FIVEM_RATE[gid]) >= _FIVEM_RATE_LIMIT:
        return web.json_response({"error": "rate limited"}, status=429)
    _FIVEM_RATE[gid].append(now)

    # ── 4. Parse body ────────────────────────────────────────────────────
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "invalid json"}, status=400)

    if not isinstance(body, list):
        body = [body]

    added = 0
    for ev in body[:25]:  # max 25 events per request
        etype = str(ev.get("type", "")).lower().strip()
        if etype not in ALLOWED_EVENT_TYPES:
            continue
        tids = ev.get("ids") or []
        if isinstance(tids, list):
            tids = ",".join(str(x) for x in tids[:10])
        staff_name = str(ev.get("admin") or ev.get("staff") or "")[:100] or None
        await db.add_fivem_action(
            gid, etype,
            str(ev.get("player") or ev.get("target") or "Unknown")[:100],
            tids or None,
            staff_name, None,
            str(ev.get("reason") or "")[:500] or None,
            str(ev.get("duration") or "")[:50] or None,
            str(ev.get("server") or "")[:100] or None,
        )
        added += 1

    return web.json_response({"ok": True, "added": added})


async def api_fivem_poll(request: web.Request):
    """Resources before v1.4 asking for website commands: there are none (see POLL_WAIT)."""
    gid = await _fivem_bearer_auth(request)
    if gid is None:
        return web.json_response({"error": "unauthorized"}, status=401)
    try:
        wait = max(0.0, min(float(request.query.get("wait") or 0), POLL_WAIT))
    except ValueError:
        wait = 0.0
    await asyncio.sleep(wait)
    return web.json_response({"commands": []})


async def api_fivem_ack(request: web.Request):
    """Resources before v1.4 confirming a website command. Nothing is sent to them now, so there's nothing to do."""
    if await _fivem_bearer_auth(request) is None:
        return web.json_response({"error": "unauthorized"}, status=401)
    return web.json_response({"ok": True})


async def api_fivem_status(request: web.Request):
    """Resource reports online players every ~30 s."""
    gid = await _fivem_bearer_auth(request)
    if gid is None:
        return web.json_response({"error": "unauthorized"}, status=401)
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "invalid json"}, status=400)
    players = body.get("players") if isinstance(body, dict) else None
    # The resource's JSON encoder writes an empty table as {}, so an empty server arrives as {"players": {}}.
    # It's still a report, so it still counts as connected.
    if not isinstance(players, list):
        players = []
    players = [p for p in players[:300] if isinstance(p, dict)]
    _FIVEM_ONLINE[gid] = {"ts": time.time(), "players": players}
    await fivem_players.status(gid, players)
    return web.json_response({"ok": True})


async def api_fivem_connect(request: web.Request):
    """Resource checks if a connecting player is banned."""
    gid = await _fivem_bearer_auth(request)
    if gid is None:
        return web.json_response({"error": "unauthorized"}, status=401)
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "invalid json"}, status=400)
    identifiers = [str(i)[:200] for i in (body.get("identifiers") or []) if i]
    await fivem_players.connecting(gid, identifiers, body.get("name"))
    return web.json_response({"banned": False})


async def api_fivem_acbans(request: web.Request):
    """The resource reports what the server's anticheats (Electron, WaveShield, Reaper, FiveGuard) know about
    players: bans when they happen, and lookups when players connect. Stored by utils/anticheats.py."""
    gid = await _fivem_bearer_auth(request)
    if gid is None:
        return web.json_response({"error": "unauthorized"}, status=401)
    try:
        req_ts = int(request.headers.get("X-Timestamp", ""))
    except ValueError:
        return web.json_response({"error": "missing timestamp"}, status=400)
    if abs(time.time() - req_ts) > 30:
        return web.json_response({"error": "timestamp out of window"}, status=400)
    now = time.time()
    _FIVEM_RATE[gid] = [t for t in _FIVEM_RATE.get(gid, []) if now - t < _FIVEM_RATE_WINDOW]
    if len(_FIVEM_RATE[gid]) >= _FIVEM_RATE_LIMIT:
        return web.json_response({"error": "rate limited"}, status=429)
    _FIVEM_RATE[gid].append(now)
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "invalid json"}, status=400)
    result = await anticheats.record(gid, body)
    return web.json_response({"ok": True, **result})


# ─── App ────────────────────────────────────────────────────────────────────
async def on_startup(app: web.Application):
    await db.connect()
    app["http"] = aiohttp.ClientSession()


async def on_cleanup(app: web.Application):
    await app["http"].close()
    await db.close()


def make_app() -> web.Application:
    app = web.Application(middlewares=[middleware], client_max_size=12 * 1024 * 1024)  # bot avatars (base64)
    env = aiohttp_jinja2.setup(app, loader=jinja2.FileSystemLoader(HERE / "templates"), autoescape=True)
    env.globals["v"] = StaticVersion()  # cache-buster for static files, changes whenever one of them does
    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)
    gid = "{guild_id:\\d+}"
    tid = "{ticket_id:\\d+}"
    uid = "{user_id:\\d+}"
    app.add_routes([
        web.get("/", landing),
        web.get("/login", login),
        web.post("/login", login),
        web.get("/callback", callback),
        web.get("/logout", logout),
        web.get("/servers", servers_page),
        web.get(f"/servers/{gid}", guild_page),
        web.get("/bot", bot_page),
        web.get(f"/verify/{gid}", verify_page),
        web.get(f"/verify/{gid}/start", verify_start),
        web.post(f"/verify/{gid}/start", verify_start),
        web.get("/staff", staff_page),
        web.get("/api/staff/verifications", api_staff_verifications),
        web.get("/api/staff/user/{uid}", api_staff_user),
        web.get("/api/servers", api_servers),
        web.get(f"/api/servers/{gid}/alts", api_alts),
        web.get(f"/api/servers/{gid}", api_guild),
        web.patch(f"/api/servers/{gid}/settings", api_save_settings),
        web.get(f"/api/servers/{gid}/profile", api_profile),
        web.post(f"/api/servers/{gid}/profile", api_profile),
        web.get(f"/api/servers/{gid}/trust/{uid}", api_trust),
        web.post(f"/api/servers/{gid}/raid", api_raid),
        web.post(f"/api/servers/{gid}/types", api_add_type),
        web.put(f"/api/servers/{gid}/types/{{type_id:\\d+}}", api_update_type),
        web.delete(f"/api/servers/{gid}/types/{{type_id:\\d+}}", api_delete_type),
        web.post(f"/api/servers/{gid}/panels/{{kind:tickets|verify}}", api_panel),
        # Ticket inbox and members (admins and ticket staff)
        web.get(f"/api/servers/{gid}/summary", api_summary),
        web.get(f"/api/servers/{gid}/tickets", api_tickets),
        web.get(f"/api/servers/{gid}/tickets/{tid}", api_ticket),
        web.get(f"/api/servers/{gid}/tickets/{tid}/messages", api_ticket_messages),
        web.post(f"/api/servers/{gid}/tickets/{tid}/{{action}}", api_ticket_action),
        web.get(f"/servers/{gid}/tickets/{tid}/transcript", transcript_page),
        web.get(f"/api/servers/{gid}/members", api_members),
        web.get(f"/api/servers/{gid}/members/{uid}", api_member),
        web.post(f"/api/servers/{gid}/members/{uid}/{{action}}", api_member_action),
        # Member support pages
        web.get("/tickets", my_tickets_page),
        web.get(f"/support/{gid}", support_page),
        web.get(f"/support/{gid}/ticket/{tid}", support_ticket_page),
        web.post(f"/api/support/{gid}/new", api_support_new),
        web.get(f"/api/support/{gid}/ticket/{tid}/messages", api_support_messages),
        web.post(f"/api/support/{gid}/ticket/{tid}/{{action}}", api_support_action),
        web.post(f"/api/reviews/{tid}/hide", api_review_hide),
        web.get("/api/bot/presence", api_presence),
        web.post("/api/bot/presence", api_presence),
        web.get("/pricing", pricing_page),
        web.get(f"/api/servers/{gid}/plan", api_plan),
        web.post(f"/api/servers/{gid}/redeem", api_redeem),
        web.get("/api/bot/subscriptions", api_bot_subs),
        web.post("/api/bot/keys", api_bot_keys),
        web.post("/api/bot/keys/{code}/revoke", api_bot_key_revoke),
        web.post("/api/bot/subscriptions", api_bot_grant),
        web.post(f"/api/bot/subscriptions/{gid}/end", api_bot_end),
        # FiveM resource setup (the dashboard's FiveM section)
        web.get(f"/servers/{gid}/fivem/novel_staff.zip", fivem_resource_zip),
        web.get(f"/api/servers/{gid}/fivem", api_fivem_setup),
        web.post(f"/api/servers/{gid}/fivem/key", api_fivem_resource_key_regen),
        # FiveM resource endpoints (Bearer auth, no CSRF)
        web.post(f"/fivem/{gid}/event", api_fivem_event),
        web.get(f"/fivem/{gid}/poll", api_fivem_poll),
        web.post(f"/fivem/{gid}/ack", api_fivem_ack),
        web.post(f"/fivem/{gid}/status", api_fivem_status),
        web.post(f"/fivem/{gid}/connect", api_fivem_connect),
        web.post(f"/fivem/{gid}/acbans", api_fivem_acbans),
        web.static("/static", HERE / "static"),
    ])
    return app


if __name__ == "__main__":
    os.chdir(ROOT)
    log.info("Settings site on %s (listening %s:%s)", config.SITE_URL, config.SITE_HOST, config.SITE_PORT)
    web.run_app(make_app(), host=config.SITE_HOST, port=config.SITE_PORT, access_log=None, print=None)
