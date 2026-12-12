"""Subscriptions: which plan a server is on, license keys, and what each plan unlocks.

Shared by the bot and the website (both talk to the same database). Every server gets a free Pro trial the first
time Novel sees it (TRIAL_DAYS, 0 = no trial). After that a server needs a key redeemed on it, or a grant from
the owner on the website's Bot page.
"""
import logging
import secrets
import time
from datetime import datetime

import config
from database.db import db

log = logging.getLogger("plans")

TIERS = {"basic": 1, "pro": 2}
TIER_NAMES = {"basic": "Basic", "pro": "Pro"}

# feature -> the lowest plan that includes it. Edit this to move features between plans.
FEATURES = {
    "verification": "basic",   # button and captcha verification, verify panel, verified/unverified roles
    "moderation": "basic",     # moderation commands, warnings, member actions on the website, mod log
    "welcome": "basic",        # welcome message and join role
    "security_log": "basic",   # joins, leaves, profile changes, raid alerts
    "tickets": "pro",          # everything ticket related
    "web_verify": "pro",       # verification on the website with network and device checks
    "alt_detection": "pro",    # alt scans, alt reports, /altcheck
    "bot_profile": "basic",    # Novel's own name, avatar and bio in the server
    "anti_spam": "basic",      # message floods, repeated messages, mass mentions, invite and scam links
    "anti_raid": "basic",      # raid mode: remove raid accounts and pause invites
    "trust": "pro",            # trust scores from bans across Novel servers, FiveM bans and outside ban lists
}
FEATURE_NAMES = {
    "verification": "Verification", "moderation": "Moderation", "welcome": "Welcome & join roles",
    "security_log": "Security log", "tickets": "Tickets", "web_verify": "Web verification",
    "alt_detection": "Alt detection", "bot_profile": "Bot profile", "anti_spam": "Anti-spam",
    "anti_raid": "Anti-raid", "trust": "Trust score",
}
# Shown on the pricing page, in plan order
PLAN_FEATURES = {
    "basic": ["Button and captcha verification", "Moderation commands and warnings", "Automatic warn punishments",
              "Welcome messages and join roles", "Security log and raid alerts", "Anti-spam and anti-raid",
              "Custom bot name, avatar and bio", "Web dashboard"],
    "pro": ["Everything in Basic", "Tickets in Discord or on the website", "Transcripts, ratings and reviews",
            "Players' FiveM details beside their tickets", "Web verification", "Alt and ban evasion detection",
            "Trust scores from bans across servers"],
}

# The plans page's comparison table: (group, [(what, feature key)]). The key decides which plan has it
# (FEATURES above); None means every plan has it.
COMPARE = [
    ("Protection", [("Button and captcha verification", "verification"),
                    ("Anti-spam: floods, repeated messages, mass mentions, scam links", "anti_spam"),
                    ("Anti-raid: raid mode removes raid accounts and pauses invites", "anti_raid"),
                    ("Security log: joins, leaves, profile changes, raid alerts", "security_log"),
                    ("Web verification with network, device and email checks", "web_verify"),
                    ("Alt and ban evasion detection", "alt_detection"),
                    ("Trust scores from bans across servers, FiveM bans and anticheats", "trust")]),
    ("Moderation", [("Moderation commands and warnings", "moderation"),
                    ("Automatic timeouts, kicks or bans after warnings", "moderation"),
                    ("Warn, time out, kick and ban from the dashboard", "moderation")]),
    ("Tickets", [("Tickets in Discord channels or on the website", "tickets"),
                 ("Claiming, priorities, staff notes and replies from the web", "tickets"),
                 ("Transcripts, ratings and reviews", "tickets"),
                 ("Players' FiveM details beside their tickets", "tickets")]),
    ("Your server", [("Welcome messages and join roles", "welcome"),
                     ("Novel's own name, avatar and bio in your server", "bot_profile"),
                     ("FiveM resource: links your game server to Novel", None),
                     ("Web dashboard for every setting", None)]),
]

ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # no 0/O/1/I
CACHE_SECONDS = 20
_cache: dict[int, tuple[float, dict]] = {}


def tier_rank(tier: str | None) -> int:
    return TIERS.get(tier or "", 0)


def needed_tier(feature: str) -> str:
    return FEATURES.get(feature, "pro")


def invalidate(guild_id: int | None = None):
    if guild_id is None:
        _cache.clear()
    else:
        _cache.pop(int(guild_id), None)


