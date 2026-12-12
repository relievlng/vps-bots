import asyncio
import json
import logging
import random
import re
import time

import discord
from discord import app_commands, ui
from discord.ext import commands, tasks

import config
from database.db import db
from utils import altscan, plans
from utils.gate import allowed
from utils import icons
from utils import ipintel
from utils.guildsettings import color, render
from utils.ui import card, link, notice, row

log = logging.getLogger("verification")

CAPTCHA_TTL = 300
CAPTCHA_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # no 0/O/1/I confusion
ACTION_STATUS = {"flag": "flagged", "review": "pending", "block": "blocked"}
STATUS_STYLE = {
    "joined": ("Suspicious account joined", discord.Color.yellow()),
    "flagged": ("Possible alt verified", discord.Color.gold()),
    "pending": ("Verification held for review", discord.Color.orange()),
    "blocked": ("Verification blocked", discord.Color.red()),
    "approved": ("Approved", discord.Color.green()),
    "kicked": ("Kicked", discord.Color.dark_grey()),
    "banned": ("Banned", discord.Color.dark_red()),
}

# (guild_id, user_id) -> (code, expires_at)
_pending: dict[tuple[int, int], tuple[str, float]] = {}


OUTCOME_KIND = {"verified": "ok", "already": "info", "review": "warn", "blocked": "bad", "error": "bad"}


# ─── Granting ───────────────────────────────────────────────────────────────
async def grant_verified(member: discord.Member) -> str | None:
    """Give the verified role; returns an error message or None on success."""
    settings = await db.get_guild(member.guild.id)
    role = member.guild.get_role(settings["verified_role"]) if settings and settings["verified_role"] else None
    if not role:
        return "Verification isn't set up on this server yet. Ask an admin to configure it."
    try:
        await member.add_roles(role, reason="Verified")
        unverified = member.guild.get_role(settings["unverified_role"] or 0)
        if unverified and unverified in member.roles:
            await member.remove_roles(unverified, reason="Verified")
    except discord.Forbidden:
        return "I can't assign the verified role. My role needs to be above it."
    await db.set_verified(member.id, member.guild.id, str(member))
    await log_verification(member, settings)
    return None


async def log_verification(member: discord.Member, settings: dict):
    channel = member.guild.get_channel(settings["mod_log_channel"] or 0)
    if not channel:
        return
    age_days = (discord.utils.utcnow() - member.created_at).days
    view = card("Member verified", f"{member.mention} · `{member.id}`",
                thumbnail=member.display_avatar.url,
                color=discord.Color.green() if age_days >= 7 else discord.Color.orange(),
                fields=[("Account age", f"{age_days} days"),
                        ("Created", discord.utils.format_dt(member.created_at, "R"))])
    try:
        await channel.send(view=view, allowed_mentions=discord.AllowedMentions.none())
    except discord.HTTPException:
        pass


async def log_attempt(member: discord.abc.User, guild_id: int, method: str, outcome: str,
                      net: dict | None = None, scan: "altscan.ScanResult | None" = None, handled_by: int | None = None):
    """Record a verification in the staff-only log. Never posted to Discord. IPs are for bot staff only."""
    net = net or {}
    intel = net.get("intel") or {}
    try:
        await db.execute(
            "INSERT INTO verification_log (guild_id, user_id, username, avatar_url, account_created, method, outcome, "
            "ip, country, user_agent, ip_hash, score, reasons, handled_by, device_id, fp_hash, fp_json, "
            "ip_type, isp, asn, email_hash, account_json, geo, ip_tz) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
            guild_id, member.id, str(member), member.display_avatar.url[:255],
            member.created_at.replace(tzinfo=None), method, outcome,
            net.get("ip"), net.get("country") or intel.get("country"),
            (net.get("user_agent") or "")[:255] or None, net.get("ip_hash"),
            scan.score if scan else None, json.dumps(scan.reasons) if scan else None, handled_by,
            net.get("device_id"), net.get("fp_hash"), json.dumps(net["fp"]) if net.get("fp") else None,
            "tor" if intel.get("tor") else intel.get("ip_type"), intel.get("isp"), intel.get("asn"),
            net.get("email_hash"), json.dumps(net["account"]) if net.get("account") else None,
            ipintel.place(intel), intel.get("timezone"))
    except Exception:  # logging must never break verification
        log.exception("Could not write verification log")


