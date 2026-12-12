// Shared subscription logic: what counts as active, extending, logging events.
import type { Env } from "../env";

/** SQL for "this subscription currently grants access" (s = subscriptions alias, ?1 = now). */
export const ACTIVE_SQL = `(s.status <> 'expired' AND ((s.expires_at IS NOT NULL AND s.expires_at > ?1)
  OR (s.expires_at IS NULL AND s.status IN ('active', 'trial', 'past_due'))))`;

/** The status to show: a subscription whose time ran out is expired, whatever its stored status says. */
export const EFFECTIVE_STATUS_SQL = `CASE WHEN s.status IN ('active', 'trial', 'past_due') AND s.expires_at IS NOT NULL
  AND s.expires_at <= ?1 THEN 'expired' ELSE s.status END`;

export const DAY = 86400_000;

export async function subEvent(env: Env, subscriptionId: number, actor: string | null, action: string, detail?: unknown) {
  await env.DB.prepare("INSERT INTO subscription_events (subscription_id, at, actor, action, detail) VALUES (?, ?, ?, ?, ?)")
    .bind(subscriptionId, Date.now(), actor, action, detail === undefined ? null : typeof detail === "string" ? detail : JSON.stringify(detail)).run();
}

/** New expiry after adding days: on top of the current one if it's still running, otherwise from now. 0 days = lifetime. */
export function extendExpiry(current: number | null, days: number, now = Date.now()): number | null {
  if (days <= 0) return null;
  const base = current && current > now ? current : now;
  return base + days * DAY;
}

export interface LicenseStatus {
  active: boolean;
  product: string;
  subscription_id?: number;
  status?: string;
  guild_id?: string | null;
  plan?: { id: number; name: string; features: string[] } | null;
  expires_at?: number | null;
  lifetime?: boolean;
}

export async function licenseForGuild(env: Env, productId: string, guildId: string): Promise<LicenseStatus> {
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT s.id, s.guild_id, s.expires_at, ${EFFECTIVE_STATUS_SQL} AS status, p.id AS plan_id, p.name AS plan_name, p.features
     FROM subscriptions s LEFT JOIN plans p ON p.id = s.plan_id
     WHERE s.product_id = ?2 AND s.guild_id = ?3 AND ${ACTIVE_SQL}
     ORDER BY s.expires_at IS NULL DESC, s.expires_at DESC LIMIT 1`,
  ).bind(now, productId, guildId).first<any>();
  if (!row) return { active: false, product: productId, guild_id: guildId };
  return toLicense(productId, row);
}

export function toLicense(productId: string, row: any): LicenseStatus {
  let features: string[] = [];
  try { features = row.features ? JSON.parse(row.features) : []; } catch { /* plain text */ }
  return {
    active: true,
    product: productId,
    subscription_id: row.id,
    status: row.status,
    guild_id: row.guild_id ?? null,
    plan: row.plan_id ? { id: row.plan_id, name: row.plan_name, features } : null,
    expires_at: row.expires_at ?? null,
    lifetime: row.expires_at == null,
  };
}
