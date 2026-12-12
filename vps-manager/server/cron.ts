// Every 5 minutes: snapshot the VPS, alert on bots going down or coming back, settle stuck jobs, expire subscriptions.
import type { Env } from "./env";
import { agent, AgentError } from "./lib/agent";
import { alert } from "./lib/alerts";
import { finishJob, type AgentJob } from "./lib/jobs";
import { getSetting, setSetting } from "./lib/util";
import { DAY } from "./lib/subs";

const KEEP_METRICS_DAYS = 14;

export async function runCron(env: Env) {
  const now = Date.now();
  const at = Math.floor(now / 300_000) * 300_000;
  const db = env.DB;

  // ---- VPS snapshot ----
  let overview: any = null;
  let agentError: string | null = null;
  try {
    overview = await agent(env, "GET", "/v1/overview", undefined, 25_000);
  } catch (e: any) {
    agentError = e instanceof AgentError ? e.message : String(e?.message || e);
  }

  const prevAgent = await getSetting(db, "agent_state");
  if (!overview) {
    await db.prepare("INSERT OR REPLACE INTO metrics (at, agent_ok) VALUES (?, 0)").bind(at).run();
    if (prevAgent !== "down") {
      await setSetting(db, "agent_state", "down");
      await alert(env, { title: "Can't reach the VPS", description: agentError || "The agent didn't answer.", color: 0xef4444 });
    }
  } else {
    if (prevAgent === "down") await alert(env, { title: "VPS reachable again", description: "The agent is answering again.", color: 0x22c55e });
    if (prevAgent !== "up") await setSetting(db, "agent_state", "up");
    const sys = overview.system;
    const disk = (sys.disks || [])[0];
    const running = overview.bots.filter((b: any) => b.state === "running").length;
    const stmts: D1PreparedStatement[] = [
      db.prepare("INSERT OR REPLACE INTO metrics (at, agent_ok, cpu, mem_used, mem_total, disk_used, disk_total, bots_running, bots_total) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)")
        .bind(at, sys.cpu, sys.memory.used, sys.memory.total, disk?.used ?? null, disk?.total ?? null, running, overview.bots.length),
    ];
    for (const b of overview.bots) {
      stmts.push(db.prepare("INSERT OR REPLACE INTO bot_status (bot_id, at, state, cpu, memory) VALUES (?, ?, ?, ?, ?)").bind(b.id, at, b.state, b.cpu, b.memory));
    }
    await db.batch(stmts);
    // Saved for the dashboard to show while the VPS can't be reached
    await setSetting(db, "last_overview", JSON.stringify({ at: now, system: sys, bots: overview.bots.map((b: any) => ({ ...b, git: b.git ? { ...b.git } : null })) }));

    // ---- down / back up alerts ----
    const { results: settings } = await db.prepare("SELECT bot_id, alerts, last_state FROM bot_settings").all<any>();
    const byId = new Map(settings.map((s) => [s.bot_id, s]));
    for (const b of overview.bots) {
      const s = byId.get(b.id);
      const prev = s?.last_state ?? null;
      if (prev === b.state) continue;
      await db.prepare(`INSERT INTO bot_settings (bot_id, last_state, last_state_at) VALUES (?, ?, ?)
        ON CONFLICT(bot_id) DO UPDATE SET last_state = excluded.last_state, last_state_at = excluded.last_state_at`).bind(b.id, b.state, now).run();
      if (!prev || (s && !s.alerts)) continue;
      // Someone ran an action on it in the last 10 minutes: that's expected, not an outage
      const recent = await db.prepare("SELECT 1 FROM jobs WHERE bot_id = ? AND started_at > ? LIMIT 1").bind(b.id, now - 600_000).first();
      if (recent || b.job) continue;
      const down = b.state === "stopped" || b.state === "partial";
      const wasDown = prev === "stopped" || prev === "partial";
      if (down) {
        const parts = (b.components || []).filter((c: any) => !c.running && !c.optional).map((c: any) => c.name).join(", ");
        await alert(env, { title: `${b.name} is ${b.state === "partial" ? "partly down" : "down"}`, description: parts ? `Not running: ${parts}` : undefined, color: 0xef4444, url: `${env.PUBLIC_URL}/bots/${b.id}` });
      } else if (b.state === "running" && wasDown) {
        await alert(env, { title: `${b.name} is back up`, color: 0x22c55e, url: `${env.PUBLIC_URL}/bots/${b.id}` });
      }
    }

    // ---- jobs that never reported back ----
    const { results: stuck } = await db.prepare("SELECT job_id FROM jobs WHERE status = 'running' AND started_at < ?").bind(now - 120_000).all<{ job_id: string }>();
    for (const { job_id } of stuck) {
      try {
        const { job } = await agent<{ job: AgentJob }>(env, "GET", `/v1/jobs/${job_id}?since=0`);
        await finishJob(env, job);
      } catch (e) {
        if (e instanceof AgentError && e.status === 404) {
          await db.prepare("UPDATE jobs SET status = 'failed', error = 'The agent lost track of this job (it restarted).', finished_at = ? WHERE job_id = ?").bind(now, job_id).run();
        }
      }
    }
  }

  // ---- subscriptions ----
  const { results: ended } = await db.prepare(
    `SELECT s.id, s.guild_id, pr.name AS product, cu.name AS customer FROM subscriptions s JOIN products pr ON pr.id = s.product_id
     LEFT JOIN customers cu ON cu.id = s.customer_id
     WHERE s.status IN ('active', 'trial', 'past_due', 'cancelled') AND s.expires_at IS NOT NULL AND s.expires_at <= ?`,
  ).bind(now).all<any>();
  for (const s of ended) {
    await db.batch([
      db.prepare("UPDATE subscriptions SET status = 'expired', updated_at = ? WHERE id = ?").bind(now, s.id),
      db.prepare("INSERT INTO subscription_events (subscription_id, at, actor, action) VALUES (?, ?, 'system', 'expired')").bind(s.id, now),
    ]);
    await alert(env, { title: `Subscription ended: ${s.product}`, description: `${s.customer || "Unknown customer"}${s.guild_id ? ` · server ${s.guild_id}` : ""}`, color: 0xf59e0b, url: `${env.PUBLIC_URL}/subscriptions/${s.id}` });
  }
  const { results: soon } = await db.prepare(
    `SELECT s.id, s.expires_at, s.guild_id, pr.name AS product, cu.name AS customer FROM subscriptions s JOIN products pr ON pr.id = s.product_id
     LEFT JOIN customers cu ON cu.id = s.customer_id
     WHERE s.reminded = 0 AND s.status IN ('active', 'trial', 'past_due') AND s.expires_at > ? AND s.expires_at < ?`,
  ).bind(now, now + 3 * DAY).all<any>();
  for (const s of soon) {
    await db.prepare("UPDATE subscriptions SET reminded = 1 WHERE id = ?").bind(s.id).run();
    await alert(env, { title: `Subscription ends soon: ${s.product}`, description: `${s.customer || "Unknown customer"} · ends <t:${Math.floor(s.expires_at / 1000)}:R>`, color: 0xf59e0b, url: `${env.PUBLIC_URL}/subscriptions/${s.id}` });
  }

  // ---- housekeeping (once an hour) ----
  if (at % 3_600_000 === 0) {
    const cutoff = now - KEEP_METRICS_DAYS * DAY;
    await db.batch([
      db.prepare("DELETE FROM metrics WHERE at < ?").bind(cutoff),
      db.prepare("DELETE FROM bot_status WHERE at < ?").bind(cutoff),
      db.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now),
      db.prepare("DELETE FROM audit_log WHERE at < ?").bind(now - 365 * DAY),
    ]);
  }
}
