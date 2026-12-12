"""Private JSON API for the settings site. Bound to 127.0.0.1 and protected by INTERNAL_API_KEY."""
import asyncio
import hmac
import json
import re
import time

import discord
from aiohttp import web

import config
from database.db import db
from discord.utils import MISSING

from utils import plans, profile, trust

STARTED = time.time()
PRESENCE_TYPES = {
    "playing": discord.ActivityType.playing,
    "watching": discord.ActivityType.watching,
    "listening": discord.ActivityType.listening,
    "competing": discord.ActivityType.competing,
}
STATUSES = {"online": discord.Status.online, "idle": discord.Status.idle, "dnd": discord.Status.dnd}


@web.middleware
async def auth(request: web.Request, handler):
    key = request.headers.get("X-Internal-Key", "")
    if not hmac.compare_digest(key, config.INTERNAL_API_KEY):
        return web.json_response({"error": "unauthorized"}, status=401)
    try:
        return await handler(request)
    except discord.Forbidden:
        return web.json_response({"error": "The bot is missing Discord permissions for that."}, status=403)
    except discord.HTTPException as e:
        return web.json_response({"error": f"Discord refused that: {e.text or e.status}"}, status=400)


async def locked(guild_id: int, feature: str) -> web.Response | None:
    """A 402 response if the server's plan doesn't include the feature, else None."""
    if await plans.has(guild_id, feature):
        return None
    st = await plans.status(guild_id)
    return web.json_response({"error": plans.lock_message(feature, st).replace("**", ""), "locked": feature}, status=402)


def _guild(request: web.Request) -> discord.Guild:
    guild = request.app["bot"].get_guild(int(request.match_info["guild_id"]))
    if not guild:
        raise web.HTTPNotFound(text="Bot is not in that server")
    return guild


async def apply_presence(bot):
    kind = await db.get_bot_setting("presence_type", "watching")
    text = await db.get_bot_setting("presence_text", "/ticket")
    status = await db.get_bot_setting("presence_status", "online")
    activity = discord.Activity(type=PRESENCE_TYPES.get(kind, discord.ActivityType.watching), name=text) if text else None
    await bot.change_presence(activity=activity, status=STATUSES.get(status, discord.Status.online))


async def list_guilds(request: web.Request):
    bot = request.app["bot"]
    return web.json_response([
        {"id": str(g.id), "name": g.name, "icon": g.icon.url if g.icon else None, "member_count": g.member_count}
        for g in bot.guilds
    ])


async def access(request: web.Request):
    bot = request.app["bot"]
    body = await request.json()
    user_id = int(body["user_id"])
    owner = user_id in config.OWNER_IDS
    tickets = bot.get_cog("Tickets")
    result = {}
    ids = body.get("guild_ids")
    for gid in ids if ids is not None else [str(g.id) for g in bot.guilds]:
        guild = bot.get_guild(int(gid))
        if not guild:
            continue
        member = guild.get_member(user_id)
        if member is None and not owner:
            try:
                member = await guild.fetch_member(user_id)
            except discord.HTTPException:
                continue
        admin = owner or bool(member and member.guild_permissions.manage_guild)
        staff = admin or bool(member and await tickets.is_staff(member))
        if staff:
            p = member.guild_permissions if member else None
            result[str(guild.id)] = {"admin": admin, "staff": staff, "perms": {
                k: bool(owner or (p and (p.administrator or getattr(p, k)))) for k in MEMBER_PERMS}}
    return web.json_response(result)


MEMBER_PERMS = ("manage_roles", "moderate_members", "kick_members", "ban_members")


# ─── Members (used by the website's Members section) ───────────────────────
def _user_json(user: discord.abc.User | None, member: discord.Member | None) -> dict:
    u = member or user
    if u is None:
        return {"in_server": False}
    data = {"id": str(u.id), "name": str(u), "display": u.display_name, "avatar": u.display_avatar.url,
            "bot": u.bot, "created_ts": int(u.created_at.timestamp()), "in_server": member is not None}
    if member:
        data.update(joined_ts=int(member.joined_at.timestamp()) if member.joined_at else None,
                    timed_out=member.is_timed_out(),
                    roles=[{"name": r.name, "color": r.color.value} for r in reversed(member.roles)
                           if not r.is_default()][:12])
    return data


