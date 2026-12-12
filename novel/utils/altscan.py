"""Alt-account risk scoring. Each signal adds points; the server's threshold decides what happens."""
import asyncio
import difflib
import io
import re
from dataclasses import dataclass, field
from datetime import timedelta

import discord
from PIL import Image

from database.db import db

LEET = str.maketrans({"0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", "$": "s", "!": "i", "|": "l"})
NAME_MATCH = 0.85      # similarity ratio to a banned user's name
AVATAR_BANNED = 6      # max differing bits (of 64) for "same picture" as a banned user
AVATAR_MEMBER = 4      # stricter for current members, since popular avatars are shared


@dataclass
class ScanResult:
    score: int = 0
    reasons: list[str] = field(default_factory=list)
    matched_user_id: int | None = None

    def add(self, points: int, reason: str, match: int | None = None):
        self.score = min(100, self.score + points)
        self.reasons.append(f"+{points} {reason}")
        if match and not self.matched_user_id:
            self.matched_user_id = match


def normalize(name: str | None) -> str:
    return re.sub(r"[^a-z]", "", (name or "").lower().translate(LEET))


def dhash(data: bytes) -> int:
    img = Image.open(io.BytesIO(data)).convert("L").resize((9, 8), Image.LANCZOS)
    px = list(img.getdata())
    bits = 0
    for r in range(8):
        for c in range(8):
            bits = (bits << 1) | int(px[r * 9 + c] > px[r * 9 + c + 1])
    return bits


async def hash_asset(asset: discord.Asset | None) -> int | None:
    if asset is None:
        return None
    try:
        data = await asset.with_static_format("png").with_size(64).read()
    except (discord.HTTPException, discord.DiscordException):
        return None
    return await asyncio.to_thread(dhash, data)


async def hash_url(http, url: str) -> int | None:
    try:
        data = await http.get_from_cdn(url)
    except discord.HTTPException:
        return None
    return await asyncio.to_thread(dhash, data)


def _age(delta: timedelta) -> str:
    if delta < timedelta(hours=1):
        return f"{int(delta.total_seconds() // 60)} minutes"
    if delta < timedelta(days=2):
        return f"{int(delta.total_seconds() // 3600)} hours"
    return f"{delta.days} days"


async def scan(member: discord.Member, ip_hash: str | None = None, web: dict | None = None) -> ScanResult:
    r = ScanResult()
    gid = member.guild.id
    now = discord.utils.utcnow()
    age = now - member.created_at

    if age < timedelta(days=1):
        r.add(35, f"Account is only {_age(age)} old")
    elif age < timedelta(days=7):
        r.add(25, f"Account is only {_age(age)} old")
    elif age < timedelta(days=30):
        r.add(10, f"Account is {_age(age)} old")
    if member.joined_at and member.joined_at - member.created_at < timedelta(hours=1):
        r.add(10, "Joined within an hour of creating the account")
    if member.avatar is None:
        r.add(15, "No profile picture")
    if member.public_flags.spammer:
        r.add(50, "Flagged by Discord as a likely spammer")

    # Names similar to banned users
    banned = await db.fetchall(
        "SELECT user_id, username, display_name FROM banned_users WHERE guild_id = %s AND user_id != %s",
        gid, member.id)
    names = {n for n in (normalize(member.name), normalize(member.global_name), normalize(member.nick)) if len(n) >= 3}
    best = None
    for b in banned:
        for bn in {normalize(b["username"]), normalize(b["display_name"])}:
            if len(bn) < 3:
                continue
            for n in names:
                ratio = difflib.SequenceMatcher(None, n, bn).ratio()
                if ratio >= NAME_MATCH and (best is None or ratio > best[0]):
                    best = (ratio, b)
    if best:
        r.add(35, f"Name is {round(best[0] * 100)}% similar to banned user **{best[1]['username']}**",
              best[1]["user_id"])

    # Same profile picture as a banned user or another member
    phash = await hash_asset(member.avatar)
    if phash is not None:
        await db.execute("UPDATE members SET avatar_phash = %s WHERE user_id = %s AND guild_id = %s",
                         phash, member.id, gid)
        hit = await db.fetchone(
            "SELECT user_id, username FROM banned_users WHERE guild_id = %s AND user_id != %s "
            "AND avatar_phash IS NOT NULL AND BIT_COUNT(avatar_phash ^ %s) <= %s LIMIT 1",
            gid, member.id, phash, AVATAR_BANNED)
        if hit:
            r.add(45, f"Profile picture matches banned user **{hit['username']}**", hit["user_id"])
        else:
            twin = await db.fetchone(
                "SELECT user_id FROM members WHERE guild_id = %s AND user_id != %s "
                "AND avatar_phash IS NOT NULL AND BIT_COUNT(avatar_phash ^ %s) <= %s LIMIT 1",
                gid, member.id, phash, AVATAR_MEMBER)
            if twin:
                r.add(20, f"Same profile picture as member <@{twin['user_id']}>", twin["user_id"])

    # Same network, from any server that uses Novel (web verification only)
    if ip_hash:
        m = await linked(member, "verify_fingerprints", "ip_hash", ip_hash)
        _score_links(r, m, "network", banned_here=60, here=40, banned_else=35, elsewhere=15)
    if web:
        await _web_signals(r, member, web)
    return r


