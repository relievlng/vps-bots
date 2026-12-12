"""FiveM anticheat bans (Electron AC, WaveShield, Reaper AC, FiveGuard).

None of these anticheats has a public API: they only share bans with other resources running on the same FiveM
server. So Novel's FiveM resource (fivem_resource/novel_staff/sv_anticheat.lua) asks whichever of them is running
there, and reports what it finds to POST /fivem/{guild}/acbans on the website, which stores it here. Trust scores
(utils/trust.py) then count those bans for the player's Discord account, under the same sharing rule as other bans:
the server's own bans, plus bans from servers that share theirs (trust_share).

Only bans tied to a Discord account are kept (that's the only thing a trust score can be about), and IP identifiers
are never stored.
"""
import hashlib
import re

from database.db import db

SOURCES = {
    "electron": "Electron AC",
    "waveshield": "WaveShield",
    "reaper": "Reaper AC",
    "fiveguard": "FiveGuard",
}
MAX_PLAYERS = 25          # per report
MAX_BANS = 20             # per player per report
_DISCORD = re.compile(r"^discord:(\d{15,21})$")


def _list(value) -> list:
    """Lua's JSON encoder writes an empty table as {}, so anything that should be a list may arrive as a dict."""
    return value if isinstance(value, list) else []


def _text(value, limit: int) -> str:
    return str(value if value is not None else "").replace("\x00", "").strip()[:limit]


def _ids(raw) -> list[str]:
    """The player's identifiers as given by FiveM, minus IPs."""
    if isinstance(raw, dict):              # some anticheats hand them over as {license = "...", discord = "..."}
        raw = [f"{k}:{v}" if ":" not in str(v) else str(v) for k, v in raw.items()]
    if not isinstance(raw, list):
        return []
    out = []
    for i in raw[:30]:
        i = _text(i, 100)
        if i and ":" in i and not i.lower().startswith("ip:") and i not in out:
            out.append(i)
    return out


def discord_id(ids: list[str]) -> int | None:
    for i in ids:
        m = _DISCORD.match(i)
        if m:
            return int(m.group(1))
    return None


def _ref(source: str, ban: dict, ids: list[str], reason: str) -> str:
    """The anticheat's own ban ID, or a stable stand-in when it doesn't give one."""
    ref = _text(ban.get("id") or ban.get("ban_id") or ban.get("banId"), 100)
    if ref:
        return ref
    return "h:" + hashlib.sha1(f"{source}|{'|'.join(sorted(ids))}|{reason}".encode()).hexdigest()[:40]


async def record(guild_id: int, body: dict) -> dict:
    """Store one report from the FiveM resource.

    body = {"players": [{"name", "ids": [...], "checked": ["electron", ...],
                         "bans": [{"source", "id", "reason", "global"}]}],
            "unbans": [{"source", "id"}]}
    "checked" lists anticheats that were asked about this player just now: their earlier bans for the player that
    weren't reported again are marked lifted. Bans that only arrive as events (no lookup) leave "checked" out.
    "unbans" are lifted by the anticheat's ban ID (WaveShield's unban event doesn't say who it was).
    """
    stored = lifted = skipped = 0
    if not isinstance(body, dict):
        return {"stored": 0, "lifted": 0, "skipped": 0}
    for ban in _list(body.get("unbans"))[:MAX_BANS]:
        source = _text(ban.get("source"), 20).lower() if isinstance(ban, dict) else ""
        ref = _text(ban.get("id"), 100) if source else ""
        if source in SOURCES and ref:
            lifted += await db.execute(
                "UPDATE anticheat_bans SET active = 0 WHERE guild_id = %s AND source = %s AND ban_ref = %s "
                "AND active = 1", guild_id, source, ref) or 0
    for p in _list(body.get("players"))[:MAX_PLAYERS]:
        if not isinstance(p, dict):
            continue
        ids = _ids(p.get("ids"))
        did = discord_id(ids)
        if not did:
            skipped += 1
            continue
        name = _text(p.get("name"), 100) or None
        seen: dict[str, list[str]] = {}
        for ban in _list(p.get("bans"))[:MAX_BANS]:
            if not isinstance(ban, dict):
                continue
            source = _text(ban.get("source"), 20).lower()
            if source not in SOURCES:
                continue
            reason = _text(ban.get("reason"), 500)
            ref = _ref(source, ban, ids, reason)
            seen.setdefault(source, []).append(ref)
            await db.execute(
                "INSERT INTO anticheat_bans (guild_id, source, ban_ref, discord_id, identifiers, player_name, reason, "
                "global_ban, active) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, 1) "
                "ON DUPLICATE KEY UPDATE discord_id = VALUES(discord_id), identifiers = VALUES(identifiers), "
                "player_name = COALESCE(VALUES(player_name), player_name), reason = VALUES(reason), "
                "global_ban = VALUES(global_ban), active = 1, last_seen = NOW()",
                guild_id, source, ref, did, ",".join(ids), name, reason or None, 1 if ban.get("global") else 0)
            stored += 1
        for source in {_text(s, 20).lower() for s in _list(p.get("checked"))[:10]} & SOURCES.keys():
            keep = seen.get(source, [])
            marks = ", ".join(["%s"] * len(keep))
            n = await db.execute(
                "UPDATE anticheat_bans SET active = 0 WHERE guild_id = %s AND source = %s AND discord_id = %s "
                "AND active = 1" + (f" AND ban_ref NOT IN ({marks})" if keep else ""), guild_id, source, did, *keep)
            lifted += n or 0
    return {"stored": stored, "lifted": lifted, "skipped": skipped}


async def for_user(user_id: int, guild_id: int, shared_sql: str) -> list[dict]:
    """Active anticheat bans for a Discord account, one entry per anticheat.

    shared_sql is trust._shared('a'): this server's bans plus those of servers that share theirs. The reason is
    only given for this server's own bans; other servers' bans are just counted."""
    rows = await db.fetchall(
        "SELECT a.source, "
        "  SUM(a.guild_id = %s) AS here, "
        "  COUNT(DISTINCT CASE WHEN a.guild_id != %s THEN a.guild_id END) AS others, "
        "  MAX(a.global_ban) AS global_ban, "
        "  SUBSTRING_INDEX(GROUP_CONCAT(CASE WHEN a.guild_id = %s THEN a.reason END "
        "                  ORDER BY a.last_seen DESC SEPARATOR '\\n'), '\\n', 1) AS reason "
        f"FROM anticheat_bans a WHERE a.discord_id = %s AND a.active = 1 AND {shared_sql} "
        "GROUP BY a.source", guild_id, guild_id, guild_id, user_id, guild_id)
    out = []
    for r in rows:
        if r["source"] not in SOURCES:
            continue
        out.append({"source": r["source"], "name": SOURCES[r["source"]], "here": bool(r["here"]),
                    "others": int(r["others"] or 0), "global": bool(r["global_ban"]),
                    "reason": (r["reason"] or None) if r["here"] else None})
    order = list(SOURCES)
    return sorted(out, key=lambda a: order.index(a["source"]))


def describe(a: dict) -> str:
    """'Banned by Electron AC in this server and 2 other servers that use Novel'."""
    where = []
    if a["here"]:
        where.append("this server")
    if a["others"]:
        where.append(f"{a['others']} other server{'s' if a['others'] != 1 else ''} that use{'s' if a['others'] == 1 else ''} Novel")
    text = f"Banned by {a['name']}"
    if where:
        text += " in " + " and ".join(where)
    if a["global"]:
        text += " (on its global ban list)" if where else ""
    return text
