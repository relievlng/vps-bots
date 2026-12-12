// Bot billing: a bot can be linked to the subscription that pays for it. When that subscription isn't paid (past its
// "paid until" date plus the grace days), the panel stops the bot and keeps it off; once it's paid again (a payment
// recorded, the subscription extended) the bot is started again. Checked every minute and right after changes.
import type { Env } from "../env";
import { agent } from "./agent";
import { alert } from "./alerts";
import { startJob } from "./jobs";
import { DAY } from "./subs";

export type BillingState = "none" | "paid" | "due_soon" | "grace" | "unpaid";

export interface BotBilling {
  subscriptionId: number | null;
  enforce: boolean;
  graceDays: number;
  autoResume: boolean;
  suspendedAt: number | null;
  state: BillingState;
  paidUntil: number | null;   // the subscription's expiry; null = lifetime or none
  offAt: number | null;       // when the bot gets turned off if nothing is paid
  status: string | null;      // the subscription's stored status
  customer: string | null;
  product: string | null;
  plan: string | null;
  priceCents: number | null;
  currency: string | null;
}

const ROW_SQL = `SELECT bs.bot_id, bs.billing_sub_id, bs.billing_enforce, bs.billing_grace_days, bs.billing_auto_resume,
    bs.billing_suspended_at, s.status, s.expires_at, s.cancelled_at, s.price_cents, s.currency,
    cu.name AS customer, pr.name AS product, p.name AS plan
  FROM bot_settings bs
  LEFT JOIN subscriptions s ON s.id = bs.billing_sub_id
  LEFT JOIN customers cu ON cu.id = s.customer_id
  LEFT JOIN products pr ON pr.id = s.product_id
  LEFT JOIN plans p ON p.id = s.plan_id`;

/** Where a subscription stands for keeping a bot on. */
export function billingState(row: any, now = Date.now()): { state: BillingState; offAt: number | null } {
  if (!row?.billing_sub_id || !row.status) return { state: "none", offAt: null };
  if (row.expires_at == null) {
    // lifetime: paid unless it was ended or marked unpaid
    return ["active", "trial"].includes(row.status) ? { state: "paid", offAt: null } : { state: "unpaid", offAt: null };
  }
  if (row.status === "expired" && row.expires_at > now) return { state: "unpaid", offAt: null }; // ended by hand
  // A cancelled or revoked subscription ends on its date; a late payer gets the grace days
  const grace = row.cancelled_at ? 0 : Math.max(0, row.billing_grace_days || 0) * DAY;
  const offAt = row.expires_at + grace;
  if (now < row.expires_at) return { state: row.expires_at - now < 3 * DAY ? "due_soon" : "paid", offAt };
  if (now < offAt) return { state: "grace", offAt };
  return { state: "unpaid", offAt };
}

function toBilling(row: any, now = Date.now()): BotBilling {
  const { state, offAt } = billingState(row, now);
  return {
    subscriptionId: row?.billing_sub_id ?? null,
    enforce: !!row?.billing_enforce,
    graceDays: row?.billing_grace_days ?? 0,
    autoResume: row ? row.billing_auto_resume !== 0 : true,
    suspendedAt: row?.billing_suspended_at ?? null,
    state,
    paidUntil: row?.expires_at ?? null,
    offAt,
    status: row?.status ?? null,
    customer: row?.customer ?? null,
    product: row?.product ?? null,
    plan: row?.plan ?? null,
    priceCents: row?.price_cents ?? null,
    currency: row?.currency ?? null,
  };
}

export async function billingMap(db: D1Database): Promise<Map<string, BotBilling>> {
  const { results } = await db.prepare(ROW_SQL).all<any>();
  const now = Date.now();
  return new Map(results.map((r) => [r.bot_id, toBilling(r, now)]));
}

export async function billingFor(db: D1Database, botId: string): Promise<BotBilling> {
  const row = await db.prepare(`${ROW_SQL} WHERE bs.bot_id = ?`).bind(botId).first<any>();
  return toBilling(row);
}

