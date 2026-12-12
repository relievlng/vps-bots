"""Outside ban lists that feed the trust score.

Each provider looks up one Discord user ID and says whether that account is on its list. Answers are cached in
the external_bans table for CACHE_HOURS, so an account is looked up at most a couple of times a day per list.
A provider can be switched off in .env (see config.py).

Electron and WaveShield (FiveM anticheats) have no web API for their ban lists; their data is only available
through their Lua exports inside a licensed FiveM server, so they can't be a provider here.
"""
import asyncio
import logging

import aiohttp

import config
from database.db import db

log = logging.getLogger("banlists")

CACHE_HOURS = 12
TIMEOUT = aiohttp.ClientTimeout(total=6)
_session: aiohttp.ClientSession | None = None


class Provider:
    key = ""      # stored in external_bans.source
    name = ""     # shown to staff

    def enabled(self) -> bool:
        return False

    async def lookup(self, http: aiohttp.ClientSession, user_id: int) -> tuple[bool, str | None]:
        raise NotImplementedError


class SocialGuard(Provider):
    """api.socialguard.net: an open list of raiders and scammers, free and without a key.
    Answers [] for accounts it doesn't list, else entries with an escalationLevel (1 suspicious - 3 blacklisted)."""
    key = "socialguard"
    name = "SocialGuard"
    URL = "https://api.socialguard.net/api/v3/user/{}"
    LEVELS = {1: "suspicious", 2: "untrusted", 3: "blacklisted"}

    def enabled(self) -> bool:
        return config.SOCIALGUARD

    async def lookup(self, http, user_id):
        async with http.get(self.URL.format(user_id)) as r:
            r.raise_for_status()
            data = await r.json(content_type=None)
        entries = [e for rec in (data or []) for e in (rec.get("entries") or [])]
        if not entries:
            return False, None
        worst = max(entries, key=lambda e: e.get("escalationLevel") or 0)
        level = int(worst.get("escalationLevel") or 0)
        by = ((worst.get("emitter") or {}).get("displayName") or worst.get("emitterId") or "").strip()
        note = (worst.get("escalationNote") or "").strip()
        reason = f"{self.LEVELS.get(level, f'level {level}')}" + (f" by {by}" if by else "") + (f": {note}" if note else "")
        return level >= 2, reason


PROVIDERS: list[Provider] = [SocialGuard()]


def active() -> list[Provider]:
    return [p for p in PROVIDERS if p.enabled()]


async def _http() -> aiohttp.ClientSession:
    global _session
    if _session is None or _session.closed:
        _session = aiohttp.ClientSession(timeout=TIMEOUT, headers={"User-Agent": "NovelBot (trust score)"})
    return _session


async def _one(p: Provider, user_id: int) -> dict | None:
    row = await db.fetchone(
        "SELECT banned, reason FROM external_bans WHERE user_id = %s AND source = %s "
        "AND checked_at > NOW() - INTERVAL %s HOUR", user_id, p.key, CACHE_HOURS)
    if row:
        return {"source": p.key, "name": p.name, "banned": bool(row["banned"]), "reason": row["reason"]}
    try:
        banned, reason = await p.lookup(await _http(), user_id)
    except (aiohttp.ClientError, asyncio.TimeoutError, ValueError, KeyError) as e:
        log.warning("%s lookup failed: %s", p.name, e)
        return None
    reason = (reason or "")[:300] or None
    await db.execute(
        "INSERT INTO external_bans (user_id, source, banned, reason) VALUES (%s, %s, %s, %s) "
        "ON DUPLICATE KEY UPDATE banned = VALUES(banned), reason = VALUES(reason), checked_at = NOW()",
        user_id, p.key, int(banned), reason)
    return {"source": p.key, "name": p.name, "banned": banned, "reason": reason}


async def check(user_id: int) -> list[dict]:
    """[{"source", "name", "banned", "reason"}] for every list that answered."""
    providers = active()
    if not providers:
        return []
    results = await asyncio.gather(*(_one(p, user_id) for p in providers))
    return [r for r in results if r]


async def close():
    if _session and not _session.closed:
        await _session.close()
