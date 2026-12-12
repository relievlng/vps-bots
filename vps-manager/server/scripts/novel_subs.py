"""Bridge to Novel's own subscriptions (MariaDB) for the control panel.

Run by the agent inside Novel's folder with Novel's Python, so it uses Novel's .env, database code and plans.py:
the same rules as /subscription and the website's Bot page (time stacking, trials, key format, the log).

Reads one JSON request on stdin, prints "@@RESULT@@{json}" on stdout.
"""
import asyncio
import json
import os
import sys
from datetime import datetime

sys.path.insert(0, os.getcwd())

import config  # noqa: E402  (Novel's config.py, reads Novel's .env)
from database.db import db  # noqa: E402
from utils import plans  # noqa: E402


def ts(v):
    return int(v.timestamp() * 1000) if isinstance(v, datetime) else v


def clean(rows):
    return [{k: (ts(v) if isinstance(v, datetime) else (str(v) if isinstance(v, int) and v > 2**53 else v))
             for k, v in r.items()} for r in rows]


async def overview(_):
    counts = await db.fetchone(
        "SELECT SUM(expires_at IS NULL OR expires_at > NOW()) AS active, "
        "SUM((expires_at IS NULL OR expires_at > NOW()) AND source = 'trial') AS trials, "
        "SUM((expires_at IS NULL OR expires_at > NOW()) AND tier = 'basic' AND source <> 'trial') AS basic, "
        "SUM((expires_at IS NULL OR expires_at > NOW()) AND tier = 'pro' AND source <> 'trial') AS pro, "
        "SUM(expires_at IS NULL) AS lifetime, "
        "SUM(expires_at > NOW() AND expires_at < NOW() + INTERVAL 7 DAY) AS expiring, "
        "SUM(expires_at IS NOT NULL AND expires_at <= NOW()) AS ended FROM subscriptions")
    keys = await db.fetchone(
        "SELECT SUM(redeemed_at IS NULL AND revoked = 0) AS unused, SUM(redeemed_at IS NOT NULL) AS redeemed, "
        "SUM(revoked = 1) AS revoked FROM license_keys")
    return {"subscriptions": {k: int(v or 0) for k, v in (counts or {}).items()},
            "keys": {k: int(v or 0) for k, v in (keys or {}).items()},
            "tiers": plans.TIER_NAMES, "trial_days": config.TRIAL_DAYS}


async def list_subs(req):
    where, args = [], []
    status = req.get("status") or "all"
    if status == "active":
        where.append("(s.expires_at IS NULL OR s.expires_at > NOW())")
    elif status == "ended":
        where.append("s.expires_at IS NOT NULL AND s.expires_at <= NOW()")
    elif status == "trial":
        where.append("s.source = 'trial' AND s.expires_at > NOW()")
    elif status == "expiring":
        where.append("s.expires_at > NOW() AND s.expires_at < NOW() + INTERVAL 7 DAY")
    if req.get("q"):
        where.append("(g.guild_name LIKE %s OR CAST(s.guild_id AS CHAR) LIKE %s)")
        args += [f"%{req['q']}%", f"%{req['q']}%"]
    sql = ("SELECT s.guild_id, g.guild_name, s.tier, s.expires_at, s.source, s.granted_by, s.note, s.created_at, "
           "s.updated_at, (s.expires_at IS NULL OR s.expires_at > NOW()) AS active "
           "FROM subscriptions s LEFT JOIN guilds g ON g.guild_id = s.guild_id")
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY active DESC, s.expires_at IS NULL DESC, s.expires_at DESC LIMIT 500"
    rows = clean(await db.fetchall(sql, *args))
    for r in rows:
        r["guild_id"] = str(r["guild_id"])
        r["active"] = bool(r["active"])
    return {"subscriptions": rows}


async def list_keys(req):
    status = req.get("status") or "unused"
    where = {"unused": "redeemed_at IS NULL AND revoked = 0", "redeemed": "redeemed_at IS NOT NULL",
             "revoked": "revoked = 1"}.get(status, "1=1")
    rows = clean(await db.fetchall(
        "SELECT k.code, k.tier, k.days, k.note, k.created_by, k.created_at, k.redeemed_by, k.redeemed_guild, "
        "k.redeemed_at, k.revoked, g.guild_name AS redeemed_guild_name FROM license_keys k "
        f"LEFT JOIN guilds g ON g.guild_id = k.redeemed_guild WHERE {where} ORDER BY k.created_at DESC LIMIT 500"))
    for r in rows:
        for k in ("created_by", "redeemed_by", "redeemed_guild"):
            r[k] = str(r[k]) if r[k] is not None else None
        r["revoked"] = bool(r["revoked"])
    return {"keys": rows}


async def history(req):
    rows = clean(await db.fetchall(
        "SELECT l.id, l.guild_id, g.guild_name, l.action, l.tier, l.days, l.actor_id, l.detail, l.created_at "
        "FROM subscription_log l LEFT JOIN guilds g ON g.guild_id = l.guild_id ORDER BY l.id DESC LIMIT %s",
        min(int(req.get("limit") or 100), 500)))
    for r in rows:
        r["guild_id"] = str(r["guild_id"]) if r["guild_id"] is not None else None
        r["actor_id"] = str(r["actor_id"]) if r["actor_id"] is not None else None
    return {"log": rows}


async def grant(req):
    st = await plans.grant(int(req["guild_id"]), req["tier"], int(req.get("days") or 0), "manual",
                           int(req["actor"]) if req.get("actor") else None, (req.get("note") or "panel")[:200])
    return {"status": plans.as_json(st)}


async def end(req):
    await plans.end(int(req["guild_id"]), int(req["actor"]) if req.get("actor") else None, req.get("note") or "panel")
    return {"status": plans.as_json(await plans.status(int(req["guild_id"]), fresh=True))}


async def create_keys(req):
    codes = await plans.create_keys(req["tier"], int(req.get("days") or 0), int(req.get("count") or 1),
                                    int(req["actor"]) if req.get("actor") else None, req.get("note"))
    return {"codes": codes}


async def revoke_key(req):
    code = plans.clean_code(req.get("code", ""))
    n = await db.execute("UPDATE license_keys SET revoked = 1 WHERE code = %s AND redeemed_at IS NULL", code)
    return {"revoked": bool(n)}


OPS = {"overview": overview, "list": list_subs, "keys": list_keys, "log": history, "grant": grant, "end": end,
       "create_keys": create_keys, "revoke_key": revoke_key}


async def main():
    req = json.loads(sys.stdin.read() or "{}")
    op = OPS.get(req.get("op"))
    if not op:
        raise ValueError(f"unknown operation {req.get('op')!r}")
    await db.connect()
    try:
        return await op(req)
    finally:
        await db.close()


if __name__ == "__main__":
    try:
        result = {"ok": True, **asyncio.run(main())}
    except Exception as e:  # reported to the panel
        result = {"ok": False, "error": f"{type(e).__name__}: {e}"}
    sys.stdout.write("\n@@RESULT@@" + json.dumps(result, default=str) + "\n")