async def attempt(member: discord.Member, method: str, net: dict | None = None) -> tuple[str, str]:
    """Run every verification check, grant the role if they pass, and log it. Returns (outcome, message)."""
    holder: dict = {}
    outcome, message = await _attempt(member, (net or {}).get("ip_hash"), holder, net)
    if outcome != "already" or method == "web":  # web visits are always logged: the IP is useful to staff
        await log_attempt(member, member.guild.id, method, outcome, net, holder.get("scan"))
    return outcome, message


async def _attempt(member: discord.Member, ip_hash: str | None, holder: dict,
                   web: dict | None = None) -> tuple[str, str]:
    s = await db.get_guild(member.guild.id)
    if not s or not s["verified_role"]:
        return "error", "Verification isn't configured on this server yet."
    if any(r.id == s["verified_role"] for r in member.roles):
        return "already", "You're already verified."
    age_days = (discord.utils.utcnow() - member.created_at).days
    if age_days < s["min_account_age"]:
        return "blocked", f"Your Discord account must be at least **{s['min_account_age']} days** old to verify here."

    if s["alt_detection"] and await plans.has(member.guild.id, "alt_detection"):
        prior = await db.fetchone(
            "SELECT status FROM alt_reports WHERE guild_id = %s AND user_id = %s AND status IN ('pending','blocked') "
            "AND created_at > NOW() - INTERVAL 7 DAY ORDER BY id DESC LIMIT 1", member.guild.id, member.id)
        if prior and prior["status"] == "pending":
            return "review", "Your verification is still waiting for a staff member to review it."
        if prior and prior["status"] == "blocked":
            return "blocked", "We couldn't verify your account. If you think this is a mistake, contact a staff member."
        await db.ensure_member(member.id, member.guild.id, str(member))
        result = holder["scan"] = await altscan.scan(member, ip_hash, web)
        if result.score >= s["alt_threshold"]:
            status = ACTION_STATUS.get(s["alt_action"], "pending")
            await file_report(member, result, status, s)
            if status == "pending":
                return "review", "Thanks. A staff member needs to approve your verification, and you'll get a DM once they do."
            if status == "blocked":
                return "blocked", "We couldn't verify your account. If you think this is a mistake, contact a staff member."

    error = await grant_verified(member)
    return ("error", error) if error else ("verified", f"You're verified. Welcome to **{member.guild.name}**!")


# ─── Alt reports ────────────────────────────────────────────────────────────
def _bar(score: int) -> str:
    filled = round(score / 10)
    return "█" * filled + "░" * (10 - filled)


def report_view(report: dict, avatar: str | None, handled: str | None = None) -> ui.LayoutView:
    title, accent = STATUS_STYLE.get(report["status"], ("Alt report", discord.Color.orange()))
    reasons = json.loads(report["reasons"])
    body = (f"<@{report['user_id']}> · **{report['username']}** · `{report['user_id']}`\n"
            f"Risk `{_bar(report['score'])}` **{report['score']}/100**")
    fields = [("Signals", "\n".join(f"• {r.split(' ', 1)[1]}  `{r.split(' ', 1)[0]}`" for r in reasons) or "None")]
    if report.get("matched_user_id"):
        fields.append(("Possible main account", f"<@{report['matched_user_id']}> · `{report['matched_user_id']}`"))
    rows = []
    if handled:
        fields.append(("Outcome", handled))
    else:
        rid = report["id"]
        rows.append(row(AltAction(rid, "approve"), AltAction(rid, "kick"), AltAction(rid, "ban")))
    return card(title, body, color=accent, thumbnail=avatar, fields=fields, rows=rows,
                footer=f"Report #{report['id']} · alt detection")


