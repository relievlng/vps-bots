// Routes that don't use a login: the license API for bots and GitHub's push webhook.
import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv } from "../env";
import { sha256hex, SNOWFLAKE } from "../lib/util";
import { licenseForGuild, toLicense, extendExpiry, subEvent, EFFECTIVE_STATUS_SQL, ACTIVE_SQL } from "../lib/subs";
import { verifyWebhook } from "../lib/github";
import { startJob } from "../lib/jobs";

export const pub = new Hono<AppEnv>();

// ---- License API (/api/v1) ----------------------------------------------------------------------------------------------
// Authorization: Bearer bcp_...  (made on the Subscriptions > API keys page; each key belongs to one product)
async function apiProduct(c: Context<AppEnv>): Promise<string | null> {
  const auth = c.req.header("authorization") || "";
  const key = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!key.startsWith("bcp_")) return null;
  const row = await c.env.DB.prepare("SELECT id, product_id, last_used_at FROM api_keys WHERE key_hash = ? AND revoked = 0")
    .bind(await sha256hex(key)).first<{ id: number; product_id: string; last_used_at: number | null }>();
  if (!row) return null;
  if (!row.last_used_at || Date.now() - row.last_used_at > 300_000) {
    c.executionCtx.waitUntil(c.env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").bind(Date.now(), row.id).run());
  }
  return row.product_id;
}

const unauthorized = (c: Context) => c.json({ error: "Missing or invalid API key" }, 401);

/** GET /api/v1/license/:guildId - is this Discord server licensed for the API key's product? */
pub.get("/v1/license/:guildId", async (c) => {
  const product = await apiProduct(c);
  if (!product) return unauthorized(c);
  const guildId = c.req.param("guildId");
  if (!SNOWFLAKE.test(guildId)) return c.json({ error: "guildId must be a Discord server ID" }, 400);
  return c.json(await licenseForGuild(c.env, product, guildId));
});