@dataclass
class Links:
    banned_here: list[dict] = field(default_factory=list)   # banned in this server
    here: list[dict] = field(default_factory=list)          # in this server now, or verified here before
    banned_else: list[dict] = field(default_factory=list)   # banned in another server that uses Novel
    elsewhere: list[dict] = field(default_factory=list)     # only seen in other servers

    def __bool__(self):
        return bool(self.banned_here or self.here or self.banned_else or self.elsewhere)


async def linked(member: discord.Member, table: str, column: str, value: str, extra: str = "", args: tuple = ()) -> Links:
    """Other accounts that share a device / network / fingerprint / email with this member, across every server.
    An account counts as "here" if it's in this server right now or ever verified here, even if it verified the
    shared thing somewhere else."""
    gid = member.guild.id
    rows = await db.fetchall(f"SELECT DISTINCT user_id FROM {table} WHERE {column} = %s AND user_id != %s {extra} "
                             "LIMIT 50", value, member.id, *args)
    ids = [x["user_id"] for x in rows]
    out = Links()
    if not ids:
        return out
    marks = ", ".join(["%s"] * len(ids))
    bans = await db.fetchall(f"SELECT user_id, guild_id, username FROM banned_users WHERE user_id IN ({marks})", *ids)
    seen = {x["user_id"] for x in await db.fetchall(
        f"SELECT DISTINCT user_id FROM verification_log WHERE guild_id = %s AND user_id IN ({marks})", gid, *ids)}
    names = {x["user_id"]: x["username"] for x in await db.fetchall(
        f"SELECT user_id, username FROM members WHERE guild_id = %s AND user_id IN ({marks})", gid, *ids)}
    for uid in ids:
        ban_here = next((b for b in bans if b["user_id"] == uid and b["guild_id"] == gid), None)
        ban_any = next((b for b in bans if b["user_id"] == uid), None)
        info = {"user_id": uid, "name": (ban_here or {}).get("username") or names.get(uid)}
        if ban_here:
            out.banned_here.append(info)
        elif member.guild.get_member(uid) or uid in seen:
            out.here.append(info)
        elif ban_any:
            out.banned_else.append(info)
        else:
            out.elsewhere.append(info)
    return out


def _score_links(r: ScanResult, m: Links, what: str, *, banned_here: int, here: int, banned_else: int, elsewhere: int):
    """One reason per signal, strongest match first. Accounts outside this server are counted, never named."""
    if m.banned_here and banned_here:
        r.add(banned_here, f"Same {what} as banned user **{m.banned_here[0]['name'] or m.banned_here[0]['user_id']}**",
              m.banned_here[0]["user_id"])
    elif m.here and here:
        others = ", ".join(f"<@{x['user_id']}>" for x in m.here[:3])
        r.add(here, f"Same {what} as {others}" + (f" and {len(m.here) - 3} more" if len(m.here) > 3 else ""),
              m.here[0]["user_id"])
    elif m.banned_else and banned_else:
        r.add(banned_else, f"Same {what} as an account banned in another server")
    elif m.elsewhere and elsewhere:
        r.add(elsewhere, f"Same {what} as {len(m.elsewhere)} account(s) in other servers")


