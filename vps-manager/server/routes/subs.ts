// Subscriptions for every bot: products, plans, customers, subscriptions, license keys, payments, API keys.
import { Hono } from "hono";
import type { AppEnv } from "../env";
import { audit, body, bool, fail, int, licenseCode, randomHex, requireRole, sha256hex, SNOWFLAKE, str } from "../lib/util";
import { ACTIVE_SQL, DAY, EFFECTIVE_STATUS_SQL, extendExpiry, subEvent } from "../lib/subs";

export const subs = new Hono<AppEnv>();

const SLUG = /^[a-z0-9][a-z0-9-]{1,40}$/;
const PREFIX = /^[A-Z0-9]{2,10}$/;
const CURRENCY = /^[A-Z]{3}$/;
const PERIODS = ["month", "year", "lifetime", "custom"];
const actor = (c: any) => c.get("user").username as string;

function money(v: unknown, field: string): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Math.round(Number(v) * 100);
  if (!Number.isFinite(n) || n < 0 || n > 1e10) fail(422, `${field} must be an amount like 9.99`);
  return n;
}

// ---- stats ------------------------------------------------------------------------------------------------------------
subs.get("/subs/stats", async (c) => {
  const db = c.env.DB;
  const now = Date.now();
  const [byProduct, mrr, revenue30, revenueAll, months, expiring, counts, recent] = await db.batch([
    db.prepare(`SELECT pr.id, pr.name, COUNT(s.id) AS active FROM products pr
      LEFT JOIN subscriptions s ON s.product_id = pr.id AND ${ACTIVE_SQL} GROUP BY pr.id ORDER BY pr.name`).bind(now),
    db.prepare(`SELECT COALESCE(s.currency, p.currency, 'USD') AS currency,
      SUM(CASE p.period WHEN 'month' THEN COALESCE(s.price_cents, p.price_cents)
                        WHEN 'year' THEN COALESCE(s.price_cents, p.price_cents) / 12.0 ELSE 0 END) AS mrr
      FROM subscriptions s JOIN plans p ON p.id = s.plan_id
      WHERE ${ACTIVE_SQL} AND s.status IN ('active', 'past_due') AND s.auto_renew = 1 GROUP BY 1`).bind(now),
    db.prepare("SELECT currency, SUM(amount_cents) AS total FROM payments WHERE paid_at >= ? GROUP BY currency").bind(now - 30 * DAY),
    db.prepare("SELECT currency, SUM(amount_cents) AS total, COUNT(*) AS n FROM payments GROUP BY currency"),
    db.prepare(`SELECT strftime('%Y-%m', paid_at / 1000, 'unixepoch') AS month, currency, SUM(amount_cents) AS total
      FROM payments WHERE paid_at >= ? GROUP BY 1, 2 ORDER BY 1`).bind(now - 365 * DAY),
    db.prepare(`SELECT s.id, s.expires_at, s.guild_id, s.product_id, pr.name AS product_name, p.name AS plan_name, cu.name AS customer_name
      FROM subscriptions s JOIN products pr ON pr.id = s.product_id LEFT JOIN plans p ON p.id = s.plan_id
      LEFT JOIN customers cu ON cu.id = s.customer_id
      WHERE ${ACTIVE_SQL} AND s.expires_at IS NOT NULL AND s.expires_at < ?2 ORDER BY s.expires_at LIMIT 10`).bind(now, now + 7 * DAY),
    db.prepare(`SELECT
      (SELECT COUNT(*) FROM subscriptions s WHERE ${ACTIVE_SQL}) AS active,
      (SELECT COUNT(*) FROM subscriptions s WHERE ${ACTIVE_SQL} AND s.status = 'trial') AS trials,
      (SELECT COUNT(*) FROM subscriptions s WHERE s.created_at >= ?2) AS new30,
      (SELECT COUNT(*) FROM customers) AS customers,
      (SELECT COUNT(*) FROM license_keys WHERE status = 'unused') AS unused_keys,
      (SELECT COUNT(*) FROM products) AS products`).bind(now, now - 30 * DAY),
    db.prepare(`SELECT e.*, s.product_id FROM subscription_events e JOIN subscriptions s ON s.id = e.subscription_id
      ORDER BY e.at DESC LIMIT 10`),
  ]);
  return c.json({
    byProduct: byProduct.results, mrr: mrr.results, revenue30: revenue30.results, revenueAll: revenueAll.results,
    months: months.results, expiring: expiring.results, counts: counts.results[0], recent: recent.results,
  });
});