async def file_report(member: discord.Member, result: altscan.ScanResult, status: str, settings: dict) -> int:
    gid = member.guild.id
    reasons = json.dumps(result.reasons)
    existing = await db.fetchone(
        "SELECT * FROM alt_reports WHERE guild_id = %s AND user_id = %s AND status = 'joined' "
        "AND created_at > NOW() - INTERVAL 7 DAY ORDER BY id DESC LIMIT 1", gid, member.id)
    if existing:
        rid = existing["id"]
        await db.execute("UPDATE alt_reports SET score = %s, reasons = %s, matched_user_id = %s, status = %s "
                         "WHERE id = %s", result.score, reasons, result.matched_user_id, status, rid)
    else:
        rid = await db.execute(
            "INSERT INTO alt_reports (guild_id, user_id, username, score, reasons, matched_user_id, status) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s)",
            gid, member.id, str(member), result.score, reasons, result.matched_user_id, status)
    report = await db.fetchone("SELECT * FROM alt_reports WHERE id = %s", rid)
    view = report_view(report, member.display_avatar.url)
    channel = member.guild.get_channel(settings["alt_log_channel"] or settings["mod_log_channel"] or 0)
    if existing and existing["message_id"] and channel:
        try:
            msg = await channel.fetch_message(existing["message_id"])
            await msg.edit(view=view, allowed_mentions=discord.AllowedMentions.none())
            return rid
        except discord.HTTPException:
            pass
    if channel:
        try:
            msg = await channel.send(view=view, allowed_mentions=discord.AllowedMentions.none())
            await db.execute("UPDATE alt_reports SET channel_id = %s, message_id = %s WHERE id = %s",
                             channel.id, msg.id, rid)
        except discord.HTTPException:
            log.warning("Could not post alt report %s in guild %s", rid, gid)
    return rid


class AltAction(ui.DynamicItem[ui.Button], template=r"alt:(?P<action>approve|kick|ban):(?P<rid>\d+)"):
    LABELS = {"approve": ("Verify anyway", discord.ButtonStyle.success, "check_w"),
              "kick": ("Kick", discord.ButtonStyle.secondary, "kick"),
              "ban": ("Ban", discord.ButtonStyle.danger, "ban_w")}
    PERMS = {"approve": "manage_roles", "kick": "kick_members", "ban": "ban_members"}

    def __init__(self, rid: int, action: str):
        label, style, icon = self.LABELS[action]
        super().__init__(ui.Button(label=label, style=style, emoji=icons.e(icon), custom_id=f"alt:{action}:{rid}"))
        self.rid, self.action = rid, action

    @classmethod
    async def from_custom_id(cls, interaction, item, match: re.Match):
        return cls(int(match["rid"]), match["action"])

    async def callback(self, interaction: discord.Interaction):
        perms = interaction.user.guild_permissions
        if not getattr(perms, self.PERMS[self.action]):
            return await interaction.response.send_message(
                view=notice("You don't have permission to do that.", "bad"), ephemeral=True)
        report = await db.fetchone("SELECT * FROM alt_reports WHERE id = %s AND guild_id = %s",
                                   self.rid, interaction.guild_id)
        if not report:
            return await interaction.response.send_message(view=notice("Report not found.", "bad"), ephemeral=True)
        guild = interaction.guild
        member = guild.get_member(report["user_id"])
        reason = f"Alt report #{self.rid}, by {interaction.user}"
        try:
            if self.action == "approve":
                if not member:
                    return await interaction.response.send_message(
                        view=notice("That member has left the server.", "bad"), ephemeral=True)
                error = await grant_verified(member)
                if error:
                    return await interaction.response.send_message(view=notice(error, "bad"), ephemeral=True)
                status, outcome = "approved", f"{icons.t('check')} Verified by {interaction.user.mention}"
                try:
                    await member.send(view=notice(f"You've been verified in **{guild.name}**. Welcome!", "ok"))
                except discord.HTTPException:
                    pass
            elif self.action == "kick":
                if not member:
                    return await interaction.response.send_message(
                        view=notice("That member has already left.", "bad"), ephemeral=True)
                await member.kick(reason=reason)
                status, outcome = "kicked", f"{icons.t('kick')} Kicked by {interaction.user.mention}"
            else:
                await guild.ban(discord.Object(id=report["user_id"]), reason=reason)
                status, outcome = "banned", f"{icons.t('ban')} Banned by {interaction.user.mention}"
        except discord.Forbidden:
            return await interaction.response.send_message(
                view=notice("I don't have permission to do that. Check my role position.", "bad"), ephemeral=True)
        await db.execute("UPDATE alt_reports SET status = %s, handled_by = %s WHERE id = %s",
                         status, interaction.user.id, self.rid)
        if member:
            await log_attempt(member, guild.id, "review", status, handled_by=interaction.user.id)
        report["status"] = status
        avatar = member.display_avatar.url if member else None
        await interaction.response.edit_message(view=report_view(report, avatar, handled=outcome),
                                                allowed_mentions=discord.AllowedMentions.none())