async def member_info(request: web.Request):
    g = _guild(request)
    uid = int(request.match_info["user_id"])
    member = g.get_member(uid)
    if member is None:
        try:
            member = await g.fetch_member(uid)
        except discord.HTTPException:
            member = None
    user = None
    if member is None:
        bot = request.app["bot"]
        try:
            user = bot.get_user(uid) or await bot.fetch_user(uid)
        except discord.HTTPException:
            pass
    return web.json_response(_user_json(user, member))


async def members_lookup(request: web.Request):
    """Names and avatars for many members at once, from the cache only (fast, no API calls)."""
    g = _guild(request)
    body = await request.json()
    out = {}
    for raw in (body.get("ids") or [])[:200]:
        m = g.get_member(int(raw))
        if m:
            out[str(m.id)] = {"name": str(m), "display": m.display_name, "avatar": m.display_avatar.url,
                              "in_server": True, "timed_out": m.is_timed_out()}
    return web.json_response(out)


async def member_action(request: web.Request):
    from cogs.moderation import apply_warn_punishment, can_act, mod_log
    from cogs.verification import grant_verified
    from datetime import timedelta

    g = _guild(request)
    bot = request.app["bot"]
    uid, action = int(request.match_info["user_id"]), request.match_info["action"]
    body = await request.json()
    actor_id = int(body["actor_id"])
    reason = (str(body.get("reason") or "").strip() or None)
    reason = reason[:400] if reason else None
    actor = g.get_member(actor_id)
    owner = actor_id in config.OWNER_IDS
    target = g.get_member(uid)
    need = {"verify": "manage_roles", "unverify": "manage_roles", "warn": "moderate_members",
            "clearwarnings": "moderate_members", "timeout": "moderate_members", "untimeout": "moderate_members",
            "kick": "kick_members", "ban": "ban_members", "unban": "ban_members"}.get(action)
    if not need:
        return web.json_response({"error": "Unknown action"}, status=400)
    if lock := await locked(g.id, "verification" if action in ("verify", "unverify") else "moderation"):
        return lock
    p = actor.guild_permissions if actor else None
    if not (owner or (p and (p.administrator or getattr(p, need)))):
        return web.json_response({"error": "You don't have permission to do that."}, status=403)
    if action in {"warn", "timeout", "kick", "ban"} and target and actor:
        if err := can_act(actor, target):
            return web.json_response({"error": err}, status=400)
    if action in {"verify", "warn", "timeout", "untimeout", "kick"} and not target:
        return web.json_response({"error": "They're not in the server any more."}, status=400)
    moderator = actor or g.me
    by = f"{actor or actor_id} (website)"

    if action == "verify":
        if err := await grant_verified(target):
            return web.json_response({"error": err}, status=400)
        msg = f"Verified {target}"
    elif action == "unverify":
        s = await db.get_guild(g.id)
        role = g.get_role((s or {}).get("verified_role") or 0)
        if target and role and role in target.roles:
            await target.remove_roles(role, reason=f"Unverified by {by}")
        await db.execute("UPDATE members SET is_verified = 0, verified_at = NULL WHERE user_id = %s AND guild_id = %s",
                         uid, g.id)
        msg = "Verification removed"
    elif action == "warn":
        if not reason:
            return web.json_response({"error": "Give a reason for the warning."}, status=400)
        count = await db.add_warning(uid, g.id, actor_id, reason)
        auto = await apply_warn_punishment(target, count)
        await mod_log(g, "Member warned", target, moderator, reason, discord.Color.yellow(),
                      f"Warning #{count}" + (f"\n{auto}" if auto else ""))
        msg = f"Warned {target} (warning #{count})" + (f". {auto}" if auto else "")
    elif action == "clearwarnings":
        await db.clear_warnings(uid, g.id)
        msg = "Warnings cleared"
    elif action == "timeout":
        minutes = max(1, min(40320, int(body.get("minutes") or 60)))
        await target.timeout(timedelta(minutes=minutes), reason=reason or f"By {by}")
        await mod_log(g, "Member timed out", target, moderator, reason, discord.Color.orange(), f"Duration: {minutes} min")
        msg = f"Timed out {target} for {minutes} minutes"
    elif action == "untimeout":
        await target.timeout(None, reason=f"By {by}")
        msg = f"Removed {target}'s timeout"
    elif action == "kick":
        await target.kick(reason=reason or f"By {by}")
        await mod_log(g, "Member kicked", target, moderator, reason, discord.Color.red())
        msg = f"Kicked {target}"
    elif action == "ban":
        user = target or discord.Object(id=uid)
        await g.ban(user, reason=reason or f"By {by}")
        if target:
            await mod_log(g, "Member banned", target, moderator, reason, discord.Color.dark_red())
        msg = "Banned"
    else:  # unban
        try:
            await g.unban(discord.Object(id=uid), reason=reason or f"By {by}")
        except discord.NotFound:
            return web.json_response({"error": "They aren't banned."}, status=400)
        msg = "Unbanned"
    return web.json_response({"ok": True, "message": msg})