// ---- products -------------------------------------------------------------------------------------------------------
subs.get("/products", async (c) => {
  const now = Date.now();
  const { results } = await c.env.DB.prepare(
    `SELECT pr.*, (SELECT COUNT(*) FROM subscriptions s WHERE s.product_id = pr.id AND ${ACTIVE_SQL}) AS active_subs,
       (SELECT COUNT(*) FROM plans p WHERE p.product_id = pr.id) AS plan_count
     FROM products pr ORDER BY pr.name`,
  ).bind(now).all();
  const plans = await c.env.DB.prepare("SELECT * FROM plans ORDER BY product_id, price_cents").all();
  return c.json({ products: results, plans: plans.results });
});

subs.post("/products", async (c) => {
  requireRole(c, "admin");
  const b = await body<any>(c);
  const id = str(b.id, "ID", { required: true, pattern: SLUG })!;
  const prefix = (str(b.key_prefix, "Key prefix", { pattern: PREFIX }) || id.replace(/[^a-z0-9]/g, "").slice(0, 6).toUpperCase() || "KEY");
  const exists = await c.env.DB.prepare("SELECT 1 FROM products WHERE id = ?").bind(id).first();
  if (exists) fail(409, "A product with that ID already exists");
  await c.env.DB.prepare("INSERT INTO products (id, name, description, bot_id, key_prefix, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)")
    .bind(id, str(b.name, "Name", { required: true, max: 80 }), str(b.description, "Description", { max: 500 }),
      str(b.bot_id, "Bot", { max: 41 }), prefix, Date.now()).run();
  await audit(c, "product.create", id);
  return c.json({ ok: true, id });
});

subs.patch("/products/:id", async (c) => {
  requireRole(c, "admin");
  const id = c.req.param("id");
  const b = await body<any>(c);
  const cur = await c.env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(id).first<any>();
  if (!cur) fail(404, "No such product");
  await c.env.DB.prepare("UPDATE products SET name = ?, description = ?, bot_id = ?, key_prefix = ?, active = ? WHERE id = ?").bind(
    b.name !== undefined ? str(b.name, "Name", { required: true, max: 80 }) : cur.name,
    b.description !== undefined ? str(b.description, "Description", { max: 500 }) : cur.description,
    b.bot_id !== undefined ? str(b.bot_id, "Bot", { max: 41 }) : cur.bot_id,
    b.key_prefix !== undefined ? str(b.key_prefix, "Key prefix", { required: true, pattern: PREFIX }) : cur.key_prefix,
    b.active !== undefined ? bool(b.active) : cur.active, id).run();
  await audit(c, "product.update", id, b);
  return c.json({ ok: true });
});

subs.delete("/products/:id", async (c) => {
  requireRole(c, "owner");
  const id = c.req.param("id");
  const used = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM subscriptions WHERE product_id = ?").bind(id).first<{ n: number }>();
  if (used && used.n > 0) fail(409, "This product has subscriptions. Turn it off instead of deleting it.");
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM license_keys WHERE product_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM api_keys WHERE product_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM plans WHERE product_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM products WHERE id = ?").bind(id),
  ]);
  await audit(c, "product.delete", id);
  return c.json({ ok: true });
});

