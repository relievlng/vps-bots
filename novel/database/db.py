import warnings

import aiomysql

import config

# Idempotent upgrades applied on every start, so existing databases pick up new settings
MIGRATIONS = [
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS verify_panel_title VARCHAR(256) DEFAULT NULL",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS verify_panel_desc TEXT DEFAULT NULL",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS unverified_role BIGINT UNSIGNED DEFAULT NULL",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS min_account_age INT UNSIGNED NOT NULL DEFAULT 0",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS welcome_enabled TINYINT(1) NOT NULL DEFAULT 0",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS welcome_channel BIGINT UNSIGNED DEFAULT NULL",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS welcome_message TEXT DEFAULT NULL",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS autorole BIGINT UNSIGNED DEFAULT NULL",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS max_open_tickets INT UNSIGNED NOT NULL DEFAULT 3",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS ticket_name_format VARCHAR(50) NOT NULL DEFAULT 'ticket-{number}'",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS ticket_ping_staff TINYINT(1) NOT NULL DEFAULT 1",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS ticket_ratings TINYINT(1) NOT NULL DEFAULT 1",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS ticket_dm_transcript TINYINT(1) NOT NULL DEFAULT 1",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS ticket_open_message TEXT DEFAULT NULL",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS panel_title VARCHAR(256) DEFAULT NULL",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS panel_description TEXT DEFAULT NULL",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS warn_timeout_at INT UNSIGNED NOT NULL DEFAULT 3",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS warn_timeout_minutes INT UNSIGNED NOT NULL DEFAULT 60",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS warn_kick_at INT UNSIGNED NOT NULL DEFAULT 5",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS warn_ban_at INT UNSIGNED NOT NULL DEFAULT 0",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS dm_on_action TINYINT(1) NOT NULL DEFAULT 1",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS embed_color INT UNSIGNED NOT NULL DEFAULT 5793266",
    "CREATE TABLE IF NOT EXISTS bot_settings (k VARCHAR(50) NOT NULL PRIMARY KEY, v TEXT DEFAULT NULL)",
    # Alt detection
    "ALTER TABLE guilds MODIFY COLUMN verify_method ENUM('button','captcha','reaction','web') NOT NULL DEFAULT 'button'",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS alt_detection TINYINT(1) NOT NULL DEFAULT 1",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS alt_action VARCHAR(10) NOT NULL DEFAULT 'review'",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS alt_threshold INT UNSIGNED NOT NULL DEFAULT 50",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS alt_log_channel BIGINT UNSIGNED DEFAULT NULL",
    "ALTER TABLE members ADD COLUMN IF NOT EXISTS avatar_phash BIGINT UNSIGNED DEFAULT NULL",
    """CREATE TABLE IF NOT EXISTS banned_users (
        guild_id BIGINT UNSIGNED NOT NULL, user_id BIGINT UNSIGNED NOT NULL,
        username VARCHAR(100) NOT NULL, display_name VARCHAR(100) DEFAULT NULL,
        avatar_url VARCHAR(300) DEFAULT NULL, avatar_phash BIGINT UNSIGNED DEFAULT NULL,
        phash_done TINYINT(1) NOT NULL DEFAULT 0, reason TEXT DEFAULT NULL,
        banned_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (guild_id, user_id))""",
    """CREATE TABLE IF NOT EXISTS verify_fingerprints (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        guild_id BIGINT UNSIGNED NOT NULL, user_id BIGINT UNSIGNED NOT NULL,
        ip_hash CHAR(64) NOT NULL, ua_hash CHAR(64) DEFAULT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY k_ip (guild_id, ip_hash), KEY k_user (guild_id, user_id))""",
    """CREATE TABLE IF NOT EXISTS alt_reports (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        guild_id BIGINT UNSIGNED NOT NULL, user_id BIGINT UNSIGNED NOT NULL,
        username VARCHAR(100) NOT NULL, score INT UNSIGNED NOT NULL,
        reasons TEXT NOT NULL, matched_user_id BIGINT UNSIGNED DEFAULT NULL,
        status VARCHAR(12) NOT NULL DEFAULT 'flagged', handled_by BIGINT UNSIGNED DEFAULT NULL,
        channel_id BIGINT UNSIGNED DEFAULT NULL, message_id BIGINT UNSIGNED DEFAULT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        KEY k_guild (guild_id, created_at))""",
    # Every verification attempt. IP / country / browser are only filled for web verification, are only shown
    # to bot staff, and are wiped after IP_RETENTION_DAYS.
    """CREATE TABLE IF NOT EXISTS verification_log (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        guild_id BIGINT UNSIGNED NOT NULL, user_id BIGINT UNSIGNED NOT NULL,
        username VARCHAR(100) NOT NULL, avatar_url VARCHAR(255) DEFAULT NULL,
        account_created DATETIME DEFAULT NULL,
        method VARCHAR(12) NOT NULL, outcome VARCHAR(12) NOT NULL,
        ip VARCHAR(45) DEFAULT NULL, country CHAR(2) DEFAULT NULL, user_agent VARCHAR(255) DEFAULT NULL,
        ip_hash CHAR(64) DEFAULT NULL, score INT UNSIGNED DEFAULT NULL, reasons TEXT DEFAULT NULL,
        handled_by BIGINT UNSIGNED DEFAULT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY k_time (created_at), KEY k_ip (ip), KEY k_user (user_id), KEY k_guild (guild_id, created_at))""",
    # Device + browser fingerprint from the verify page, and what the IP lookup found
    "ALTER TABLE verification_log ADD COLUMN IF NOT EXISTS device_id CHAR(32) DEFAULT NULL",
    "ALTER TABLE verification_log ADD COLUMN IF NOT EXISTS fp_hash CHAR(64) DEFAULT NULL",
    "ALTER TABLE verification_log ADD COLUMN IF NOT EXISTS fp_json TEXT DEFAULT NULL",
    "ALTER TABLE verification_log ADD COLUMN IF NOT EXISTS ip_type VARCHAR(20) DEFAULT NULL",
    "ALTER TABLE verification_log ADD COLUMN IF NOT EXISTS isp VARCHAR(120) DEFAULT NULL",
    "ALTER TABLE verification_log ADD COLUMN IF NOT EXISTS asn VARCHAR(20) DEFAULT NULL",
    "ALTER TABLE verification_log ADD INDEX IF NOT EXISTS k_device (device_id)",
    "ALTER TABLE verification_log ADD INDEX IF NOT EXISTS k_fp (fp_hash)",
    # Cached IP lookups (VPN / proxy / Tor / hosting / ISP). Wiped with the IPs.
    """CREATE TABLE IF NOT EXISTS ip_intel (
        ip VARCHAR(45) NOT NULL PRIMARY KEY, asn VARCHAR(20) DEFAULT NULL, isp VARCHAR(120) DEFAULT NULL,
        org VARCHAR(120) DEFAULT NULL, country CHAR(2) DEFAULT NULL, ip_type VARCHAR(20) DEFAULT NULL,
        proxy TINYINT(1) NOT NULL DEFAULT 0, tor TINYINT(1) NOT NULL DEFAULT 0, risk INT UNSIGNED DEFAULT NULL,
        checked_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)""",
    # Everything members do that matters for security: joins, leaves, renames, avatar changes, invites used
    """CREATE TABLE IF NOT EXISTS member_events (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        guild_id BIGINT UNSIGNED DEFAULT NULL, user_id BIGINT UNSIGNED NOT NULL,
        kind VARCHAR(20) NOT NULL, detail TEXT DEFAULT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY k_user (user_id, created_at), KEY k_guild (guild_id, created_at))""",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS security_log_channel BIGINT UNSIGNED DEFAULT NULL",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS log_joins TINYINT(1) NOT NULL DEFAULT 1",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS log_leaves TINYINT(1) NOT NULL DEFAULT 1",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS log_profile TINYINT(1) NOT NULL DEFAULT 1",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS raid_threshold INT UNSIGNED NOT NULL DEFAULT 10",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS new_account_days INT UNSIGNED NOT NULL DEFAULT 7",
    # Tickets can live in Discord (a channel each) or on the website (no channel)
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS ticket_mode VARCHAR(10) NOT NULL DEFAULT 'discord'",
    "ALTER TABLE tickets MODIFY channel_id BIGINT UNSIGNED NULL",
    # Written reviews shown on the website's front page
    "ALTER TABLE tickets ADD COLUMN IF NOT EXISTS review TEXT DEFAULT NULL",
    "ALTER TABLE tickets ADD COLUMN IF NOT EXISTS review_name VARCHAR(100) DEFAULT NULL",
    "ALTER TABLE tickets ADD COLUMN IF NOT EXISTS review_avatar VARCHAR(300) DEFAULT NULL",
    "ALTER TABLE tickets ADD COLUMN IF NOT EXISTS rated_at DATETIME DEFAULT NULL",
    "ALTER TABLE tickets ADD COLUMN IF NOT EXISTS review_hidden TINYINT(1) NOT NULL DEFAULT 0",
    # Fuller verification record: Discord account details, email match key, IP location
    "ALTER TABLE verification_log ADD COLUMN IF NOT EXISTS email_hash CHAR(64) DEFAULT NULL",
    "ALTER TABLE verification_log ADD COLUMN IF NOT EXISTS account_json TEXT DEFAULT NULL",
    "ALTER TABLE verification_log ADD COLUMN IF NOT EXISTS geo VARCHAR(160) DEFAULT NULL",
    "ALTER TABLE verification_log ADD COLUMN IF NOT EXISTS ip_tz VARCHAR(64) DEFAULT NULL",
    "ALTER TABLE verification_log ADD INDEX IF NOT EXISTS k_email (email_hash)",
    "ALTER TABLE ip_intel ADD COLUMN IF NOT EXISTS city VARCHAR(80) DEFAULT NULL",
    "ALTER TABLE ip_intel ADD COLUMN IF NOT EXISTS region VARCHAR(80) DEFAULT NULL",
    "ALTER TABLE ip_intel ADD COLUMN IF NOT EXISTS timezone VARCHAR(64) DEFAULT NULL",
    # Subscriptions (see utils/plans.py). expires_at NULL = lifetime.
    """CREATE TABLE IF NOT EXISTS subscriptions (
        guild_id BIGINT UNSIGNED NOT NULL PRIMARY KEY, tier VARCHAR(10) NOT NULL,
        expires_at DATETIME DEFAULT NULL, source VARCHAR(10) NOT NULL DEFAULT 'manual',
        granted_by BIGINT UNSIGNED DEFAULT NULL, note VARCHAR(200) DEFAULT NULL,
        reminded TINYINT(1) NOT NULL DEFAULT 0, ended_notice TINYINT(1) NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        KEY k_expires (expires_at))""",
    """CREATE TABLE IF NOT EXISTS license_keys (
        code VARCHAR(24) NOT NULL PRIMARY KEY, tier VARCHAR(10) NOT NULL, days INT UNSIGNED NOT NULL DEFAULT 30,
        note VARCHAR(200) DEFAULT NULL, created_by BIGINT UNSIGNED DEFAULT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        redeemed_by BIGINT UNSIGNED DEFAULT NULL, redeemed_guild BIGINT UNSIGNED DEFAULT NULL,
        redeemed_at DATETIME DEFAULT NULL, revoked TINYINT(1) NOT NULL DEFAULT 0)""",
    """CREATE TABLE IF NOT EXISTS subscription_log (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, guild_id BIGINT UNSIGNED DEFAULT NULL,
        action VARCHAR(10) NOT NULL, tier VARCHAR(10) DEFAULT NULL, days INT DEFAULT NULL,
        actor_id BIGINT UNSIGNED DEFAULT NULL, detail VARCHAR(200) DEFAULT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, KEY k_guild (guild_id, created_at))""",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS trial_used TINYINT(1) NOT NULL DEFAULT 0",
    # FiveM (novel_staff resource). The staff roster, notes and command queue tables are from the old Staff
    # Management page: kept for their data, nothing writes to them now.
    """CREATE TABLE IF NOT EXISTS staff_roster (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        guild_id BIGINT UNSIGNED NOT NULL, user_id BIGINT UNSIGNED NOT NULL,
        ingame_name VARCHAR(100) DEFAULT NULL,
        rank VARCHAR(50) NOT NULL DEFAULT 'Staff',
        status ENUM('active','leave','suspended','retired') NOT NULL DEFAULT 'active',
        notes TEXT DEFAULT NULL, added_by BIGINT UNSIGNED DEFAULT NULL,
        added_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY k_member (guild_id, user_id), KEY k_guild (guild_id))""",
    """CREATE TABLE IF NOT EXISTS fivem_actions (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        guild_id BIGINT UNSIGNED NOT NULL, action_type VARCHAR(20) NOT NULL,
        target_name VARCHAR(100) NOT NULL DEFAULT 'Unknown', target_ids TEXT DEFAULT NULL,
        staff_name VARCHAR(100) DEFAULT NULL, staff_discord_id BIGINT UNSIGNED DEFAULT NULL,
        reason TEXT DEFAULT NULL, duration VARCHAR(50) DEFAULT NULL,
        server_name VARCHAR(100) DEFAULT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY k_guild (guild_id, created_at), KEY k_staff (staff_discord_id, created_at),
        KEY k_type (guild_id, action_type, created_at))""",
    """CREATE TABLE IF NOT EXISTS staff_notes_internal (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        guild_id BIGINT UNSIGNED NOT NULL, target_user_id BIGINT UNSIGNED NOT NULL,
        author_id BIGINT UNSIGNED NOT NULL, author_name VARCHAR(100) NOT NULL,
        content TEXT NOT NULL, is_strike TINYINT(1) NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY k_target (guild_id, target_user_id))""",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS fivem_webhook_token VARCHAR(64) DEFAULT NULL",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS fivem_resource_key VARCHAR(64) DEFAULT NULL",
    """CREATE TABLE IF NOT EXISTS fivem_command_queue (
        id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        guild_id BIGINT UNSIGNED NOT NULL,
        command_type VARCHAR(20) NOT NULL,
        target_name VARCHAR(100) DEFAULT NULL,
        target_id VARCHAR(100) DEFAULT NULL,
        reason TEXT DEFAULT NULL,
        duration VARCHAR(50) DEFAULT NULL,
        issued_by BIGINT UNSIGNED DEFAULT NULL,
        issued_by_name VARCHAR(100) DEFAULT NULL,
        issued_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        status ENUM('pending','sent','done','failed') DEFAULT 'pending',
        result_msg VARCHAR(255) DEFAULT NULL,
        KEY k_guild_pending (guild_id, status, issued_at))""",
    """CREATE TABLE IF NOT EXISTS fivem_bans (
        id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        guild_id BIGINT UNSIGNED NOT NULL,
        identifiers TEXT DEFAULT NULL,
        player_name VARCHAR(100) DEFAULT NULL,
        reason TEXT DEFAULT NULL,
        duration VARCHAR(50) DEFAULT NULL,
        expires_at DATETIME DEFAULT NULL,
        banned_by BIGINT UNSIGNED DEFAULT NULL,
        banned_by_name VARCHAR(100) DEFAULT NULL,
        banned_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        is_active TINYINT(1) NOT NULL DEFAULT 1,
        command_id BIGINT UNSIGNED DEFAULT NULL,
        KEY k_guild (guild_id, is_active),
        KEY k_expires (expires_at))""",
    # Bot profile: the server's own bio text (the credit line is added when it's sent to Discord)
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS bot_bio VARCHAR(200) DEFAULT NULL",
    # Anti-spam
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS spam_enabled TINYINT(1) NOT NULL DEFAULT 0",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS spam_rate INT UNSIGNED NOT NULL DEFAULT 6",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS spam_duplicates INT UNSIGNED NOT NULL DEFAULT 4",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS spam_mentions INT UNSIGNED NOT NULL DEFAULT 6",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS spam_invites TINYINT(1) NOT NULL DEFAULT 1",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS spam_link_minutes INT UNSIGNED NOT NULL DEFAULT 0",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS spam_action VARCHAR(10) NOT NULL DEFAULT 'timeout'",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS spam_timeout_minutes INT UNSIGNED NOT NULL DEFAULT 10",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS spam_ignore_role BIGINT UNSIGNED DEFAULT NULL",
    # Anti-raid (raid_threshold above is the trigger)
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS raid_action VARCHAR(10) NOT NULL DEFAULT 'alert'",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS raid_minutes INT UNSIGNED NOT NULL DEFAULT 10",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS raid_account_days INT UNSIGNED NOT NULL DEFAULT 30",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS raid_pause_invites TINYINT(1) NOT NULL DEFAULT 0",
    # Trust score
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS trust_min INT UNSIGNED NOT NULL DEFAULT 0",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS trust_action VARCHAR(10) NOT NULL DEFAULT 'flag'",
    "ALTER TABLE guilds ADD COLUMN IF NOT EXISTS trust_share TINYINT(1) NOT NULL DEFAULT 1",
    # Answers from outside ban lists (utils/banlists.py), cached so each account is only looked up now and then
    """CREATE TABLE IF NOT EXISTS external_bans (
        user_id BIGINT UNSIGNED NOT NULL, source VARCHAR(30) NOT NULL,
        banned TINYINT(1) NOT NULL DEFAULT 0, reason VARCHAR(300) DEFAULT NULL,
        checked_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, source))""",
    # FiveM anticheat bans (Electron, WaveShield, Reaper, FiveGuard) reported by the novel_staff resource
    # (utils/anticheats.py). ban_ref is the anticheat's own ban ID, or a hash when it doesn't give one.
    """CREATE TABLE IF NOT EXISTS anticheat_bans (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        guild_id BIGINT UNSIGNED NOT NULL, source VARCHAR(20) NOT NULL, ban_ref VARCHAR(100) NOT NULL,
        discord_id BIGINT UNSIGNED DEFAULT NULL, identifiers TEXT DEFAULT NULL,
        player_name VARCHAR(100) DEFAULT NULL, reason VARCHAR(500) DEFAULT NULL,
        global_ban TINYINT(1) NOT NULL DEFAULT 0, active TINYINT(1) NOT NULL DEFAULT 1,
        first_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY k_ban (guild_id, source, ban_ref), KEY k_discord (discord_id, active))""",
    # FiveM players seen by the novel_staff resource, matched to Discord by their discord: identifier
    # (utils/fivem_players.py). license is the identifier they're stored under; IPs are never kept.
    """CREATE TABLE IF NOT EXISTS fivem_players (
        guild_id BIGINT UNSIGNED NOT NULL, license VARCHAR(80) NOT NULL,
        discord_id BIGINT UNSIGNED DEFAULT NULL, name VARCHAR(100) DEFAULT NULL, identifiers TEXT DEFAULT NULL,
        first_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, last_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        playtime_s INT UNSIGNED NOT NULL DEFAULT 0, joins INT UNSIGNED NOT NULL DEFAULT 0,
        PRIMARY KEY (guild_id, license), KEY k_discord (discord_id, guild_id))""",
]