async def _web_signals(r: ScanResult, member: discord.Member, web: dict):
    """Signals from the verify page: device ID, browser fingerprint and IP lookup.
    Reasons are shown to server staff, so they name accounts in this server only and never include an IP."""
    device, fp_hash, fp, intel = web.get("device_id"), web.get("fp_hash"), web.get("fp") or {}, web.get("intel") or {}

    # Same device ID: the same browser on the same computer, whatever server it verified in
    devices = await linked(member, "verification_log", "device_id", device) if device else Links()
    _score_links(r, devices, "device", banned_here=90, here=60, banned_else=60, elsewhere=40)

    if fp_hash:
        # Same machine fingerprint but a different device ID: cleared storage or a fresh browser profile
        prints = await linked(member, "verification_log", "fp_hash", fp_hash,
                              "AND (device_id IS NULL OR device_id != %s)", (device or "",))
        # Accounts already caught by the device match don't count twice
        caught = {x["user_id"] for x in devices.banned_here + devices.here + devices.banned_else + devices.elsewhere}
        for bucket in ("banned_here", "here", "banned_else", "elsewhere"):
            setattr(prints, bucket, [x for x in getattr(prints, bucket) if x["user_id"] not in caught])
        _score_links(r, prints, "browser fingerprint", banned_here=50, here=30, banned_else=30, elsewhere=15)

    # Same email inbox: Discord emails are unique, so a match means dots or a +tag on one Gmail / inbox
    if web.get("email_hash"):
        emails = await linked(member, "verification_log", "email_hash", web["email_hash"])
        _score_links(r, emails, "email inbox", banned_here=90, here=60, banned_else=60, elsewhere=30)

    if fp.get("farbled"):
        r.add(10, "Browser hides its fingerprint (Brave shields or an anti-fingerprinting extension)")

    account = web.get("account") or {}
    if account.get("email_verified") is False:
        r.add(15, "Discord email isn't verified")

    if fp.get("webdriver") or fp.get("headless"):
        r.add(50, "Verified with an automated browser (bot or script)")
    elif web.get("no_js"):
        r.add(10, "Browser checks were blocked")
    else:
        act = fp.get("activity") or {}
        if act and not (act.get("mouse") or act.get("keys") or act.get("touch") or act.get("clicks")):
            r.add(25, "No mouse, keyboard or touch input before verifying (likely a script)")
        elif act.get("ms") is not None and act["ms"] < 700:
            r.add(10, "Verified faster than a person could read the page")

    if intel.get("tor"):
        r.add(40, "Connected through Tor")
    elif intel.get("ip_type") == "vpn" or intel.get("proxy"):
        r.add(25, "Connected through a VPN or proxy" + (f" ({intel['isp']})" if intel.get("isp") else ""))
    elif intel.get("ip_type") == "hosting":
        r.add(20, "Connected from a data center, not a home or mobile network")
    elif tz_mismatch(fp.get("timezone"), intel.get("timezone")):
        # Browser clock set to one part of the world, network in another: usually a VPN the lookup missed
        r.add(20, "Browser time zone doesn't match the network's location (likely a VPN)")
    if (intel.get("risk") or 0) >= 67 and not intel.get("tor"):
        r.add(15, f"IP has a high abuse score ({intel['risk']}/100)")


def tz_mismatch(browser_tz: str | None, ip_tz: str | None) -> bool:
    """True when the browser's time zone and the IP's are in different regions (Europe/... vs America/...)."""
    if not browser_tz or not ip_tz or "/" not in browser_tz or "/" not in ip_tz:
        return False
    return browser_tz.split("/")[0] != ip_tz.split("/")[0]


async def record_ban(guild: discord.Guild, user: discord.abc.User, reason: str | None = None):
    phash = await hash_asset(user.avatar)
    await db.execute(
        "INSERT INTO banned_users (guild_id, user_id, username, display_name, avatar_url, avatar_phash, phash_done, reason) "
        "VALUES (%s, %s, %s, %s, %s, %s, 1, %s) ON DUPLICATE KEY UPDATE username = VALUES(username), "
        "display_name = VALUES(display_name), avatar_url = VALUES(avatar_url), avatar_phash = VALUES(avatar_phash), "
        "phash_done = 1, reason = VALUES(reason)",
        guild.id, user.id, user.name, getattr(user, "global_name", None),
        user.avatar.url if user.avatar else None, phash, reason)