// ---- plans ------------------------------------------------------------------------------------------------------------
function planFields(b: any) {
  const period = str(b.period, "Period", { required: true })!;
  if (!PERIODS.includes(period)) fail(422, "Period must be month, year, lifetime or custom");
  const days = period === "lifetime" ? 0 : period === "month" ? 30 : period === "year" ? 365
    : int(b.duration_days, "Length (days)", { min: 1, max: 36500, required: true })!;
  const features = Array.isArray(b.features) ? b.features : String(b.features || "").split("\n");
  return {
    name: str(b.name, "Name", { required: true, max: 60 }),
    price_cents: money(b.price, "Price") ?? 0,
    currency: (str(b.currency, "Currency", { pattern: CURRENCY }) || "USD"),
    period, duration_days: days,
    features: JSON.stringify(features.map((f: unknown) => String(f).trim()).filter(Boolean).slice(0, 50)),
    active: b.active === undefined ? 1 : bool(b.active),
  };
}

subs.post("/plans", async (c) => {
  requireRole(c, "admin");
  const b = await body<any>(c);
  const productId = str(b.product_id, "Product", { required: true })!;
  if (!(await c.env.DB.prepare("SELECT 1 FROM products WHERE id = ?").bind(productId).first())) fail(404, "No such product");
  const f = planFields(b);
  const res = await c.env.DB.prepare("INSERT INTO plans (product_id, name, price_cents, currency, period, duration_days, features, active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(productId, f.name, f.price_cents, f.currency, f.period, f.duration_days, f.features, f.active, Date.now()).run();
  await audit(c, "plan.create", productId, f.name);
  return c.json({ ok: true, id: res.meta.last_row_id });
});

subs.patch("/plans/:id", async (c) => {
  requireRole(c, "admin");
  const id = int(c.req.param("id"), "id", { required: true });
  const f = planFields(await body<any>(c));
  await c.env.DB.prepare("UPDATE plans SET name = ?, price_cents = ?, currency = ?, period = ?, duration_days = ?, features = ?, active = ? WHERE id = ?")
    .bind(f.name, f.price_cents, f.currency, f.period, f.duration_days, f.features, f.active, id).run();
  await audit(c, "plan.update", String(id), f.name);
  return c.json({ ok: true });
});

subs.delete("/plans/:id", async (c) => {
  requireRole(c, "admin");
  const id = int(c.req.param("id"), "id", { required: true });
  const used = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM subscriptions WHERE plan_id = ?").bind(id).first<{ n: number }>();
  if (used && used.n > 0) fail(409, "Subscriptions use this plan. Turn it off instead.");
  await c.env.DB.prepare("DELETE FROM plans WHERE id = ?").bind(id).run();
  await audit(c, "plan.delete", String(id));
  return c.json({ ok: true });
});

// ---- customers --------------------------------------------------------------------------------------------------------
subs.get("/customers", async (c) => {
  const q = str(c.req.query("q"), "Search", { max: 100 });
  const now = Date.now();
  let sql = `SELECT cu.*, (SELECT COUNT(*) FROM subscriptions s WHERE s.customer_id = cu.id AND ${ACTIVE_SQL}) AS active_subs,
    (SELECT COALESCE(SUM(amount_cents), 0) FROM payments WHERE customer_id = cu.id) AS paid_cents FROM customers cu`;
  const args: unknown[] = [now];
  if (q) {
    sql += " WHERE cu.name LIKE ?2 OR cu.email LIKE ?2 OR cu.discord_id = ?3";
    args.push(`%${q}%`, q);
  }
  sql += " ORDER BY cu.created_at DESC LIMIT 500";
  const { results } = await c.env.DB.prepare(sql).bind(...args).all();
  return c.json({ customers: results });
});

function customerFields(b: any) {
  return {
    name: str(b.name, "Name", { required: true, max: 100 }),
    email: str(b.email, "Email", { max: 200, pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/ }),
    discord_id: str(b.discord_id, "Discord ID", { pattern: SNOWFLAKE }),
    notes: str(b.notes, "Notes", { max: 2000 }),
  };
}

subs.post("/customers", async (c) => {
  requireRole(c, "admin");
  const f = customerFields(await body<any>(c));
  const res = await c.env.DB.prepare("INSERT INTO customers (name, email, discord_id, notes, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(f.name, f.email, f.discord_id, f.notes, Date.now()).run();
  await audit(c, "customer.create", String(res.meta.last_row_id), f.name);
  return c.json({ ok: true, id: res.meta.last_row_id });
});

subs.get("/customers/:id", async (c) => {
  const id = int(c.req.param("id"), "id", { required: true });
  const now = Date.now();
  const customer = await c.env.DB.prepare("SELECT * FROM customers WHERE id = ?").bind(id).first();
  if (!customer) fail(404, "No such customer");
  const [list, payments] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT s.*, ${EFFECTIVE_STATUS_SQL} AS status, pr.name AS product_name, p.name AS plan_name
      FROM subscriptions s JOIN products pr ON pr.id = s.product_id LEFT JOIN plans p ON p.id = s.plan_id
      WHERE s.customer_id = ?2 ORDER BY s.created_at DESC`).bind(now, id),
    c.env.DB.prepare("SELECT * FROM payments WHERE customer_id = ? ORDER BY paid_at DESC").bind(id),
  ]);
  return c.json({ customer, subscriptions: list.results, payments: payments.results });
});

subs.patch("/customers/:id", async (c) => {
  requireRole(c, "admin");
  const id = int(c.req.param("id"), "id", { required: true });
  const f = customerFields(await body<any>(c));
  await c.env.DB.prepare("UPDATE customers SET name = ?, email = ?, discord_id = ?, notes = ? WHERE id = ?")
    .bind(f.name, f.email, f.discord_id, f.notes, id).run();
  await audit(c, "customer.update", String(id), f.name);
  return c.json({ ok: true });
});

subs.delete("/customers/:id", async (c) => {
  requireRole(c, "owner");
  const id = int(c.req.param("id"), "id", { required: true });
  await c.env.DB.prepare("DELETE FROM customers WHERE id = ?").bind(id).run();
  await audit(c, "customer.delete", String(id));
  return c.json({ ok: true });
});

// ---- subscriptions ----------------------------------------------------------------------------------------------------
subs.get("/subscriptions", async (c) => {
  const now = Date.now();
  const { product, status, q } = c.req.query();
  const where: string[] = [];
  const args: unknown[] = [now];
  const arg = (v: unknown) => { args.push(v); return `?${args.length}`; };
  if (product) where.push(`s.product_id = ${arg(product)}`);
  if (status === "active") where.push(ACTIVE_SQL);
  else if (status === "expiring") where.push(`${ACTIVE_SQL} AND s.expires_at IS NOT NULL AND s.expires_at < ${arg(now + 7 * DAY)}`);
  else if (status && status !== "all") where.push(`${EFFECTIVE_STATUS_SQL} = ${arg(status)}`);
  if (q) {
    const like = arg(`%${q}%`);
    where.push(`(cu.name LIKE ${like} OR cu.email LIKE ${like} OR s.guild_id LIKE ${like} OR cu.discord_id LIKE ${like} OR s.notes LIKE ${like})`);
  }
  const { results } = await c.env.DB.prepare(
    `SELECT s.*, ${EFFECTIVE_STATUS_SQL} AS status, ${ACTIVE_SQL} AS is_active, pr.name AS product_name, p.name AS plan_name, p.period,
       cu.name AS customer_name, cu.discord_id AS customer_discord
     FROM subscriptions s JOIN products pr ON pr.id = s.product_id LEFT JOIN plans p ON p.id = s.plan_id
     LEFT JOIN customers cu ON cu.id = s.customer_id
     ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY s.created_at DESC LIMIT 1000`,
  ).bind(...args).all();
  return c.json({ subscriptions: results });
});

subs.get("/subscriptions/:id", async (c) => {
  const id = int(c.req.param("id"), "id", { required: true });
  const now = Date.now();
  const sub = await c.env.DB.prepare(
    `SELECT s.*, ${EFFECTIVE_STATUS_SQL} AS status, ${ACTIVE_SQL} AS is_active, pr.name AS product_name, p.name AS plan_name,
       cu.name AS customer_name, cu.email AS customer_email, cu.discord_id AS customer_discord
     FROM subscriptions s JOIN products pr ON pr.id = s.product_id LEFT JOIN plans p ON p.id = s.plan_id
     LEFT JOIN customers cu ON cu.id = s.customer_id WHERE s.id = ?2`,
  ).bind(now, id).first();
  if (!sub) fail(404, "No such subscription");
  const [events, payments, keys] = await c.env.DB.batch([
    c.env.DB.prepare("SELECT * FROM subscription_events WHERE subscription_id = ? ORDER BY at DESC LIMIT 100").bind(id),
    c.env.DB.prepare("SELECT * FROM payments WHERE subscription_id = ? ORDER BY paid_at DESC").bind(id),
    c.env.DB.prepare("SELECT * FROM license_keys WHERE subscription_id = ?").bind(id),
  ]);
  return c.json({ subscription: sub, events: events.results, payments: payments.results, keys: keys.results });
});

subs.post("/subscriptions", async (c) => {
  requireRole(c, "admin");
  const b = await body<any>(c);
  const db = c.env.DB;
  const now = Date.now();
  const productId = str(b.product_id, "Product", { required: true })!;
  const product = await db.prepare("SELECT * FROM products WHERE id = ?").bind(productId).first();
  if (!product) fail(404, "No such product");
  const planId = int(b.plan_id, "Plan");
  const plan = planId ? await db.prepare("SELECT * FROM plans WHERE id = ? AND product_id = ?").bind(planId, productId).first<any>() : null;
  if (planId && !plan) fail(404, "That plan isn't part of this product");

  let customerId = int(b.customer_id, "Customer");
  if (!customerId && b.customer?.name) {
    const f = customerFields(b.customer);
    const existing = f.discord_id ? await db.prepare("SELECT id FROM customers WHERE discord_id = ?").bind(f.discord_id).first<{ id: number }>() : null;
    customerId = existing?.id ?? Number((await db.prepare("INSERT INTO customers (name, email, discord_id, notes, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(f.name, f.email, f.discord_id, f.notes, now).run()).meta.last_row_id);
  }
  const status = str(b.status, "Status") || "active";
  if (!["active", "trial"].includes(status)) fail(422, "New subscriptions are active or trial");
  const startsAt = int(b.starts_at, "Start", { max: 1e14 }) ?? now;
  const days = int(b.duration_days, "Length (days)", { min: 0, max: 36500 }) ?? plan?.duration_days ?? 30;
  const expiresAt = days === 0 ? null : startsAt + days * DAY;
  const price = money(b.price, "Price") ?? plan?.price_cents ?? null;
  const currency = str(b.currency, "Currency", { pattern: CURRENCY }) || plan?.currency || "USD";
  const res = await db.prepare(
    `INSERT INTO subscriptions (customer_id, product_id, plan_id, status, guild_id, starts_at, expires_at, auto_renew, price_cents, currency, notes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(customerId, productId, planId, status, str(b.guild_id, "Server ID", { pattern: SNOWFLAKE }), startsAt, expiresAt,
    bool(b.auto_renew), price, currency, str(b.notes, "Notes", { max: 2000 }), now, now).run();
  const id = Number(res.meta.last_row_id);
  await subEvent(c.env, id, actor(c), "created", { plan: plan?.name, days, status });
  if (b.record_payment && price) {
    await db.prepare("INSERT INTO payments (subscription_id, customer_id, product_id, amount_cents, currency, method, reference, paid_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, customerId, productId, price, currency, str(b.payment_method, "Method", { max: 40 }), str(b.payment_reference, "Reference", { max: 200 }), now, actor(c)).run();
    await subEvent(c.env, id, actor(c), "payment", { amount: price, currency });
  }
  await audit(c, "subscription.create", String(id), { product: productId, plan: plan?.name, guild: b.guild_id });
  return c.json({ ok: true, id });
});

async function loadSub(c: any, id: number) {
  const s = await c.env.DB.prepare("SELECT * FROM subscriptions WHERE id = ?").bind(id).first();
  if (!s) fail(404, "No such subscription");
  return s as any;
}

subs.patch("/subscriptions/:id", async (c) => {
  requireRole(c, "admin");
  const id = int(c.req.param("id"), "id", { required: true })!;
  const cur = await loadSub(c, id);
  const b = await body<any>(c);
  const next = {
    plan_id: b.plan_id !== undefined ? int(b.plan_id, "Plan") : cur.plan_id,
    customer_id: b.customer_id !== undefined ? int(b.customer_id, "Customer") : cur.customer_id,
    guild_id: b.guild_id !== undefined ? str(b.guild_id, "Server ID", { pattern: SNOWFLAKE }) : cur.guild_id,
    expires_at: b.expires_at !== undefined ? int(b.expires_at, "Expiry", { max: 1e14 }) : cur.expires_at,
    auto_renew: b.auto_renew !== undefined ? bool(b.auto_renew) : cur.auto_renew,
    price_cents: b.price !== undefined ? money(b.price, "Price") : cur.price_cents,
    notes: b.notes !== undefined ? str(b.notes, "Notes", { max: 2000 }) : cur.notes,
    status: b.status !== undefined ? str(b.status, "Status", { required: true }) : cur.status,
  };
  if (!["active", "trial", "past_due", "cancelled", "expired"].includes(next.status)) fail(422, "Unknown status");
  await c.env.DB.prepare(
    "UPDATE subscriptions SET plan_id = ?, customer_id = ?, guild_id = ?, expires_at = ?, auto_renew = ?, price_cents = ?, notes = ?, status = ?, reminded = 0, updated_at = ? WHERE id = ?",
  ).bind(next.plan_id, next.customer_id, next.guild_id, next.expires_at, next.auto_renew, next.price_cents, next.notes, next.status, Date.now(), id).run();
  await subEvent(c.env, id, actor(c), "edited", b);
  await audit(c, "subscription.update", String(id), b);
  return c.json({ ok: true });
});

subs.post("/subscriptions/:id/extend", async (c) => {
  requireRole(c, "admin");
  const id = int(c.req.param("id"), "id", { required: true })!;
  const cur = await loadSub(c, id);
  const b = await body<any>(c);
  const days = int(b.days, "Days", { min: 0, max: 36500, required: true })!;
  if (cur.expires_at === null && cur.status !== "cancelled") fail(409, "This subscription is already lifetime");
  const expires = extendExpiry(cur.expires_at, days);
  await c.env.DB.prepare("UPDATE subscriptions SET expires_at = ?, status = CASE WHEN status IN ('expired', 'cancelled', 'past_due') THEN 'active' ELSE status END, cancelled_at = NULL, reminded = 0, updated_at = ? WHERE id = ?")
    .bind(expires, Date.now(), id).run();
  const price = money(b.payment, "Payment");
  if (price) {
    await c.env.DB.prepare("INSERT INTO payments (subscription_id, customer_id, product_id, amount_cents, currency, method, reference, paid_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, cur.customer_id, cur.product_id, price, cur.currency || "USD", str(b.payment_method, "Method", { max: 40 }), str(b.payment_reference, "Reference", { max: 200 }), Date.now(), actor(c)).run();
  }
  await subEvent(c.env, id, actor(c), days === 0 ? "made lifetime" : "extended", { days, expires_at: expires, payment: price });
  await audit(c, "subscription.extend", String(id), { days });
  return c.json({ ok: true, expires_at: expires });
});

subs.post("/subscriptions/:id/cancel", async (c) => {
  requireRole(c, "admin");
  const id = int(c.req.param("id"), "id", { required: true })!;
  await loadSub(c, id);
  const b = await body<any>(c);
  const now = Date.now();
  if (b.immediately) {
    await c.env.DB.prepare("UPDATE subscriptions SET status = 'cancelled', auto_renew = 0, expires_at = ?, cancelled_at = ?, updated_at = ? WHERE id = ?").bind(now, now, now, id).run();
  } else {
    await c.env.DB.prepare("UPDATE subscriptions SET status = 'cancelled', auto_renew = 0, cancelled_at = ?, updated_at = ? WHERE id = ?").bind(now, now, id).run();
  }
  await subEvent(c.env, id, actor(c), b.immediately ? "revoked" : "cancelled", b.reason ? String(b.reason).slice(0, 300) : undefined);
  await audit(c, b.immediately ? "subscription.revoke" : "subscription.cancel", String(id));
  return c.json({ ok: true });
});

subs.delete("/subscriptions/:id", async (c) => {
  requireRole(c, "owner");
  const id = int(c.req.param("id"), "id", { required: true })!;
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE license_keys SET subscription_id = NULL WHERE subscription_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM subscription_events WHERE subscription_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM subscriptions WHERE id = ?").bind(id),
  ]);
  await audit(c, "subscription.delete", String(id));
  return c.json({ ok: true });
});

// ---- license keys -----------------------------------------------------------------------------------------------------
subs.get("/keys", async (c) => {
  const { product, status } = c.req.query();
  const where: string[] = [];
  const args: unknown[] = [];
  if (product) { where.push("k.product_id = ?"); args.push(product); }
  if (status && status !== "all") { where.push("k.status = ?"); args.push(status); }
  const { results } = await c.env.DB.prepare(
    `SELECT k.*, pr.name AS product_name, p.name AS plan_name FROM license_keys k JOIN products pr ON pr.id = k.product_id
     LEFT JOIN plans p ON p.id = k.plan_id ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY k.created_at DESC LIMIT 1000`,
  ).bind(...args).all();
  return c.json({ keys: results });
});

subs.post("/keys", async (c) => {
  requireRole(c, "admin");
  const b = await body<any>(c);
  const productId = str(b.product_id, "Product", { required: true })!;
  const product = await c.env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(productId).first<any>();
  if (!product) fail(404, "No such product");
  const planId = int(b.plan_id, "Plan");
  const plan = planId ? await c.env.DB.prepare("SELECT * FROM plans WHERE id = ? AND product_id = ?").bind(planId, productId).first<any>() : null;
  if (planId && !plan) fail(404, "That plan isn't part of this product");
  const days = int(b.duration_days, "Length (days)", { min: 0, max: 36500 }) ?? plan?.duration_days ?? 30;
  const count = int(b.count, "How many", { min: 1, max: 100 }) ?? 1;
  const note = str(b.note, "Note", { max: 200 });
  const now = Date.now();
  const codes = Array.from({ length: count }, () => licenseCode(product.key_prefix));
  await c.env.DB.batch(codes.map((code) => c.env.DB.prepare(
    "INSERT INTO license_keys (code, product_id, plan_id, duration_days, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).bind(code, productId, planId, days, note, actor(c), now)));
  await audit(c, "keys.create", productId, { count, days, plan: plan?.name, note });
  return c.json({ ok: true, codes });
});

subs.post("/keys/:code/revoke", async (c) => {
  requireRole(c, "admin");
  const code = c.req.param("code");
  const res = await c.env.DB.prepare("UPDATE license_keys SET status = 'revoked' WHERE code = ? AND status = 'unused'").bind(code).run();
  if (!res.meta.changes) fail(409, "Only unused keys can be revoked (cancel the subscription for a used one)");
  await audit(c, "key.revoke", code);
  return c.json({ ok: true });
});

// ---- payments ---------------------------------------------------------------------------------------------------------
subs.get("/payments", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT pa.*, cu.name AS customer_name, pr.name AS product_name FROM payments pa
     LEFT JOIN customers cu ON cu.id = pa.customer_id LEFT JOIN products pr ON pr.id = pa.product_id
     ORDER BY pa.paid_at DESC LIMIT 1000`,
  ).all();
  return c.json({ payments: results });
});

subs.post("/payments", async (c) => {
  requireRole(c, "admin");
  const b = await body<any>(c);
  const subId = int(b.subscription_id, "Subscription");
  const sub = subId ? await loadSub(c, subId) : null;
  const amount = money(b.amount, "Amount");
  if (!amount) fail(422, "Amount is required");
  const res = await c.env.DB.prepare("INSERT INTO payments (subscription_id, customer_id, product_id, amount_cents, currency, method, reference, note, paid_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(subId, int(b.customer_id, "Customer") ?? sub?.customer_id ?? null, str(b.product_id, "Product") ?? sub?.product_id ?? null, amount,
      str(b.currency, "Currency", { pattern: CURRENCY }) || sub?.currency || "USD", str(b.method, "Method", { max: 40 }),
      str(b.reference, "Reference", { max: 200 }), str(b.note, "Note", { max: 500 }), int(b.paid_at, "Date", { max: 1e14 }) ?? Date.now(), actor(c)).run();
  if (subId) await subEvent(c.env, subId, actor(c), "payment", { amount });
  await audit(c, "payment.create", String(res.meta.last_row_id), { amount, subscription: subId });
  return c.json({ ok: true, id: res.meta.last_row_id });
});

subs.delete("/payments/:id", async (c) => {
  requireRole(c, "owner");
  const id = int(c.req.param("id"), "id", { required: true });
  await c.env.DB.prepare("DELETE FROM payments WHERE id = ?").bind(id).run();
  await audit(c, "payment.delete", String(id));
  return c.json({ ok: true });
});

// ---- API keys for the bots --------------------------------------------------------------------------------------------
subs.get("/api-keys", async (c) => {
  requireRole(c, "admin");
  const { results } = await c.env.DB.prepare(
    "SELECT a.id, a.product_id, a.name, a.prefix, a.created_by, a.created_at, a.last_used_at, a.revoked, pr.name AS product_name FROM api_keys a JOIN products pr ON pr.id = a.product_id ORDER BY a.created_at DESC",
  ).all();
  return c.json({ keys: results });
});

subs.post("/api-keys", async (c) => {
  requireRole(c, "owner");
  const b = await body<any>(c);
  const productId = str(b.product_id, "Product", { required: true })!;
  if (!(await c.env.DB.prepare("SELECT 1 FROM products WHERE id = ?").bind(productId).first())) fail(404, "No such product");
  const secret = randomHex(24);
  const key = `bcp_${secret}`;
  await c.env.DB.prepare("INSERT INTO api_keys (product_id, name, key_hash, prefix, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(productId, str(b.name, "Name", { required: true, max: 60 }), await sha256hex(key), key.slice(0, 12), actor(c), Date.now()).run();
  await audit(c, "apikey.create", productId, b.name);
  return c.json({ ok: true, key });
});

subs.delete("/api-keys/:id", async (c) => {
  requireRole(c, "owner");
  const id = int(c.req.param("id"), "id", { required: true });
  await c.env.DB.prepare("UPDATE api_keys SET revoked = 1 WHERE id = ?").bind(id).run();
  await audit(c, "apikey.revoke", String(id));
  return c.json({ ok: true });
});