# ─── Tickets (used by the website's inbox and member support pages) ────────
_ticket_tasks: set = set()


async def ticket_open(request: web.Request):
    from cogs.tickets import open_error
    g = _guild(request)
    body = await request.json()
    uid = int(body["user_id"])
    member = g.get_member(uid)
    if member is None:
        try:
            member = await g.fetch_member(uid)
        except discord.HTTPException:
            return web.json_response({"error": f"You need to be in {g.name} to open a ticket."}, status=403)
    if lock := await locked(g.id, "tickets"):
        return lock
    settings = await db.get_guild(g.id)
    if not settings or settings.get("ticket_mode") != "web":
        return web.json_response({"error": "This server handles tickets in Discord. Use the ticket panel there."},
                                 status=400)
    if err := await open_error(g.id, uid, settings):
        return web.json_response({"error": re.sub(r"\[(#\d+)\]\([^)]*\)", r"\1", err)}, status=400)
    category = None
    if str(body.get("category_id") or "").isdigit():
        category = await db.get_category(int(body["category_id"]))
        if category and category["guild_id"] != g.id:
            category = None
    subject = str(body.get("subject") or "").strip()[:100]
    if not subject:
        return web.json_response({"error": "Add a subject so staff know what it's about."}, status=400)
    target, err = await request.app["bot"].get_cog("Tickets").open_ticket(
        member, category, subject, str(body.get("details") or "").strip()[:1500])
    if err:
        return web.json_response({"error": err}, status=400)
    return web.json_response({"ok": True, "ticket_id": int(str(target).rstrip("/").rsplit("/", 1)[1])})