class Database:
    def __init__(self):
        self.pool: aiomysql.Pool | None = None

    async def connect(self):
        self.pool = await aiomysql.create_pool(
            host=config.DB_HOST,
            port=config.DB_PORT,
            user=config.DB_USER,
            password=config.DB_PASSWORD,
            db=config.DB_NAME,
            charset="utf8mb4",
            autocommit=True,
            minsize=1,
            maxsize=10,
            cursorclass=aiomysql.DictCursor,
        )
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")  # "column/table already exists" notes from IF NOT EXISTS
            for sql in MIGRATIONS:
                await self.execute(sql)

    async def close(self):
        if self.pool:
            self.pool.close()
            await self.pool.wait_closed()

    async def execute(self, sql: str, *args) -> int:
        async with self.pool.acquire() as conn:
            async with conn.cursor() as cur:
                await cur.execute(sql, args)
                return cur.lastrowid or cur.rowcount

    async def fetchone(self, sql: str, *args) -> dict | None:
        async with self.pool.acquire() as conn:
            async with conn.cursor() as cur:
                await cur.execute(sql, args)
                return await cur.fetchone()

    async def fetchall(self, sql: str, *args) -> list[dict]:
        async with self.pool.acquire() as conn:
            async with conn.cursor() as cur:
                await cur.execute(sql, args)
                return list(await cur.fetchall())

    # ─── Guilds ─────────────────────────────────────────────────────────────
    async def ensure_guild(self, guild_id: int, name: str):
        await self.execute(
            "INSERT INTO guilds (guild_id, guild_name) VALUES (%s, %s) "
            "ON DUPLICATE KEY UPDATE guild_name = VALUES(guild_name)",
            guild_id, name,
        )

    async def get_guild(self, guild_id: int) -> dict | None:
        return await self.fetchone("SELECT * FROM guilds WHERE guild_id = %s", guild_id)

    GUILD_FIELDS = {
        "verify_channel", "verified_role", "verify_method", "ticket_category",
        "ticket_log_chan", "support_role", "mod_log_channel", "mute_role", "prefix",
        "verify_panel_title", "verify_panel_desc", "unverified_role", "min_account_age",
        "welcome_enabled", "welcome_channel", "welcome_message", "autorole",
        "max_open_tickets", "ticket_name_format", "ticket_ping_staff", "ticket_ratings",
        "ticket_dm_transcript", "ticket_open_message", "panel_title", "panel_description",
        "warn_timeout_at", "warn_timeout_minutes", "warn_kick_at", "warn_ban_at", "dm_on_action",
        "embed_color", "alt_detection", "alt_action", "alt_threshold", "alt_log_channel",
        "security_log_channel", "log_joins", "log_leaves", "log_profile", "raid_threshold", "new_account_days",
        "ticket_mode",
        "spam_enabled", "spam_rate", "spam_duplicates", "spam_mentions", "spam_invites", "spam_link_minutes",
        "spam_action", "spam_timeout_minutes", "spam_ignore_role",
        "raid_action", "raid_minutes", "raid_account_days", "raid_pause_invites",
        "trust_min", "trust_action", "trust_share",
    }

    async def update_guild(self, guild_id: int, **fields):
        fields = {k: v for k, v in fields.items() if k in self.GUILD_FIELDS}
        if not fields:
            return
        cols = ", ".join(f"{k} = %s" for k in fields)
        await self.execute(f"UPDATE guilds SET {cols} WHERE guild_id = %s", *fields.values(), guild_id)

    async def next_ticket_number(self, guild_id: int) -> int:
        async with self.pool.acquire() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    "UPDATE guilds SET ticket_counter = LAST_INSERT_ID(ticket_counter + 1) WHERE guild_id = %s",
                    (guild_id,),
                )
                await cur.execute("SELECT LAST_INSERT_ID() AS n")
                return (await cur.fetchone())["n"]

    # ─── Members ────────────────────────────────────────────────────────────
    async def ensure_member(self, user_id: int, guild_id: int, username: str):
        await self.execute(
            "INSERT INTO members (user_id, guild_id, username) VALUES (%s, %s, %s) "
            "ON DUPLICATE KEY UPDATE username = VALUES(username)",
            user_id, guild_id, username,
        )

    async def sync_members(self, guild_id: int, members: list[tuple[int, str]]):
        if not members:
            return
        async with self.pool.acquire() as conn:
            async with conn.cursor() as cur:
                await cur.executemany(
                    "INSERT INTO members (user_id, guild_id, username) VALUES (%s, %s, %s) "
                    "ON DUPLICATE KEY UPDATE username = VALUES(username)",
                    [(uid, guild_id, name) for uid, name in members],
                )

    async def set_verified(self, user_id: int, guild_id: int, username: str):
        await self.execute(
            "INSERT INTO members (user_id, guild_id, username, is_verified, verified_at) "
            "VALUES (%s, %s, %s, 1, NOW()) "
            "ON DUPLICATE KEY UPDATE is_verified = 1, verified_at = NOW(), username = VALUES(username)",
            user_id, guild_id, username,
        )

    async def get_member(self, user_id: int, guild_id: int) -> dict | None:
        return await self.fetchone(
            "SELECT * FROM members WHERE user_id = %s AND guild_id = %s", user_id, guild_id
        )

    # ─── Warnings ───────────────────────────────────────────────────────────
    async def add_warning(self, user_id: int, guild_id: int, mod_id: int, reason: str) -> int:
        await self.execute(
            "INSERT INTO warnings (user_id, guild_id, moderator_id, reason) VALUES (%s, %s, %s, %s)",
            user_id, guild_id, mod_id, reason,
        )
        await self.execute(
            "UPDATE members SET total_warnings = total_warnings + 1 WHERE user_id = %s AND guild_id = %s",
            user_id, guild_id,
        )
        row = await self.fetchone(
            "SELECT COUNT(*) AS c FROM warnings WHERE user_id = %s AND guild_id = %s", user_id, guild_id
        )
        return row["c"]

    async def get_warnings(self, user_id: int, guild_id: int) -> list[dict]:
        return await self.fetchall(
            "SELECT * FROM warnings WHERE user_id = %s AND guild_id = %s ORDER BY created_at DESC",
            user_id, guild_id,
        )

    async def clear_warnings(self, user_id: int, guild_id: int):
        await self.execute("DELETE FROM warnings WHERE user_id = %s AND guild_id = %s", user_id, guild_id)
        await self.execute(
            "UPDATE members SET total_warnings = 0 WHERE user_id = %s AND guild_id = %s", user_id, guild_id
        )

    # ─── Ticket categories ──────────────────────────────────────────────────
    async def get_categories(self, guild_id: int) -> list[dict]:
        return await self.fetchall(
            "SELECT * FROM ticket_categories WHERE guild_id = %s ORDER BY sort_order, id", guild_id
        )

    async def get_category(self, category_id: int) -> dict | None:
        return await self.fetchone("SELECT * FROM ticket_categories WHERE id = %s", category_id)

    async def add_category(self, guild_id: int, name: str, emoji: str, description: str | None,
                           support_role: int | None) -> int:
        return await self.execute(
            "INSERT INTO ticket_categories (guild_id, name, emoji, description, support_role) "
            "VALUES (%s, %s, %s, %s, %s)",
            guild_id, name, emoji, description, support_role,
        )

    async def update_category(self, guild_id: int, category_id: int, name: str, emoji: str,
                              description: str | None, support_role: int | None, sort_order: int):
        await self.execute(
            "UPDATE ticket_categories SET name = %s, emoji = %s, description = %s, support_role = %s, sort_order = %s "
            "WHERE id = %s AND guild_id = %s",
            name, emoji, description, support_role, sort_order, category_id, guild_id,
        )

    async def delete_category(self, guild_id: int, category_id: int):
        await self.execute("DELETE FROM ticket_categories WHERE id = %s AND guild_id = %s", category_id, guild_id)

    # ─── Tickets ────────────────────────────────────────────────────────────
    async def create_ticket(self, number: int, guild_id: int, channel_id: int, creator_id: int,
                            category_id: int | None, subject: str | None, priority: str) -> int:
        return await self.execute(
            "INSERT INTO tickets (ticket_number, guild_id, channel_id, creator_id, category_id, subject, priority) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s)",
            number, guild_id, channel_id, creator_id, category_id, subject, priority,
        )

    async def get_ticket(self, ticket_id: int) -> dict | None:
        return await self.fetchone(
            "SELECT t.*, c.name AS category_name, c.emoji AS category_emoji "
            "FROM tickets t LEFT JOIN ticket_categories c ON c.id = t.category_id WHERE t.id = %s",
            ticket_id,
        )

    async def get_ticket_by_channel(self, channel_id: int) -> dict | None:
        return await self.fetchone("SELECT * FROM tickets WHERE channel_id = %s", channel_id)

    async def get_open_ticket_for_user(self, guild_id: int, user_id: int) -> list[dict]:
        return await self.fetchall(
            "SELECT * FROM tickets WHERE guild_id = %s AND creator_id = %s AND status != 'closed'",
            guild_id, user_id,
        )

    async def list_tickets(self, guild_id: int, status: str | None = None, search: str | None = None,
                           limit: int = 50, offset: int = 0) -> list[dict]:
        sql = ("SELECT t.*, c.name AS category_name, c.emoji AS category_emoji, "
               "(SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id = t.id) AS message_count "
               "FROM tickets t LEFT JOIN ticket_categories c ON c.id = t.category_id WHERE t.guild_id = %s")
        args: list = [guild_id]
        if status:
            sql += " AND t.status = %s"
            args.append(status)
        if search:
            sql += " AND (t.subject LIKE %s OR t.ticket_number = %s OR t.creator_id = %s)"
            num = int(search) if search.isdigit() else -1
            args += [f"%{search}%", num, num]
        sql += " ORDER BY FIELD(t.status,'open','pending','closed'), " \
               "FIELD(t.priority,'urgent','high','normal','low'), t.updated_at DESC LIMIT %s OFFSET %s"
        args += [limit, offset]
        return await self.fetchall(sql, *args)

    TICKET_FIELDS = {"assigned_to", "priority", "status", "subject", "close_reason", "closed_by", "category_id",
                     "rating", "review_hidden"}

    async def save_review(self, ticket_id: int, stars: int, review: str | None, name: str, avatar: str | None):
        await self.execute(
            "UPDATE tickets SET rating = %s, review = %s, review_name = %s, review_avatar = %s, rated_at = NOW(), "
            "review_hidden = 0 WHERE id = %s", stars, (review or "").strip()[:500] or None, name[:100],
            (avatar or "")[:300] or None, ticket_id)

    async def public_reviews(self, limit: int = 60, include_hidden: bool = False) -> tuple[list[dict], dict]:
        """Every rating for the front page (written or not), newest first, plus the overall average."""
        rows = await self.fetchall(
            "SELECT t.id, t.guild_id, t.rating, t.review, t.review_name, t.review_avatar, t.review_hidden, "
            "COALESCE(t.rated_at, t.closed_at, t.updated_at) AS rated_at, g.guild_name "
            "FROM tickets t LEFT JOIN guilds g ON g.guild_id = t.guild_id "
            "WHERE t.rating IS NOT NULL" + ("" if include_hidden else " AND t.review_hidden = 0") +
            " ORDER BY rated_at DESC, t.id DESC LIMIT %s", limit)
        summary = await self.fetchone(
            "SELECT AVG(rating) AS avg, COUNT(rating) AS n FROM tickets WHERE rating IS NOT NULL AND review_hidden = 0")
        return rows, summary

    async def update_ticket(self, ticket_id: int, **fields):
        fields = {k: v for k, v in fields.items() if k in self.TICKET_FIELDS}
        if not fields:
            return
        cols = ", ".join(f"{k} = %s" for k in fields)
        extra = ", closed_at = NOW()" if fields.get("status") == "closed" else ""
        await self.execute(f"UPDATE tickets SET {cols}{extra} WHERE id = %s", *fields.values(), ticket_id)

    async def ticket_stats(self, guild_id: int) -> dict:
        row = await self.fetchone(
            "SELECT "
            "SUM(status = 'open') AS open_count, "
            "SUM(status = 'pending') AS pending_count, "
            "SUM(status = 'closed') AS closed_count, "
            "SUM(status = 'closed' AND closed_at >= NOW() - INTERVAL 7 DAY) AS closed_week, "
            "AVG(CASE WHEN status = 'closed' THEN TIMESTAMPDIFF(MINUTE, created_at, closed_at) END) AS avg_minutes "
            "FROM tickets WHERE guild_id = %s",
            guild_id,
        )
        return {k: (v or 0) for k, v in row.items()}

    # ─── Ticket messages / notes ────────────────────────────────────────────
    async def log_ticket_message(self, ticket_id: int, author_id: int, author_name: str,
                                 avatar: str | None, content: str, is_staff: bool):
        await self.execute(
            "INSERT INTO ticket_messages (ticket_id, author_id, author_name, author_avatar, content, is_staff) "
            "VALUES (%s, %s, %s, %s, %s, %s)",
            ticket_id, author_id, author_name, avatar, content, int(is_staff),
        )
        await self.execute("UPDATE tickets SET updated_at = NOW() WHERE id = %s", ticket_id)

    async def get_ticket_messages(self, ticket_id: int, after_id: int = 0) -> list[dict]:
        return await self.fetchall(
            "SELECT * FROM ticket_messages WHERE ticket_id = %s AND id > %s ORDER BY sent_at, id", ticket_id, after_id
        )

    async def add_note(self, ticket_id: int, author_id: int, author_name: str, content: str):
        await self.execute(
            "INSERT INTO ticket_notes (ticket_id, author_id, author_name, content) VALUES (%s, %s, %s, %s)",
            ticket_id, author_id, author_name, content,
        )

    async def get_notes(self, ticket_id: int) -> list[dict]:
        return await self.fetchall(
            "SELECT * FROM ticket_notes WHERE ticket_id = %s ORDER BY created_at", ticket_id
        )

    # ─── Invites ────────────────────────────────────────────────────────────
    async def record_invite(self, guild_id: int, invited_by: int):
        await self.execute(
            "INSERT INTO bot_invites (guild_id, invited_by) VALUES (%s, %s) "
            "ON DUPLICATE KEY UPDATE invited_by = VALUES(invited_by), invited_at = NOW()",
            guild_id, invited_by,
        )

    # ─── Bot-wide settings ──────────────────────────────────────────────────
    async def get_bot_setting(self, key: str, default: str | None = None) -> str | None:
        row = await self.fetchone("SELECT v FROM bot_settings WHERE k = %s", key)
        return row["v"] if row else default

    async def set_bot_setting(self, key: str, value: str | None):
        await self.execute("INSERT INTO bot_settings (k, v) VALUES (%s, %s) ON DUPLICATE KEY UPDATE v = VALUES(v)",
                           key, value)

    # ─── Web sessions ───────────────────────────────────────────────────────
    async def create_session(self, sid: str, user_id: int, username: str, avatar: str | None,
                             token: str, guilds_json: str, days: int = 7):
        await self.execute(
            "INSERT INTO web_sessions (id, user_id, username, avatar, access_token, guilds_json, expires_at) "
            "VALUES (%s, %s, %s, %s, %s, %s, NOW() + INTERVAL %s DAY)",
            sid, user_id, username, avatar, token, guilds_json, days,
        )

    async def get_session(self, sid: str) -> dict | None:
        return await self.fetchone("SELECT * FROM web_sessions WHERE id = %s AND expires_at > NOW()", sid)

    async def delete_session(self, sid: str):
        await self.execute("DELETE FROM web_sessions WHERE id = %s", sid)

    async def purge_sessions(self):
        await self.execute("DELETE FROM web_sessions WHERE expires_at <= NOW()")

    # ─── FiveM ───────────────────────────────────────────────────────────────
    async def add_fivem_action(self, guild_id: int, action_type: str, target_name: str,
                                target_ids: str | None, staff_name: str | None,
                                staff_discord_id: int | None, reason: str | None,
                                duration: str | None, server_name: str | None) -> int:
        return await self.execute(
            "INSERT INTO fivem_actions (guild_id, action_type, target_name, target_ids, staff_name, "
            "staff_discord_id, reason, duration, server_name) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
            guild_id, action_type, target_name, target_ids, staff_name,
            staff_discord_id, reason, duration, server_name)

    async def get_fivem_resource_key(self, guild_id: int) -> str | None:
        row = await self.fetchone("SELECT fivem_resource_key FROM guilds WHERE guild_id = %s", guild_id)
        return row["fivem_resource_key"] if row else None

    async def set_fivem_resource_key(self, guild_id: int, key: str):
        await self.execute("UPDATE guilds SET fivem_resource_key = %s WHERE guild_id = %s", key, guild_id)



db = Database()
