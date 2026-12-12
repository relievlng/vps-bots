"""Who plays on a server's FiveM server, for staff: name, identifiers (license, Steam, Xbox, Discord...), time played,
first and last seen, bans and in-game staff actions. Shown beside tickets and on member pages, matched to the
Discord account through the player's discord: identifier.

The novel_staff resource reports players when they connect (/fivem/<guild>/connect) and every 30 s while they
play (/fivem/<guild>/status, with their identifiers since v1.3). IP identifiers are never kept.
"""
import json
import logging
import time

from database.db import db

log = logging.getLogger("fivem_players")

# How each kind of identifier is shown, in this order. Anything else is shown by its own prefix.
KINDS = {"license": "License", "license2": "License 2", "discord": "Discord", "steam": "Steam", "xbl": "Xbox",
         "live": "Microsoft", "fivem": "Cfx.re"}
MAX_IDS = 20
_LAST: dict[int, tuple[float, set[str]]] = {}   # guild -> (time of the last status, players in it)


def clean_ids(raw) -> list[str]:
    """The player's identifiers as FiveM gives them, minus IPs, without repeats."""
    if isinstance(raw, dict):                    # Lua's encoder writes an empty table as {}
        raw = list(raw.values())
    out = []
    for i in raw if isinstance(raw, list) else []:
        i = str(i or "").strip()[:120]
        if ":" in i and not i.startswith("ip:") and i not in out:
            out.append(i)
    return out[:MAX_IDS]


def key_of(ids: list[str]) -> str | None:
    """The identifier a player is stored under: their Rockstar license when they have one."""
    for kind in ("license", "license2", "fivem", "steam", "discord"):
        for i in ids:
            if i.startswith(kind + ":"):
                return i
    return ids[0] if ids else None


def discord_of(ids: list[str]) -> int | None:
    for i in ids:
        if i.startswith("discord:") and i[8:].isdigit():
            return int(i[8:])
    return None


async def _save(gid: int, ids: list[str], name: str | None, join: bool):
    key = key_of(ids)
    if not key:
        return
    old = await db.fetchone("SELECT identifiers FROM fivem_players WHERE guild_id = %s AND license = %s", gid, key)
    merged = ids + [i for i in (json.loads(old["identifiers"]) if old and old["identifiers"] else []) if i not in ids]
    await db.execute(
        "INSERT INTO fivem_players (guild_id, license, discord_id, name, identifiers, joins) "
        "VALUES (%s, %s, %s, %s, %s, %s) ON DUPLICATE KEY UPDATE "
        "discord_id = COALESCE(VALUES(discord_id), discord_id), name = COALESCE(VALUES(name), name), "
        "identifiers = VALUES(identifiers), last_seen = NOW(), joins = joins + VALUES(joins)",
        gid, key[:80], discord_of(merged), (name or "")[:100] or None, json.dumps(merged[:MAX_IDS]), 1 if join else 0)


async def connecting(gid: int, raw_ids, name=None):
    """A player is joining (the resource's ban check)."""
    try:
        ids = clean_ids(raw_ids)
        if ids:
            await _save(gid, ids, str(name) if name else None, True)
    except Exception:
        log.warning("Couldn't record a FiveM player joining", exc_info=True)


async def status(gid: int, players: list[dict]):
    """The 30 s player list: new players are saved, players still on get the time since the last list."""
    try:
        now = time.time()
        prev_ts, prev = _LAST.get(gid, (0.0, set()))
        current: dict[str, tuple[dict, list[str]]] = {}
        for p in players:
            ids = clean_ids(p.get("ids"))
            if ids:
                current[key_of(ids)] = (p, ids)
        _LAST[gid] = (now, set(current))
        stayed = [k for k in current if k in prev]
        gap = now - prev_ts
        if stayed and 0 < gap <= 120:            # a longer gap means the reports stopped: don't guess
            marks = ", ".join(["%s"] * len(stayed))
            await db.execute(f"UPDATE fivem_players SET playtime_s = playtime_s + %s, last_seen = NOW() "
                             f"WHERE guild_id = %s AND license IN ({marks})", int(gap), gid, *stayed)
        for k, (p, ids) in current.items():
            if k not in prev:
                await _save(gid, ids, str(p.get("name") or "") or None, False)
    except Exception:
        log.warning("Couldn't record the FiveM player list", exc_info=True)


def _id_entry(i: str) -> dict:
    kind, _, value = i.partition(":")
    url = None
    if kind == "steam":
        try:
            url = f"https://steamcommunity.com/profiles/{int(value, 16)}"
        except ValueError:
            pass
    elif kind == "discord" and value.isdigit():
        url = f"https://discord.com/users/{value}"
    return {"kind": kind, "label": KINDS.get(kind, kind.capitalize()), "value": i, "url": url}


