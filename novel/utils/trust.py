"""Trust score: 0-100 for an account, from everything Novel knows about it in every server it's in.

Counted (each line of the result says how many points it moved the score):
  - bans in servers that use Novel (only a count; other servers are never named, and a server can opt out of
    sharing its bans with trust_share)
  - FiveM bans Novel has recorded for the account's Discord ID
  - FiveM anticheat bans (Electron AC, WaveShield, Reaper AC, FiveGuard) reported by Novel's FiveM resource
  - warnings, and anti-spam / anti-raid actions Novel took, in any server sharing its data
  - being flagged by alt detection as a likely alt of a banned account
  - account age, no avatar, and Discord's own "likely spammer" flag
  - outside ban lists (utils/banlists.py)
A clean account starts at BASE. The small bonuses (old account, verified) don't apply to accounts with bans or
listings, so an old account can't cancel out a ban. Results are cached for a couple of minutes, so the join log, the on-join check and
staff lookups don't repeat the work.
"""
import logging
import time
from datetime import timedelta

import discord

from database.db import db
from utils import anticheats, banlists

log = logging.getLogger("trust")

BASE = 75
BANDS = [(80, "Trusted", "ok"), (50, "Neutral", "info"), (25, "Risky", "warn"), (0, "Dangerous", "bad")]
CACHE_SECONDS = 120
_cache: dict[tuple[int, int], tuple[float, dict]] = {}


def band(score: int) -> tuple[str, str]:
    for floor, name, level in BANDS:
        if score >= floor:
            return name, level
    return BANDS[-1][1], BANDS[-1][2]


def _shared(alias: str) -> str:
    """SQL: rows from servers that share their data, plus the server asking."""
    return f"({alias}.guild_id = %s OR {alias}.guild_id IN (SELECT guild_id FROM guilds WHERE trust_share = 1))"


def forget(user_id: int):
    for key in [k for k in _cache if k[0] == user_id]:
        _cache.pop(key, None)


async def score(user: discord.abc.User, guild_id: int | None = None, *, external: bool = True) -> dict:
    key = (user.id, guild_id or 0)
    hit = _cache.get(key)
    if hit and time.monotonic() - hit[0] < CACHE_SECONDS:
        return hit[1]

    gid = guild_id or 0
    reasons: list[dict] = []

    serious = False

    def add(points: int, text: str, flag: bool = False):
        nonlocal serious
        if points:
            reasons.append({"points": points, "text": text})
            serious = serious or flag

    # ─── Bans in servers using Novel ───────────────────────────────────────
    bans = await db.fetchall(f"SELECT b.guild_id FROM banned_users b WHERE b.user_id = %s AND {_shared('b')}",
                             user.id, gid)
    here = any(b["guild_id"] == gid for b in bans)
    others = len(bans) - (1 if here else 0)
    if here:
        add(-30, "Banned in this server", True)
    if others:
        first = -15 if here else -30
        add(max(-60, first - 15 * (others - 1)),
            f"Banned in {others} other server{'s' if others != 1 else ''} that use{'s' if others == 1 else ''} Novel",
            True)

    # ─── FiveM bans recorded by Novel ──────────────────────────────────────
    fivem = await db.fetchone(
        f"SELECT COUNT(*) AS n FROM fivem_bans f WHERE f.identifiers REGEXP %s AND {_shared('f')}",
        f"discord:{user.id}([^0-9]|$)", gid)
    if fivem and fivem["n"]:
        n = int(fivem["n"])
        add(max(-30, -15 * n), f"{n} FiveM ban{'s' if n != 1 else ''} on servers that use Novel", True)

    # ─── FiveM anticheat bans ──────────────────────────────────────────────
    try:
        acs = await anticheats.for_user(user.id, gid, _shared("a"))
    except Exception:
        log.exception("Anticheat ban lookup failed")
        acs = []
    room = 60
    for a in acs:
        take = min(30, room)
        room -= take
        add(-take, anticheats.describe(a), True)

    # ─── Warnings and automatic actions ────────────────────────────────────
    warns = await db.fetchone(f"SELECT COUNT(*) AS n FROM warnings w WHERE w.user_id = %s AND {_shared('w')}",
                              user.id, gid)
    if warns and warns["n"]:
        n = int(warns["n"])
        add(max(-15, -3 * n), f"{n} warning{'s' if n != 1 else ''}")
    acts = await db.fetchone(
        f"SELECT COUNT(*) AS n FROM member_events e WHERE e.user_id = %s AND e.kind IN ('spam', 'raid_removed') "
        f"AND {_shared('e')}", user.id, gid)
    if acts and acts["n"]:
        n = int(acts["n"])
        add(max(-20, -10 * n), f"Caught by anti-spam or anti-raid {n} time{'s' if n != 1 else ''}")
    alt = await db.fetchone(
        f"SELECT COUNT(*) AS n FROM alt_reports a WHERE a.user_id = %s AND a.matched_user_id IS NOT NULL "
        f"AND a.status IN ('flagged', 'blocked', 'banned', 'kicked') AND {_shared('a')}", user.id, gid)
    if alt and alt["n"]:
        add(-20, "Flagged as a likely alt of a banned account", True)

    # ─── The account itself ────────────────────────────────────────────────
    age = discord.utils.utcnow() - user.created_at
    if age < timedelta(days=1):
        add(-30, "Account made in the last day")
    elif age < timedelta(days=7):
        add(-20, "Account under a week old")
    elif age < timedelta(days=30):
        add(-10, "Account under a month old")
    elif age >= timedelta(days=3 * 365):
        add(15, "Account over 3 years old")
    elif age >= timedelta(days=365):
        add(10, "Account over a year old")
    if user.avatar is None:
        add(-5, "No profile picture")
    if user.public_flags.spammer:
        add(-40, "Flagged by Discord as a likely spammer", True)
    verified = await db.fetchone("SELECT COUNT(*) AS n FROM members WHERE user_id = %s AND is_verified = 1", user.id)
    if verified and verified["n"] and not bans:
        add(5, "Verified in a server that uses Novel")

    # ─── Outside ban lists ─────────────────────────────────────────────────
    outside = []
    if external:
        try:
            outside = await banlists.check(user.id)
        except Exception:
            log.exception("Outside ban list lookup failed")
        hits = [o for o in outside if o["banned"]]
        if hits:
            add(max(-50, -30 * len(hits)), "On " + ", ".join(o["name"] for o in hits), True)

    if serious:
        reasons = [r for r in reasons if r["points"] < 0]

    value = max(0, min(100, BASE + sum(r["points"] for r in reasons)))
    name, level = band(value)
    result = {"user_id": str(user.id), "score": value, "band": name, "level": level,
              "reasons": sorted(reasons, key=lambda r: r["points"]), "external": outside, "anticheats": acs,
              "bans_here": here, "bans_elsewhere": others}
    _cache[key] = (time.monotonic(), result)
    return result


def summary(t: dict, limit: int = 3) -> str:
    """One line for logs: '42/100 · Risky (Banned in 2 other servers, No profile picture)'."""
    bad = [r["text"] for r in t["reasons"] if r["points"] < 0][:limit]
    return f"{t['score']}/100 · {t['band']}" + (f" ({', '.join(bad)})" if bad else "")


def lines(t: dict) -> str:
    """Every reason with its points, for /trust and alerts."""
    if not t["reasons"]:
        return "Nothing on record. Clean accounts start at 75."
    return "\n".join(f"`{r['points']:+d}` {r['text']}" for r in t["reasons"])