async def status(guild_id: int, fresh: bool = False) -> dict:
    """{"tier", "active", "expires_at", "lifetime", "source", "trial"}. tier is None when nothing is active."""
    guild_id = int(guild_id)
    hit = _cache.get(guild_id)
    if hit and not fresh and time.monotonic() - hit[0] < CACHE_SECONDS:
        return hit[1]
    row = await db.fetchone(
        "SELECT tier, expires_at, source, (expires_at IS NULL OR expires_at > NOW()) AS active "
        "FROM subscriptions WHERE guild_id = %s", guild_id)
    active = bool(row and row["active"])
    result = {
        "tier": row["tier"] if active else None,
        "last_tier": row["tier"] if row else None,
        "active": active,
        "expires_at": row["expires_at"] if row else None,
        "lifetime": bool(row and row["expires_at"] is None),
        "source": row["source"] if row else None,
        "trial": bool(active and row["source"] == "trial"),
        "ended": bool(row and not active),
    }
    _cache[guild_id] = (time.monotonic(), result)
    return result


async def has(guild_id: int | None, feature: str) -> bool:
    if not guild_id:
        return False
    return tier_rank((await status(guild_id))["tier"]) >= tier_rank(needed_tier(feature))


async def features(guild_id: int) -> dict[str, bool]:
    rank = tier_rank((await status(guild_id))["tier"])
    return {f: rank >= tier_rank(t) for f, t in FEATURES.items()}


def lock_message(feature: str, st: dict) -> str:
    """Why a feature is locked, for members and admins."""
    need = TIER_NAMES[needed_tier(feature)]
    name = FEATURE_NAMES.get(feature, "This feature")
    if st["tier"]:
        return f"**{name}** needs Novel {need}. This server is on {TIER_NAMES[st['tier']]}."
    if st["ended"]:
        return f"This server's Novel {'trial' if st['source'] == 'trial' else 'subscription'} has ended, " \
               f"so **{name}** is locked until it's renewed."
    return f"**{name}** needs a Novel {need} subscription."


def describe(st: dict) -> str:
    if not st["active"]:
        return "No active subscription"
    plan = TIER_NAMES[st["tier"]] + (" trial" if st["trial"] else "")
    if st["lifetime"]:
        return f"{plan}, lifetime"
    return f"{plan} until {st['expires_at']:%d %b %Y %H:%M}"


async def _log(guild_id: int | None, action: str, tier: str | None, days: int | None, actor: int | None,
               detail: str | None = None):
    await db.execute("INSERT INTO subscription_log (guild_id, action, tier, days, actor_id, detail) "
                     "VALUES (%s, %s, %s, %s, %s, %s)", guild_id, action, tier, days, actor, (detail or "")[:200] or None)


# ─── Trials ────────────────────────────────────────────────────────────────
async def start_trial(guild_id: int) -> bool:
    """Give a server its one free trial, the first time Novel sees it. Returns True if one was started."""
    if config.TRIAL_DAYS <= 0:
        return False
    claimed = await db.execute("UPDATE guilds SET trial_used = 1 WHERE guild_id = %s AND trial_used = 0", guild_id)
    if not claimed:
        return False
    existing = await db.fetchone("SELECT guild_id FROM subscriptions WHERE guild_id = %s", guild_id)
    if existing:
        return False
    await db.execute("INSERT INTO subscriptions (guild_id, tier, expires_at, source) "
                     "VALUES (%s, 'pro', NOW() + INTERVAL %s DAY, 'trial')", guild_id, config.TRIAL_DAYS)
    await _log(guild_id, "trial", "pro", config.TRIAL_DAYS, None)
    invalidate(guild_id)
    log.info("Started a %s day Pro trial for %s", config.TRIAL_DAYS, guild_id)
    return True


# ─── Granting ──────────────────────────────────────────────────────────────
async def grant(guild_id: int, tier: str, days: int, source: str, actor: int | None, note: str | None = None) -> dict:
    """Give a server a plan. days = 0 means lifetime. Time is added on top of an unexpired plan of the same tier
    (trial days included); a different plan or an ended one starts from now."""
    if tier not in TIERS:
        raise ValueError("Unknown plan")
    cur = await status(guild_id, fresh=True)
    if days <= 0:
        expires_sql, args = "NULL", ()
    elif cur["active"] and cur["tier"] == tier and not cur["lifetime"]:
        expires_sql, args = "expires_at + INTERVAL %s DAY", (days,)
    else:
        expires_sql, args = "NOW() + INTERVAL %s DAY", (days,)
    await db.execute("INSERT INTO subscriptions (guild_id, tier, expires_at, source) VALUES (%s, %s, NOW(), %s) "
                     "ON DUPLICATE KEY UPDATE guild_id = guild_id", guild_id, tier, source)
    await db.execute(
        f"UPDATE subscriptions SET tier = %s, expires_at = {expires_sql}, source = %s, granted_by = %s, note = %s, "
        "reminded = 0, ended_notice = 0 WHERE guild_id = %s",
        tier, *args, source, actor, (note or "")[:200] or None, guild_id)
    await db.execute("UPDATE guilds SET trial_used = 1 WHERE guild_id = %s", guild_id)  # no trial after a paid plan
    await _log(guild_id, "grant" if source != "key" else "redeem", tier, days, actor, note)
    invalidate(guild_id)
    return await status(guild_id, fresh=True)