/** POST /api/v1/license/redeem {code, guild_id?, discord_user_id?, discord_username?} - use a key */
pub.post("/v1/license/redeem", async (c) => {
  const product = await apiProduct(c);
  if (!product) return unauthorized(c);
  const b = await c.req.json<any>().catch(() => ({}));
  const code = String(b.code || "").trim().toUpperCase();
  const guildId = b.guild_id ? String(b.guild_id) : null;
  const userId = b.discord_user_id ? String(b.discord_user_id) : null;
  if (!code) return c.json({ ok: false, error: "code is required" }, 400);
  if ((guildId && !SNOWFLAKE.test(guildId)) || (userId && !SNOWFLAKE.test(userId))) return c.json({ ok: false, error: "IDs must be Discord IDs" }, 400);

  const db = c.env.DB;
  const key = await db.prepare("SELECT * FROM license_keys WHERE code = ? AND product_id = ?").bind(code, product).first<any>();
  if (!key || key.status === "revoked") return c.json({ ok: false, error: "That key doesn't exist or was cancelled." }, 404);
  if (key.status === "redeemed") return c.json({ ok: false, error: "That key has already been used." }, 409);

  const now = Date.now();
  // Claim the key first, so it can't be used twice at the same time
  const claim = await db.prepare("UPDATE license_keys SET status = 'redeemed', redeemed_at = ?, redeemed_by = ?, redeemed_guild = ? WHERE code = ? AND status = 'unused'")
    .bind(now, userId, guildId, code).run();
  if (!claim.meta.changes) return c.json({ ok: false, error: "That key has already been used." }, 409);

  let customerId: number | null = null;
  if (userId) {
    const cu = await db.prepare("SELECT id FROM customers WHERE discord_id = ?").bind(userId).first<{ id: number }>();
    customerId = cu?.id ?? Number((await db.prepare("INSERT INTO customers (name, discord_id, notes, created_at) VALUES (?, ?, 'Added when redeeming a key', ?)")
      .bind(String(b.discord_username || `Discord ${userId}`).slice(0, 100), userId, now).run()).meta.last_row_id);
  }

  // Same product + server + plan still running: add the time to it. Otherwise start a new subscription.
  const existing = guildId ? await db.prepare(
    `SELECT s.* FROM subscriptions s WHERE s.product_id = ?2 AND s.guild_id = ?3 AND COALESCE(s.plan_id, 0) = ?4 AND ${ACTIVE_SQL}
     ORDER BY s.expires_at IS NULL DESC, s.expires_at DESC LIMIT 1`,
  ).bind(now, product, guildId, key.plan_id ?? 0).first<any>() : null;

  let subId: number;
  if (existing) {
    if (existing.expires_at === null) {
      await db.prepare("UPDATE license_keys SET status = 'unused', redeemed_at = NULL, redeemed_by = NULL, redeemed_guild = NULL WHERE code = ?").bind(code).run();
      return c.json({ ok: false, error: "This server already has a lifetime plan." }, 409);
    }
    subId = existing.id;
    await db.prepare("UPDATE subscriptions SET expires_at = ?, status = CASE WHEN status = 'trial' THEN 'active' ELSE status END, reminded = 0, updated_at = ? WHERE id = ?")
      .bind(extendExpiry(existing.expires_at, key.duration_days, now), now, subId).run();
    await subEvent(c.env, subId, userId, "extended with key", { code, days: key.duration_days });
  } else {
    const plan = key.plan_id ? await db.prepare("SELECT * FROM plans WHERE id = ?").bind(key.plan_id).first<any>() : null;
    const res = await db.prepare(
      `INSERT INTO subscriptions (customer_id, product_id, plan_id, status, guild_id, starts_at, expires_at, price_cents, currency, notes, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(customerId, product, key.plan_id, guildId, now, key.duration_days > 0 ? now + key.duration_days * 86400_000 : null,
      plan?.price_cents ?? null, plan?.currency ?? null, `Key ${code}`, now, now).run();
    subId = Number(res.meta.last_row_id);
    await subEvent(c.env, subId, userId, "created with key", { code, days: key.duration_days });
  }
  await db.prepare("UPDATE license_keys SET subscription_id = ? WHERE code = ?").bind(subId, code).run();
  const row = await db.prepare(
    `SELECT s.id, s.guild_id, s.expires_at, ${EFFECTIVE_STATUS_SQL} AS status, p.id AS plan_id, p.name AS plan_name, p.features
     FROM subscriptions s LEFT JOIN plans p ON p.id = s.plan_id WHERE s.id = ?2`,
  ).bind(now, subId).first<any>();
  return c.json({ ok: true, license: toLicense(product, row) });
});

/** POST /api/v1/license/key {code} - status of a key and what it unlocked (for licenses tied to a key, not a server) */
pub.post("/v1/license/key", async (c) => {
  const product = await apiProduct(c);
  if (!product) return unauthorized(c);
  const b = await c.req.json<any>().catch(() => ({}));
  const code = String(b.code || "").trim().toUpperCase();
  const key = await c.env.DB.prepare("SELECT code, status, plan_id, duration_days, subscription_id, redeemed_at FROM license_keys WHERE code = ? AND product_id = ?")
    .bind(code, product).first<any>();
  if (!key) return c.json({ exists: false, active: false });
  if (!key.subscription_id) return c.json({ exists: true, key_status: key.status, active: false });
  const now = Date.now();
  const row = await c.env.DB.prepare(
    `SELECT s.id, s.guild_id, s.expires_at, ${EFFECTIVE_STATUS_SQL} AS status, ${ACTIVE_SQL} AS is_active, p.id AS plan_id, p.name AS plan_name, p.features
     FROM subscriptions s LEFT JOIN plans p ON p.id = s.plan_id WHERE s.id = ?2`,
  ).bind(now, key.subscription_id).first<any>();
  if (!row || !row.is_active) return c.json({ exists: true, key_status: key.status, active: false, status: row?.status ?? null });
  return c.json({ exists: true, key_status: key.status, ...toLicense(product, row) });
});

// ---- GitHub push webhook -------------------------------------------------------------------------------------------------
pub.post("/github/webhook", async (c) => {
  const raw = await c.req.text();
  if (!(await verifyWebhook(c.env, raw, c.req.header("x-hub-signature-256")))) return c.json({ error: "bad signature" }, 401);
  const event = c.req.header("x-github-event");
  if (event === "ping") return c.json({ ok: true, pong: true });
  if (event !== "push") return c.json({ ok: true, ignored: event });

  const payload = JSON.parse(raw);
  const repo: string = payload.repository?.full_name || "";
  const branch = String(payload.ref || "").replace(/^refs\/heads\//, "");
  if (payload.deleted || !repo) return c.json({ ok: true, ignored: "deleted ref" });

  const { results } = await c.env.DB.prepare(
    "SELECT bot_id FROM bot_settings WHERE lower(repo) = lower(?) AND auto_deploy = 1 AND (branch IS NULL OR branch = ?)",
  ).bind(repo, branch).all<{ bot_id: string }>();

  const started: unknown[] = [];
  for (const { bot_id } of results) {
    try {
      const job = await startJob(c.env, {
        botId: bot_id, action: "update", trigger: "webhook",
        user: { id: "github", username: `GitHub (${payload.pusher?.name || payload.sender?.login || "push"})`, avatar: null, role: "admin" },
        commitFrom: payload.before || null, commitMessage: payload.head_commit?.message?.split("\n")[0]?.slice(0, 200) || null,
      });
      started.push({ bot: bot_id, job: job.id });
    } catch (e: any) {
      started.push({ bot: bot_id, error: e.message });
    }
  }
  await c.env.DB.prepare("INSERT INTO audit_log (at, username, action, target, detail) VALUES (?, 'GitHub', 'github.push', ?, ?)")
    .bind(Date.now(), `${repo}@${branch}`, JSON.stringify({ commit: payload.after?.slice(0, 7), deploys: started })).run();
  return c.json({ ok: true, deploys: started }, 202);
});