/** For the start / restart routes: a bot that's off for non-payment stays off until it's paid. */
export async function blockedForBilling(db: D1Database, botId: string): Promise<string | null> {
  const b = await billingFor(db, botId);
  if (!b.enforce || b.state !== "unpaid") return null;
  return `This bot is turned off because ${b.customer ? `${b.customer}'s` : "its"} subscription isn't paid. ` +
    "Record a payment or extend the subscription and it starts again, or turn off \"Turn off when unpaid\" in its Billing settings.";
}

async function log(env: Env, action: string, botId: string, detail: unknown) {
  await env.DB.prepare("INSERT INTO audit_log (at, user_id, username, action, target, detail, ip) VALUES (?, NULL, 'Billing', ?, ?, ?, NULL)")
    .bind(Date.now(), action, botId, JSON.stringify(detail)).run();
}

let running = false;

/** Turns unpaid bots off and paid ones back on. Safe to call often: it only acts when something changed. */
export async function enforceBilling(env: Env) {
  if (running) return;
  running = true;
  try {
    const { results } = await env.DB.prepare(`${ROW_SQL} WHERE bs.billing_enforce = 1 OR bs.billing_suspended_at IS NOT NULL`).all<any>();
    if (!results.length) return;
    const overview = await agent<any>(env, "GET", "/v1/overview");
    const now = Date.now();
    for (const row of results) {
      const bot = overview.bots.find((b: any) => b.id === row.bot_id);
      if (!bot) continue;
      const billing = toBilling(row, now);
      const who = billing.customer ? ` (${billing.customer})` : "";
      const up = bot.state === "running" || bot.state === "partial";

      if (billing.enforce && billing.state === "unpaid") {
        if (!row.billing_suspended_at) {
          await env.DB.prepare("UPDATE bot_settings SET billing_suspended_at = ? WHERE bot_id = ?").bind(now, row.bot_id).run();
          await log(env, "billing.suspend", row.bot_id, { subscription: row.billing_sub_id, paidUntil: billing.paidUntil });
          if (up && !bot.job && bot.actions?.includes("stop")) {
            await startJob(env, { botId: row.bot_id, action: "stop", trigger: "billing", detail: "Not paid" });
          }
          await alert(env, {
            title: `${bot.name} turned off: not paid`,
            description: `The subscription${who} wasn't paid${billing.paidUntil ? ` (due <t:${Math.floor(billing.paidUntil / 1000)}:R>)` : ""}. It starts again when a payment is recorded.`,
            color: 0xef4444, url: `${env.PUBLIC_URL}/bots/${row.bot_id}`,
          });
        } else if (up && !bot.job && bot.actions?.includes("stop")) {
          // Started some other way (a reboot, by hand on the VPS): stop it again, at most every 10 minutes
          const recent = await env.DB.prepare("SELECT 1 FROM jobs WHERE bot_id = ? AND started_at > ? LIMIT 1").bind(row.bot_id, now - 600_000).first();
          if (!recent) await startJob(env, { botId: row.bot_id, action: "stop", trigger: "billing", detail: "Still not paid" });
        }
      } else if (row.billing_suspended_at) {
        await env.DB.prepare("UPDATE bot_settings SET billing_suspended_at = NULL WHERE bot_id = ?").bind(row.bot_id).run();
        const paid = billing.enforce && billing.state !== "unpaid" && billing.state !== "none";
        await log(env, "billing.resume", row.bot_id, { subscription: row.billing_sub_id, reason: paid ? "paid" : "enforcement turned off" });
        if (paid && billing.autoResume && bot.state === "stopped" && !bot.job && bot.actions?.includes("start")) {
          await startJob(env, { botId: row.bot_id, action: "start", trigger: "billing", detail: "Paid" });
          await alert(env, { title: `${bot.name} is back on: paid`, description: `The subscription${who} is paid again.`, color: 0x22c55e, url: `${env.PUBLIC_URL}/bots/${row.bot_id}` });
        }
      }
    }
  } catch (e: any) {
    console.error("billing check:", e?.message || e);
  } finally {
    running = false;
  }
}
