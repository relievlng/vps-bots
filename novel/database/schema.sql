-- Discord Bot Schema for MariaDB
-- Run once: mysql -u root -p < schema.sql

CREATE DATABASE IF NOT EXISTS discordbot CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE discordbot;

-- ─── Guilds ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS guilds (
    guild_id         BIGINT UNSIGNED  NOT NULL PRIMARY KEY,
    guild_name       VARCHAR(100)     NOT NULL,
    prefix           VARCHAR(10)      NOT NULL DEFAULT '!',
    -- Verification
    verify_channel   BIGINT UNSIGNED  DEFAULT NULL,
    verified_role    BIGINT UNSIGNED  DEFAULT NULL,
    verify_method    ENUM('button','captcha','reaction') NOT NULL DEFAULT 'button',
    -- Tickets
    ticket_category  BIGINT UNSIGNED  DEFAULT NULL,
    ticket_log_chan  BIGINT UNSIGNED  DEFAULT NULL,
    support_role     BIGINT UNSIGNED  DEFAULT NULL,
    ticket_counter   INT UNSIGNED     NOT NULL DEFAULT 0,
    -- Moderation
    mod_log_channel  BIGINT UNSIGNED  DEFAULT NULL,
    mute_role        BIGINT UNSIGNED  DEFAULT NULL,
    -- Meta
    joined_at        DATETIME         NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at       DATETIME         NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- ─── Members ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS members (
    id               BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT PRIMARY KEY,
    user_id          BIGINT UNSIGNED  NOT NULL,
    guild_id         BIGINT UNSIGNED  NOT NULL,
    username         VARCHAR(100)     NOT NULL,
    is_verified      TINYINT(1)       NOT NULL DEFAULT 0,
    verified_at      DATETIME         DEFAULT NULL,
    total_warnings   INT UNSIGNED     NOT NULL DEFAULT 0,
    is_muted         TINYINT(1)       NOT NULL DEFAULT 0,
    mute_expires     DATETIME         DEFAULT NULL,
    joined_at        DATETIME         NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at       DATETIME         NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uk_user_guild (user_id, guild_id),
    FOREIGN KEY (guild_id) REFERENCES guilds(guild_id) ON DELETE CASCADE
);

-- ─── Warnings ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS warnings (
    id               BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT PRIMARY KEY,
    user_id          BIGINT UNSIGNED  NOT NULL,
    guild_id         BIGINT UNSIGNED  NOT NULL,
    moderator_id     BIGINT UNSIGNED  NOT NULL,
    reason           TEXT             NOT NULL,
    created_at       DATETIME         NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ─── Ticket Categories ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ticket_categories (
    id               INT UNSIGNED     NOT NULL AUTO_INCREMENT PRIMARY KEY,
    guild_id         BIGINT UNSIGNED  NOT NULL,
    name             VARCHAR(50)      NOT NULL,
    emoji            VARCHAR(10)      NOT NULL DEFAULT '🎫',
    description      VARCHAR(200)     DEFAULT NULL,
    support_role     BIGINT UNSIGNED  DEFAULT NULL,
    sort_order       INT              NOT NULL DEFAULT 0,
    FOREIGN KEY (guild_id) REFERENCES guilds(guild_id) ON DELETE CASCADE
);

-- ─── Tickets ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS tickets (
    id               BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT PRIMARY KEY,
    ticket_number    INT UNSIGNED     NOT NULL,
    guild_id         BIGINT UNSIGNED  NOT NULL,
    channel_id       BIGINT UNSIGNED  DEFAULT NULL UNIQUE,  -- NULL for website tickets
    creator_id       BIGINT UNSIGNED  NOT NULL,
    category_id      INT UNSIGNED     DEFAULT NULL,
    assigned_to      BIGINT UNSIGNED  DEFAULT NULL,
    subject          VARCHAR(200)     DEFAULT NULL,
    priority         ENUM('low','normal','high','urgent') NOT NULL DEFAULT 'normal',
    status           ENUM('open','pending','closed') NOT NULL DEFAULT 'open',
    close_reason     TEXT             DEFAULT NULL,
    closed_by        BIGINT UNSIGNED  DEFAULT NULL,
    rating           TINYINT UNSIGNED DEFAULT NULL,
    created_at       DATETIME         NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at       DATETIME         NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    closed_at        DATETIME         DEFAULT NULL,
    FOREIGN KEY (guild_id) REFERENCES guilds(guild_id) ON DELETE CASCADE,
    FOREIGN KEY (category_id) REFERENCES ticket_categories(id) ON DELETE SET NULL
);

-- ─── Ticket Messages (transcript) ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ticket_messages (
    id               BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT PRIMARY KEY,
    ticket_id        BIGINT UNSIGNED  NOT NULL,
    author_id        BIGINT UNSIGNED  NOT NULL,
    author_name      VARCHAR(100)     NOT NULL,
    author_avatar    VARCHAR(300)     DEFAULT NULL,
    content          TEXT             NOT NULL,
    is_staff         TINYINT(1)       NOT NULL DEFAULT 0,
    sent_at          DATETIME         NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE CASCADE
);

-- ─── Ticket Notes (staff only) ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ticket_notes (
    id               BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT PRIMARY KEY,
    ticket_id        BIGINT UNSIGNED  NOT NULL,
    author_id        BIGINT UNSIGNED  NOT NULL,
    author_name      VARCHAR(100)     NOT NULL,
    content          TEXT             NOT NULL,
    created_at       DATETIME         NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE CASCADE
);

-- ─── Web Sessions (dashboard auth) ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS web_sessions (
    id               VARCHAR(64)      NOT NULL PRIMARY KEY,
    user_id          BIGINT UNSIGNED  NOT NULL,
    username         VARCHAR(100)     NOT NULL,
    avatar           VARCHAR(300)     DEFAULT NULL,
    access_token     VARCHAR(100)     NOT NULL,
    guilds_json      LONGTEXT         DEFAULT NULL,
    created_at       DATETIME         NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at       DATETIME         NOT NULL
);

-- ─── Invite Tracking ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS bot_invites (
    id               INT UNSIGNED     NOT NULL AUTO_INCREMENT PRIMARY KEY,
    invited_by       BIGINT UNSIGNED  NOT NULL,
    guild_id         BIGINT UNSIGNED  NOT NULL,
    invited_at       DATETIME         NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uk_guild (guild_id)
);