async def end(guild_id: int, actor: int | None, note: str | None = None):
    await db.execute("UPDATE subscriptions SET expires_at = NOW(), ended_notice = 1 WHERE guild_id = %s", guild_id)
    await _log(guild_id, "end", None, None, actor, note)
    invalidate(guild_id)


# ─── License keys ──────────────────────────────────────────────────────────
def new_code() -> str:
    return "NOVEL-" + "-".join("".join(secrets.choice(ALPHABET) for _ in range(4)) for _ in range(3))


def clean_code(raw: str) -> str:
    code = "".join(c for c in (raw or "").upper() if c.isalnum())
    if code.startswith("NOVEL"):
        code = code[5:]
    return "NOVEL-" + "-".join(code[i:i + 4] for i in range(0, 12, 4)) if len(code) == 12 else ""


async def create_keys(tier: str, days: int, count: int, actor: int | None, note: str | None = None) -> list[str]:
    if tier not in TIERS:
        raise ValueError("Unknown plan")
    codes = []
    for _ in range(max(1, min(100, count))):
        code = new_code()
        await db.execute("INSERT INTO license_keys (code, tier, days, note, created_by) VALUES (%s, %s, %s, %s, %s)",
                         code, tier, max(0, days), (note or "")[:200] or None, actor)
        codes.append(code)
    await _log(None, "keys", tier, days, actor, f"{len(codes)} key(s)" + (f": {note}" if note else ""))
    return codes


def length_text(days: int) -> str:
    if days <= 0:
        return "lifetime"
    if days % 365 == 0:
        return f"{days // 365} year" + ("s" if days > 365 else "")
    if days % 30 == 0:
        return f"{days // 30} month" + ("s" if days > 30 else "")
    return f"{days} day" + ("s" if days != 1 else "")


async def redeem(guild_id: int, raw_code: str, user_id: int) -> tuple[bool, str]:
    code = clean_code(raw_code)
    if not code:
        return False, "That doesn't look like a Novel key. Keys look like `NOVEL-XXXX-XXXX-XXXX`."
    key = await db.fetchone("SELECT * FROM license_keys WHERE code = %s", code)
    if not key or key["revoked"]:
        return False, "That key doesn't exist or has been cancelled."
    if key["redeemed_at"]:
        return False, "That key has already been used."
    cur = await status(guild_id, fresh=True)
    if cur["active"] and not cur["trial"]:
        if tier_rank(key["tier"]) < tier_rank(cur["tier"]):
            return False, (f"This server already has {TIER_NAMES[cur['tier']]}. This is a {TIER_NAMES[key['tier']]} "
                           "key, so redeem it after the current plan ends, or on another server.")
        if cur["lifetime"] and tier_rank(key["tier"]) <= tier_rank(cur["tier"]):
            return False, "This server already has a lifetime plan, so it doesn't need this key."
    # Claim it first so the same key can't be used twice at once
    claimed = await db.execute(
        "UPDATE license_keys SET redeemed_by = %s, redeemed_guild = %s, redeemed_at = NOW() "
        "WHERE code = %s AND redeemed_at IS NULL AND revoked = 0", user_id, guild_id, code)
    if not claimed:
        return False, "That key has already been used."
    st = await grant(guild_id, key["tier"], key["days"], "key", user_id, code)
    return True, f"Key redeemed: {TIER_NAMES[key['tier']]}, {length_text(key['days'])}. Now: {describe(st)}."


def as_json(st: dict) -> dict:
    exp = st.get("expires_at")
    return {**st, "expires_at": int(exp.timestamp()) if isinstance(exp, datetime) else None,
            "label": describe(st), "tier_name": TIER_NAMES.get(st["tier"] or "")}