def _ids_sorted(ids: list[str]) -> list[dict]:
    order = list(KINDS)
    return [_id_entry(i) for i in sorted(ids, key=lambda i: order.index(i.split(":")[0])
                                         if i.split(":")[0] in order else len(order))]


def _iso(v):
    """Unix time, like every other date the website sends its pages"""
    return int(v.timestamp()) if hasattr(v, "timestamp") else v


async def profile(gid: int, uid: int, online: list[dict] | None) -> dict | None:
    """Everything staff should see about this Discord member in game. None when the server hasn't linked the
    novel_staff resource. online is the last player list (None when the server isn't reporting)."""
    if not await db.get_fivem_resource_key(gid):
        return None
    try:
        rows = await db.fetchall(
            "SELECT license, name, identifiers, first_seen, last_seen, playtime_s, joins FROM fivem_players "
            "WHERE guild_id = %s AND discord_id = %s ORDER BY last_seen DESC LIMIT 5", gid, uid)
    except Exception:
        log.warning("FiveM player lookup failed", exc_info=True)
        rows = []
    accounts, every = [], {f"discord:{uid}"}
    for r in rows:
        ids = json.loads(r["identifiers"]) if r["identifiers"] else [r["license"]]
        every.update(ids)
        accounts.append({"name": r["name"], "ids": _ids_sorted(ids), "first_seen": _iso(r["first_seen"]),
                         "last_seen": _iso(r["last_seen"]), "playtime_s": r["playtime_s"], "joins": r["joins"]})

    now_on = None
    names = {a["name"] for a in accounts if a["name"]}
    for p in online or []:
        pids = clean_ids(p.get("ids"))
        # Resources before v1.3 don't send identifiers: then the exact in-game name is all there is
        if (pids and every & set(pids)) or (not pids and "ids" not in p and p.get("name") in names):
            now_on = {"id": p.get("id"), "name": p.get("name"), "ping": p.get("ping")}
            break

    bans = []
    for b in await db.fetchall(
            "SELECT identifiers, player_name, reason, duration, expires_at, banned_by_name, banned_at, is_active "
            "FROM fivem_bans WHERE guild_id = %s ORDER BY banned_at DESC LIMIT 2000", gid):
        stored = {i.strip() for i in (b["identifiers"] or "").split(",") if i.strip()}
        if stored & every:
            expired = b["expires_at"] is not None and b["expires_at"].timestamp() < time.time()
            bans.append({"reason": b["reason"], "by": b["banned_by_name"], "at": _iso(b["banned_at"]),
                         "duration": b["duration"], "expires_at": _iso(b["expires_at"]),
                         "active": bool(b["is_active"]) and not expired, "name": b["player_name"]})

    actions = []
    keys = [i for i in every if i.startswith(("license:", "license2:", "discord:", "steam:"))][:8]
    if keys:
        # target_ids is "id,id,..." from the resource (a JSON list in older rows): narrow it down in SQL, then
        # match whole identifiers here so discord:12 never matches discord:123
        likes = " OR ".join(["target_ids LIKE %s"] * len(keys))
        for a in await db.fetchall(
                f"SELECT action_type, reason, staff_name, duration, created_at, target_ids FROM fivem_actions "
                f"WHERE guild_id = %s AND ({likes}) ORDER BY created_at DESC LIMIT 40",
                gid, *[f"%{k}%" for k in keys]):
            raw = a["target_ids"] or ""
            try:
                ids = set(json.loads(raw)) if raw.startswith("[") else {i.strip() for i in raw.split(",")}
            except ValueError:
                ids = set()
            if ids & every and len(actions) < 8:
                actions.append({"type": a["action_type"], "reason": a["reason"], "by": a["staff_name"],
                                "duration": a["duration"], "at": _iso(a["created_at"])})

    anticheats = []
    try:
        anticheats = [{"source": a["source"], "reason": a["reason"], "at": _iso(a["last_seen"])}
                      for a in await db.fetchall(
                          "SELECT source, reason, last_seen FROM anticheat_bans "
                          "WHERE guild_id = %s AND discord_id = %s AND active = 1", gid, uid)]
    except Exception:
        log.warning("Anticheat lookup for a ticket failed", exc_info=True)

    return {"reporting": online is not None, "online": now_on, "accounts": accounts, "bans": bans,
            "actions": actions, "anticheats": anticheats}