async def ticket_action(request: web.Request):
    g = _guild(request)
    bot = request.app["bot"]
    cog = bot.get_cog("Tickets")
    ticket = await db.get_ticket(int(request.match_info["ticket_id"]))
    if not ticket or ticket["guild_id"] != g.id:
        return web.json_response({"error": "Ticket not found."}, status=404)
    if ticket["status"] == "closed":
        return web.json_response({"error": "This ticket is closed."}, status=400)
    action = request.match_info["action"]
    if action != "close" and (lock := await locked(g.id, "tickets")):  # open tickets can always be closed
        return lock
    body = await request.json()
    uid = int(body["user_id"])
    actor = g.get_member(uid)
    if actor is None:
        try:
            actor = bot.get_user(uid) or await bot.fetch_user(uid)
        except discord.HTTPException:
            return web.json_response({"error": "Unknown user"}, status=400)
    content = str(body.get("content") or "").strip()[:4000]

    if action == "reply":
        if not content:
            return web.json_response({"error": "Write a message first."}, status=400)
        try:
            await cog.staff_reply(ticket, uid, str(body.get("name") or actor.display_name)[:100],
                                  body.get("avatar") or actor.display_avatar.url, content)
        except RuntimeError as e:
            return web.json_response({"error": str(e)}, status=400)
    elif action == "member-reply":
        if uid != ticket["creator_id"]:
            return web.json_response({"error": "That's not your ticket."}, status=403)
        if not content:
            return web.json_response({"error": "Write a message first."}, status=400)
        await cog.member_reply(ticket, actor, content)
    elif action == "claim":
        await cog.assign(ticket, actor)
        channel = bot.get_channel(ticket["channel_id"] or 0)
        if channel:
            from utils.ui import notice
            await channel.send(view=notice(f"{actor.mention} claimed this ticket from the website.", "ok", icon="claim"),
                               allowed_mentions=discord.AllowedMentions.none())
    elif action == "priority":
        if body.get("level") not in ("low", "normal", "high", "urgent"):
            return web.json_response({"error": "Pick a priority"}, status=400)
        await cog.set_priority(ticket, body["level"], actor)
    elif action == "close":
        if body.get("member") and uid != ticket["creator_id"]:
            return web.json_response({"error": "That's not your ticket."}, status=403)
        reason = str(body.get("reason") or "").strip()[:300] or None
        task = asyncio.create_task(cog.close_ticket(ticket, actor, reason))  # waits 5s before deleting a channel
        _ticket_tasks.add(task)
        task.add_done_callback(_ticket_tasks.discard)
    else:
        return web.json_response({"error": "Unknown action"}, status=400)
    return web.json_response({"ok": True})


async def guild_meta(request: web.Request):
    g = _guild(request)
    me = g.me
    return web.json_response({
        "id": str(g.id), "name": g.name, "icon": g.icon.url if g.icon else None, "member_count": g.member_count,
        "text_channels": [
            {"id": str(c.id), "name": c.name, "category": c.category.name if c.category else None,
             "can_send": c.permissions_for(me).send_messages}
            for c in g.text_channels
        ],
        "categories": [{"id": str(c.id), "name": c.name} for c in g.categories],
        "roles": [
            {"id": str(r.id), "name": r.name, "color": r.color.value, "managed": r.managed,
             "assignable": r < me.top_role and not r.managed}
            for r in reversed(g.roles) if not r.is_default()
        ],
        "bot_role": me.top_role.name,
        "bot": {"name": me.display_name, "avatar": me.display_avatar.url},
        "raid_until": _raid_until(request.app["bot"], g.id),
    })


def _raid_until(bot, guild_id: int) -> int | None:
    cog = bot.get_cog("Protection")
    return int(cog.raid_until[guild_id]) if cog and cog.raid_active(guild_id) else None


async def _actor(bot, guild: discord.Guild, body: dict) -> discord.abc.User | None:
    uid = int(body.get("actor_id") or 0)
    if not uid:
        return None
    return guild.get_member(uid) or bot.get_user(uid) or await bot.fetch_user(uid)


# ─── Bot profile (name, avatar and bio in one server) ──────────────────────
async def bot_profile(request: web.Request):
    g = _guild(request)
    if lock := await locked(g.id, "bot_profile"):
        return lock
    if request.method == "GET":
        return web.json_response(await profile.get(g))
    body = await request.json()
    actor = await _actor(request.app["bot"], g, body)
    if body.get("reset"):
        return web.json_response(await profile.reset(g, actor=str(actor) if actor else None))
    try:
        avatar = MISSING
        if "avatar" in body:
            avatar = profile.decode_image(body["avatar"]) if body["avatar"] else None
        result = await profile.apply(
            g, nick=body["nick"] if "nick" in body else MISSING, bio=body["bio"] if "bio" in body else MISSING,
            avatar=avatar, actor=str(actor) if actor else None)
    except ValueError as e:
        return web.json_response({"error": str(e)}, status=400)
    return web.json_response(result)