# ─── Verify flow UI ─────────────────────────────────────────────────────────
class CaptchaModal(ui.Modal, title="Verification"):
    answer = ui.TextInput(label="Enter the code shown", min_length=6, max_length=6)

    async def on_submit(self, interaction: discord.Interaction):
        key = (interaction.guild_id, interaction.user.id)
        entry = _pending.pop(key, None)
        if not entry or entry[1] < time.time():
            return await interaction.response.send_message(
                view=notice("That code expired. Press **Verify** again for a new one.", "bad"), ephemeral=True)
        if self.answer.value.strip().upper() != entry[0]:
            return await interaction.response.send_message(
                view=notice("Wrong code. Press **Verify** again to get a new one.", "bad"), ephemeral=True)
        await interaction.response.defer(ephemeral=True, thinking=True)
        outcome, message = await attempt(interaction.user, "captcha")
        await interaction.followup.send(view=notice(message, OUTCOME_KIND[outcome]), ephemeral=True)


def captcha_view(code: str) -> ui.LayoutView:
    button = ui.Button(label="Enter code", style=discord.ButtonStyle.primary, emoji=icons.e("keyboard_w"))

    async def open_modal(interaction: discord.Interaction):
        await interaction.response.send_modal(CaptchaModal())
    button.callback = open_modal
    return card("Type this code", f"# `{' '.join(code)}`\nPress **Enter code** and type it without spaces.",
                footer=f"Expires in {CAPTCHA_TTL // 60} minutes", rows=[row(button)], timeout=CAPTCHA_TTL)


class VerifyButton(ui.DynamicItem[ui.Button], template=r"verify:start"):
    def __init__(self):
        super().__init__(ui.Button(label="Verify", style=discord.ButtonStyle.success, emoji=icons.e("check_w"),
                                   custom_id="verify:start"))

    @classmethod
    async def from_custom_id(cls, interaction, item, match):
        return cls()

    async def callback(self, interaction: discord.Interaction):
        if not await allowed(interaction, "verification"):
            return
        s = await db.get_guild(interaction.guild_id)
        if not s or not s["verified_role"]:
            return await interaction.response.send_message(
                view=notice("Verification isn't configured yet.", "bad"), ephemeral=True)
        if any(r.id == s["verified_role"] for r in interaction.user.roles):
            return await interaction.response.send_message(view=notice("You're already verified."), ephemeral=True)

        # Web verification is Pro. Without it, servers set to Web fall back to the one-click button
        if s["verify_method"] == "web" and await plans.has(interaction.guild_id, "web_verify"):
            url = f"{config.SITE_URL}/verify/{interaction.guild_id}"
            return await interaction.response.send_message(view=card(
                "Verify on the web",
                "Sign in with Discord on our verification page to unlock the server.\n"
                "-# To stop alt accounts we record your IP address. Only Novel staff can see it"
                + (f", and it's deleted after {config.IP_RETENTION_DAYS} days." if config.IP_RETENTION_DAYS else "."),
                color=color(s), rows=[row(link("Open verification page", url, icons.e("link")))]), ephemeral=True)

        if s["verify_method"] == "captcha":
            code = "".join(random.choices(CAPTCHA_CHARS, k=6))
            _pending[(interaction.guild_id, interaction.user.id)] = (code, time.time() + CAPTCHA_TTL)
            return await interaction.response.send_message(view=captcha_view(code), ephemeral=True)

        await interaction.response.defer(ephemeral=True, thinking=True)
        outcome, message = await attempt(interaction.user, "button")
        await interaction.followup.send(view=notice(message, OUTCOME_KIND[outcome]), ephemeral=True)


