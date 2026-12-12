-- Bot Control panel: D1 schema. All times are unix milliseconds.

-- ---- People and access --------------------------------------------------------------------------------------------
CREATE TABLE users (
  id          TEXT PRIMARY KEY,                       -- Discord user id
  username    TEXT NOT NULL DEFAULT '',
  avatar      TEXT,
  role        TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('owner', 'admin', 'viewer')),
  added_by    TEXT,
  created_at  INTEGER NOT NULL,
  last_login  INTEGER
);

CREATE TABLE sessions (
  id          TEXT PRIMARY KEY,                       -- sha256 of the cookie token
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  ip          TEXT,
  user_agent  TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  user_id     TEXT,
  username    TEXT,
  action      TEXT NOT NULL,
  target      TEXT,
  detail      TEXT,
  ip          TEXT
);
CREATE INDEX idx_audit_at ON audit_log(at DESC);

CREATE TABLE settings (
  key         TEXT PRIMARY KEY,
  value       TEXT
);

-- ---- Bots ------------------------------------------------------------------------------------------------------------
-- Panel-side settings per bot (the bots themselves are defined on the VPS, in agent/bots.json)
CREATE TABLE bot_settings (
  bot_id        TEXT PRIMARY KEY,
  auto_deploy   INTEGER NOT NULL DEFAULT 0,
  repo          TEXT,                                 -- owner/name on GitHub
  branch        TEXT,
  webhook_id    INTEGER,
  alerts        INTEGER NOT NULL DEFAULT 1,
  notes         TEXT,
  last_state    TEXT,
  last_state_at INTEGER,
  updated_at    INTEGER
);

-- Every start / stop / restart / update / link, from the panel or a GitHub push
CREATE TABLE jobs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id        TEXT UNIQUE,                          -- the agent's job id
  bot_id        TEXT NOT NULL,
  action        TEXT NOT NULL,
  trigger       TEXT NOT NULL DEFAULT 'manual',       -- manual | webhook
  user_id       TEXT,
  username      TEXT,
  status        TEXT NOT NULL DEFAULT 'running',      -- running | success | failed
  commit_from   TEXT,
  commit_to     TEXT,
  commit_message TEXT,
  error         TEXT,
  log           TEXT,
  started_at    INTEGER NOT NULL,
  finished_at   INTEGER
);
CREATE INDEX idx_jobs_bot ON jobs(bot_id, started_at DESC);
CREATE INDEX idx_jobs_started ON jobs(started_at DESC);

-- Snapshots taken by the cron every 5 minutes
CREATE TABLE metrics (
  at            INTEGER PRIMARY KEY,
  agent_ok      INTEGER NOT NULL,
  cpu           REAL,
  mem_used      INTEGER,
  mem_total     INTEGER,
  disk_used     INTEGER,
  disk_total    INTEGER,
  bots_running  INTEGER,
  bots_total    INTEGER
);

CREATE TABLE bot_status (
  bot_id        TEXT NOT NULL,
  at            INTEGER NOT NULL,
  state         TEXT NOT NULL,
  cpu           REAL,
  memory        INTEGER,
  PRIMARY KEY (bot_id, at)
);

-- ---- Subscriptions --------------------------------------------------------------------------------------------------
CREATE TABLE products (
  id            TEXT PRIMARY KEY,                     -- slug, e.g. server-manager
  name          TEXT NOT NULL,
  description   TEXT,
  bot_id        TEXT,                                 -- the VPS bot this is sold for (optional)
  key_prefix    TEXT NOT NULL DEFAULT 'KEY',
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL
);

CREATE TABLE plans (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id    TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  price_cents   INTEGER NOT NULL DEFAULT 0,
  currency      TEXT NOT NULL DEFAULT 'USD',
  period        TEXT NOT NULL DEFAULT 'month' CHECK (period IN ('month', 'year', 'lifetime', 'custom')),
  duration_days INTEGER NOT NULL DEFAULT 30,          -- 0 = lifetime
  features      TEXT,                                 -- JSON array of strings, returned by the license API
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL
);
CREATE INDEX idx_plans_product ON plans(product_id);

CREATE TABLE customers (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  email         TEXT,
  discord_id    TEXT,
  notes         TEXT,
  created_at    INTEGER NOT NULL
);
CREATE INDEX idx_customers_discord ON customers(discord_id);

CREATE TABLE subscriptions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id   INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  product_id    TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  plan_id       INTEGER REFERENCES plans(id) ON DELETE SET NULL,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'trial', 'past_due', 'cancelled', 'expired')),
  guild_id      TEXT,                                 -- Discord server the subscription is for (optional)
  starts_at     INTEGER NOT NULL,
  expires_at    INTEGER,                              -- NULL = lifetime
  auto_renew    INTEGER NOT NULL DEFAULT 0,
  price_cents   INTEGER,
  currency      TEXT,
  notes         TEXT,
  reminded      INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  cancelled_at  INTEGER
);
CREATE INDEX idx_subs_product ON subscriptions(product_id, status);
CREATE INDEX idx_subs_guild ON subscriptions(product_id, guild_id);
CREATE INDEX idx_subs_customer ON subscriptions(customer_id);
CREATE INDEX idx_subs_expires ON subscriptions(expires_at);

CREATE TABLE license_keys (
  code          TEXT PRIMARY KEY,
  product_id    TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  plan_id       INTEGER REFERENCES plans(id) ON DELETE SET NULL,
  duration_days INTEGER NOT NULL DEFAULT 30,          -- 0 = lifetime
  status        TEXT NOT NULL DEFAULT 'unused' CHECK (status IN ('unused', 'redeemed', 'revoked')),
  note          TEXT,
  created_by    TEXT,
  created_at    INTEGER NOT NULL,
  redeemed_at   INTEGER,
  redeemed_by   TEXT,
  redeemed_guild TEXT,
  subscription_id INTEGER REFERENCES subscriptions(id) ON DELETE SET NULL
);
CREATE INDEX idx_keys_product ON license_keys(product_id, status);

CREATE TABLE payments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id INTEGER REFERENCES subscriptions(id) ON DELETE SET NULL,
  customer_id   INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  product_id    TEXT,
  amount_cents  INTEGER NOT NULL,
  currency      TEXT NOT NULL DEFAULT 'USD',
  method        TEXT,
  reference     TEXT,
  note          TEXT,
  paid_at       INTEGER NOT NULL,
  created_by    TEXT
);
CREATE INDEX idx_payments_paid ON payments(paid_at DESC);

CREATE TABLE subscription_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id INTEGER NOT NULL,
  at            INTEGER NOT NULL,
  actor         TEXT,
  action        TEXT NOT NULL,
  detail        TEXT
);
CREATE INDEX idx_sub_events ON subscription_events(subscription_id, at DESC);

-- Keys the bots use to call the license API (/api/v1/...)
CREATE TABLE api_keys (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id    TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  key_hash      TEXT NOT NULL UNIQUE,
  prefix        TEXT NOT NULL,
  created_by    TEXT,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER,
  revoked       INTEGER NOT NULL DEFAULT 0
);