# ─── Trust score and raid mode ─────────────────────────────────────────────
async def trust_lookup(request: web.Request):
    g = _guild(request)
    if lock := await locked(g.id, "trust"):
        return lock
    bot = request.app["bot"]
    uid = int(request.match_info["user_id"])
    try:
        user = g.get_member(uid) or bot.get_user(uid) or await bot.fetch_user(uid)
    except discord.NotFound:
        return web.json_response({"error": "There's no Discord account with that ID."}, status=404)
    result = await trust.score(user, g.id)
    return web.json_response({**result, "name": str(user), "avatar": user.display_avatar.url})


async def raid_mode(request: web.Request):
    g = _guild(request)
    if lock := await locked(g.id, "anti_raid"):
        return lock
    bot = request.app["bot"]
    cog = bot.get_cog("Protection")
    body = await request.json()
    actor = await _actor(bot, g, body)
    if body.get("on"):
        await cog.start_raid(g, by=actor or g.me)
    elif cog.raid_active(g.id):
        await cog.end_raid(g, by=actor or g.me)
    return web.json_response({"raid_until": _raid_until(bot, g.id)})


async def post_ticket_panel(request: web.Request):
    g = _guild(request)
    body = await request.json()
    if lock := await locked(g.id, "tickets"):
        return lock
    channel = g.get_channel(int(body.get("channel_id") or 0))
    if not isinstance(channel, discord.TextChannel):
        return web.json_response({"error": "Pick a text channel"}, status=400)
    await request.app["bot"].get_cog("Tickets").post_panel(channel)
    return web.json_response({"ok": True, "channel": channel.name})


async def post_verify_panel(request: web.Request):
    g = _guild(request)
    if lock := await locked(g.id, "verification"):
        return lock
    settings = await db.get_guild(g.id)
    channel = g.get_channel(settings["verify_channel"] or 0) if settings else None
    if not isinstance(channel, discord.TextChannel):
        return web.json_response({"error": "Set and save a verification channel first"}, status=400)
    await request.app["bot"].get_cog("Verification").post_panel(channel)
    return web.json_response({"ok": True, "channel": channel.name})


async def web_verify(request: web.Request):
    g = _guild(request)
    body = await request.json()
    ip_hash = str(body.get("ip_hash") or "")
    if len(ip_hash) != 64:
        return web.json_response({"error": "bad fingerprint"}, status=400)
    ua_hash = str(body.get("ua_hash") or "")[:64] or None
    net = {"ip": str(body.get("ip") or "")[:45] or None,
           "country": str(body.get("country") or "")[:2].upper() or None,
           "user_agent": str(body.get("user_agent") or "")[:255] or None}
    device, fp_hash, fp = str(body.get("device_id") or ""), str(body.get("fp_hash") or ""), body.get("fp")
    net["device_id"] = device if re.fullmatch(r"[a-f0-9]{32}", device) else None
    net["fp_hash"] = fp_hash if re.fullmatch(r"[a-f0-9]{64}", fp_hash) else None
    net["fp"] = fp if isinstance(fp, dict) and len(json.dumps(fp)) <= 16000 else None
    email_hash, account = str(body.get("email_hash") or ""), body.get("account")
    net["email_hash"] = email_hash if re.fullmatch(r"[a-f0-9]{64}", email_hash) else None
    net["account"] = account if isinstance(account, dict) and len(json.dumps(account)) <= 2000 else None
    outcome, message = await request.app["bot"].get_cog("Verification").web_verify(
        g, int(body["user_id"]), ip_hash, ua_hash, net)
    return web.json_response({"status": outcome, "message": message, "guild": g.name,
                              "icon": g.icon.url if g.icon else None})


async def verify_info(request: web.Request):
    g = _guild(request)
    s = await db.get_guild(g.id)
    return web.json_response({"id": str(g.id), "name": g.name, "icon": g.icon.url if g.icon else None,
                              "member_count": g.member_count, "method": s["verify_method"] if s else None,
                              "configured": bool(s and s["verified_role"])})