# ─── Cog ────────────────────────────────────────────────────────────────────
class Verification(commands.Cog):
    def __init__(self, bot: commands.Bot):
        self.bot = bot
        bot.add_dynamic_items(VerifyButton, AltAction)
        self._ban_task: asyncio.Task | None = None

    async def cog_load(self):
        self._ban_task = asyncio.create_task(self._import_all_bans())
        self.purge_ips.start()

    async def cog_unload(self):
        if self._ban_task:
            self._ban_task.cancel()
        self.purge_ips.cancel()
        await ipintel.close()

    async def post_panel(self, channel: discord.TextChannel):
        s = await db.get_guild(channel.guild.id)
        icon = channel.guild.icon.url if channel.guild.icon else None
        view = card(s["verify_panel_title"] or "Verification required",
                    s["verify_panel_desc"]
                    or f"Welcome to **{channel.guild.name}**!\nPress the button below to verify and unlock the server.",
                    color=color(s), thumbnail=icon, rows=[row(VerifyButton())])
        await channel.send(view=view)

    async def web_verify(self, guild: discord.Guild, user_id: int, ip_hash: str, ua_hash: str | None,
                         net: dict | None = None) -> tuple[str, str]:
        s = await db.get_guild(guild.id)
        if not s or s["verify_method"] != "web":
            return "error", "This server doesn't use web verification. Use the Verify button in Discord."
        if not await plans.has(guild.id, "web_verify"):
            return "error", f"Web verification on **{guild.name}** needs a Novel Pro subscription. Ask the server's admins."
        member = guild.get_member(user_id)
        if member is None:
            try:
                member = await guild.fetch_member(user_id)
            except discord.NotFound:
                return "error", f"You need to join **{guild.name}** before verifying."
        known = await db.fetchone("SELECT id FROM verify_fingerprints WHERE guild_id = %s AND user_id = %s "
                                  "AND ip_hash = %s", guild.id, user_id, ip_hash)
        if not known:
            await db.execute("INSERT INTO verify_fingerprints (guild_id, user_id, ip_hash, ua_hash) "
                             "VALUES (%s, %s, %s, %s)", guild.id, user_id, ip_hash, ua_hash)
        net = {**(net or {}), "ip_hash": ip_hash}
        net["intel"] = await ipintel.lookup(net.get("ip"))
        net["no_js"] = not net.get("fp")
        return await attempt(member, "web", net)

    # ─── IP retention ──────────────────────────────────────────────────────
    @tasks.loop(hours=1)
    async def purge_ips(self):
        if config.IP_RETENTION_DAYS:
            # Device ID, fingerprint hash and email match key stay (they're what links alts); the raw details go
            n = await db.execute(
                "UPDATE verification_log SET ip = NULL, country = NULL, user_agent = NULL, fp_json = NULL, "
                "ip_type = NULL, isp = NULL, asn = NULL, account_json = NULL, geo = NULL, ip_tz = NULL "
                "WHERE (ip IS NOT NULL OR fp_json IS NOT NULL OR isp IS NOT NULL OR account_json IS NOT NULL "
                "OR geo IS NOT NULL) "
                "AND created_at < NOW() - INTERVAL %s DAY", config.IP_RETENTION_DAYS)
            if n:
                log.info("Wiped IP data from %s old verification log entries", n)
        await db.execute("DELETE FROM ip_intel WHERE checked_at < NOW() - INTERVAL %s DAY", ipintel.CACHE_DAYS)

    # ─── Ban tracking (feeds alt detection) ────────────────────────────────
    async def _import_all_bans(self):
        await self.bot.wait_until_ready()
        for guild in self.bot.guilds:
            await self.import_bans(guild)
        await self._hash_pending_bans()

    async def import_bans(self, guild: discord.Guild):
        try:
            async for entry in guild.bans(limit=None):
                u = entry.user
                await db.execute(
                    "INSERT IGNORE INTO banned_users (guild_id, user_id, username, display_name, avatar_url, reason) "
                    "VALUES (%s, %s, %s, %s, %s, %s)",
                    guild.id, u.id, u.name, u.global_name, u.avatar.url if u.avatar else None, entry.reason)
        except discord.Forbidden:
            log.info("No ban permission in %s, skipping ban import", guild.name)
        except discord.HTTPException as e:
            log.warning("Ban import failed for %s: %s", guild.name, e)

    async def _hash_pending_bans(self):
        rows = await db.fetchall("SELECT guild_id, user_id, avatar_url FROM banned_users WHERE phash_done = 0")
        for r in rows:
            phash = await altscan.hash_url(self.bot.http, r["avatar_url"]) if r["avatar_url"] else None
            await db.execute("UPDATE banned_users SET avatar_phash = %s, phash_done = 1 WHERE guild_id = %s "
                             "AND user_id = %s", phash, r["guild_id"], r["user_id"])
            await asyncio.sleep(0.3)

    @commands.Cog.listener()
    async def on_guild_join(self, guild: discord.Guild):
        await self.import_bans(guild)
        await self._hash_pending_bans()

    @commands.Cog.listener()
    async def on_member_ban(self, guild: discord.Guild, user: discord.User | discord.Member):
        reason = None
        try:
            reason = (await guild.fetch_ban(user)).reason
        except discord.HTTPException:
            pass
        await altscan.record_ban(guild, user, reason)
        await db.execute("UPDATE alt_reports SET status = 'banned' WHERE guild_id = %s AND user_id = %s "
                         "AND status IN ('joined','flagged','pending','blocked')", guild.id, user.id)

    @commands.Cog.listener()
    async def on_member_unban(self, guild: discord.Guild, user: discord.User):
        await db.execute("DELETE FROM banned_users WHERE guild_id = %s AND user_id = %s", guild.id, user.id)

    # ─── Joins ─────────────────────────────────────────────────────────────
    @commands.Cog.listener()
    async def on_member_join(self, member: discord.Member):
        if member.bot:
            return
        s = await db.get_guild(member.guild.id)
        if not s:
            return
        feats = await plans.features(member.guild.id)
        roles = [r for r in (member.guild.get_role(s["autorole"] or 0) if feats["welcome"] else None,
                             member.guild.get_role(s["unverified_role"] or 0) if feats["verification"] else None) if r]
        if roles:
            try:
                await member.add_roles(*roles, reason="Join roles")
            except discord.HTTPException:
                pass
        channel = member.guild.get_channel(s["welcome_channel"] or 0)
        if s["welcome_enabled"] and channel and feats["welcome"]:
            text = render(s["welcome_message"] or "Welcome to **{server}**, {mention}!", member)
            try:
                await channel.send(view=card(body=text, color=color(s), thumbnail=member.display_avatar.url,
                                             top=member.mention))
            except discord.HTTPException:
                pass
        if s["alt_detection"] and feats["alt_detection"]:
            await db.ensure_member(member.id, member.guild.id, str(member))
            result = await altscan.scan(member)
            if result.score >= s["alt_threshold"]:
                await file_report(member, result, "joined", s)

    # ─── Commands ──────────────────────────────────────────────────────────
    @app_commands.command(name="verifypanel", description="Re-post the verification panel")
    @app_commands.guild_only()
    @app_commands.default_permissions(manage_guild=True)
    async def verifypanel(self, interaction: discord.Interaction, channel: discord.TextChannel | None = None):
        target = channel
        if not target:
            s = await db.get_guild(interaction.guild_id)
            target = interaction.guild.get_channel(s["verify_channel"] or 0) if s else None
        if not target:
            return await interaction.response.send_message(
                view=notice("Set a verification channel first.", "bad"), ephemeral=True)
        await self.post_panel(target)
        await interaction.response.send_message(view=notice(f"Panel posted in {target.mention}.", "ok"), ephemeral=True)

    @app_commands.command(name="verify", description="Manually verify a member (skips alt checks)")
    @app_commands.guild_only()
    @app_commands.default_permissions(manage_roles=True)
    async def verify(self, interaction: discord.Interaction, member: discord.Member):
        error = await grant_verified(member)
        if not error:
            await log_attempt(member, interaction.guild_id, "manual", "verified", handled_by=interaction.user.id)
        await interaction.response.send_message(
            view=notice(error or f"{member.mention} has been verified.", "bad" if error else "ok"), ephemeral=True)

    @app_commands.command(name="unverify", description="Remove a member's verified status")
    @app_commands.guild_only()
    @app_commands.default_permissions(manage_roles=True)
    async def unverify(self, interaction: discord.Interaction, member: discord.Member):
        s = await db.get_guild(interaction.guild_id)
        role = interaction.guild.get_role(s["verified_role"] or 0) if s else None
        if role and role in member.roles:
            await member.remove_roles(role, reason=f"Unverified by {interaction.user}")
        await db.execute("UPDATE members SET is_verified = 0, verified_at = NULL WHERE user_id = %s AND guild_id = %s",
                         member.id, interaction.guild_id)
        await interaction.response.send_message(view=notice(f"{member.mention} is no longer verified.", "ok"),
                                                ephemeral=True)

    @app_commands.command(name="altcheck", description="Scan a member for signs of being an alt account")
    @app_commands.guild_only()
    @app_commands.default_permissions(moderate_members=True)
    async def altcheck(self, interaction: discord.Interaction, member: discord.Member):
        await interaction.response.defer(ephemeral=True, thinking=True)
        await db.ensure_member(member.id, interaction.guild_id, str(member))
        # Their latest web verification (in any server) has the device, fingerprint, email and network to compare
        v = await db.fetchone(
            "SELECT ip, ip_hash, device_id, fp_hash, fp_json, email_hash, account_json FROM verification_log "
            "WHERE user_id = %s AND method = 'web' AND (ip_hash IS NOT NULL OR device_id IS NOT NULL) "
            "ORDER BY id DESC LIMIT 1", member.id)
        ips = [v] if v and v["ip_hash"] else []
        web = None
        if v:
            web = {"device_id": v["device_id"], "fp_hash": v["fp_hash"], "fp": json.loads(v["fp_json"] or "{}"),
                   "email_hash": v["email_hash"], "account": json.loads(v["account_json"] or "{}"),
                   "intel": await ipintel.lookup(v["ip"]) if v["ip"] else {}}
            web["fp"].pop("activity", None)  # input timing only means something at the moment of verifying
        result = await altscan.scan(member, v["ip_hash"] if v else None, web)
        s = await db.get_guild(interaction.guild_id)
        threshold = s["alt_threshold"] if s else 50
        accent = discord.Color.red() if result.score >= threshold else (
            discord.Color.orange() if result.score >= threshold / 2 else discord.Color.green())
        signals = "\n".join(f"• {r.split(' ', 1)[1]}  `{r.split(' ', 1)[0]}`" for r in result.reasons) or "No warning signs found."
        fields = [("Signals", signals), ("Threshold", f"{threshold}/100")]
        if result.matched_user_id:
            fields.append(("Possible main account", f"<@{result.matched_user_id}>"))
        if not ips:
            fields.append(("Network check", "Not available, they haven't used web verification"))
        await interaction.followup.send(view=card(
            f"Alt check for {member}", f"Risk `{_bar(result.score)}` **{result.score}/100**",
            color=accent, thumbnail=member.display_avatar.url, fields=fields), ephemeral=True)


async def setup(bot: commands.Bot):
    await bot.add_cog(Verification(bot))