async def alt_reports(request: web.Request):
    g = _guild(request)
    rows = await db.fetchall(
        "SELECT id, user_id, username, score, reasons, matched_user_id, status, handled_by, "
        "UNIX_TIMESTAMP(created_at) AS ts FROM alt_reports WHERE guild_id = %s ORDER BY id DESC LIMIT 25", g.id)
    for r in rows:
        r["user_id"] = str(r["user_id"])
        r["matched_user_id"] = str(r["matched_user_id"]) if r["matched_user_id"] else None
        r["handled_by"] = str(r["handled_by"]) if r["handled_by"] else None
        r["ts"] = int(r["ts"])
        member = g.get_member(int(r["user_id"]))
        r["avatar"] = member.display_avatar.url if member else None
        r["in_server"] = member is not None
    return web.json_response(rows)


async def stats(request: web.Request):
    bot = request.app["bot"]
    t = await db.fetchone("SELECT COUNT(*) AS total, SUM(status != 'closed') AS open FROM tickets")
    v = await db.fetchone("SELECT COUNT(*) AS c FROM members WHERE is_verified = 1")
    return web.json_response({
        "guilds": len(bot.guilds),
        "members": sum(g.member_count or 0 for g in bot.guilds),
        "tickets_total": int(t["total"] or 0),
        "tickets_open": int(t["open"] or 0),
        "verified": int(v["c"] or 0),
        "uptime": int(time.time() - STARTED),
        "latency_ms": round(bot.latency * 1000) if bot.latency == bot.latency else None,
        "bot": {"id": str(bot.user.id), "name": bot.user.name, "avatar": bot.user.display_avatar.url},
        # Server names and icons for the reviews on the front page
        "guild_info": {str(g.id): {"name": g.name, "icon": g.icon.url if g.icon else None} for g in bot.guilds},
    })


async def get_presence(request: web.Request):
    return web.json_response({
        "type": await db.get_bot_setting("presence_type", "watching"),
        "text": await db.get_bot_setting("presence_text", "/ticket"),
        "status": await db.get_bot_setting("presence_status", "online"),
    })


async def set_presence(request: web.Request):
    body = await request.json()
    kind, status = body.get("type"), body.get("status")
    text = (body.get("text") or "").strip()[:128]
    if kind not in PRESENCE_TYPES or status not in STATUSES:
        return web.json_response({"error": "Invalid presence"}, status=400)
    await db.set_bot_setting("presence_type", kind)
    await db.set_bot_setting("presence_text", text)
    await db.set_bot_setting("presence_status", status)
    await apply_presence(request.app["bot"])
    return web.json_response({"ok": True})


async def start_internal(bot) -> web.AppRunner:
    app = web.Application(middlewares=[auth], client_max_size=12 * 1024 * 1024)  # avatars come in as base64
    app["bot"] = bot
    gid = "{guild_id:\\d+}"
    app.add_routes([
        web.get("/guilds", list_guilds),
        web.post("/access", access),
        web.get(f"/guilds/{gid}", guild_meta),
        web.post(f"/guilds/{gid}/panel/tickets", post_ticket_panel),
        web.post(f"/guilds/{gid}/panel/verify", post_verify_panel),
        web.post(f"/guilds/{gid}/web-verify", web_verify),
        web.get(f"/guilds/{gid}/verify-info", verify_info),
        web.get(f"/guilds/{gid}/alts", alt_reports),
        web.get(f"/guilds/{gid}/members/{{user_id:\\d+}}", member_info),
        web.post(f"/guilds/{gid}/members/lookup", members_lookup),
        web.post(f"/guilds/{gid}/members/{{user_id:\\d+}}/{{action}}", member_action),
        web.post(f"/guilds/{gid}/tickets/open", ticket_open),
        web.post(f"/guilds/{gid}/tickets/{{ticket_id:\\d+}}/{{action}}", ticket_action),
        web.get(f"/guilds/{gid}/profile", bot_profile),
        web.post(f"/guilds/{gid}/profile", bot_profile),
        web.get(f"/guilds/{gid}/trust/{{user_id:\\d+}}", trust_lookup),
        web.post(f"/guilds/{gid}/raid", raid_mode),
        web.get("/stats", stats),
        web.get("/presence", get_presence),
        web.post("/presence", set_presence),
    ])
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", config.INTERNAL_PORT).start()
    return runner
