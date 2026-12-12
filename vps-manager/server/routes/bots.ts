// /api/overview, /api/bots/*, /api/jobs/*: everything about the bots on the VPS.
import { Hono } from "hono";
import type { AppEnv } from "../env";
import { agent, AgentError, openConsole } from "../lib/agent";
import { startJob, finishJob, type AgentJob } from "../lib/jobs";
import { ensureWebhook, webhookUrl } from "../lib/github";
import { audit, body, bool, fail, getSetting, int, requireRole, str } from "../lib/util";
import { billingFor, billingMap, blockedForBilling, enforceBilling, type BotBilling } from "../lib/billing";

export const bots = new Hono<AppEnv>();

const BOT_ID = /^[a-z0-9][a-z0-9-]{0,40}$/;
function botId(id: string) {
  if (!BOT_ID.test(id)) fail(404, "No such bot");
  return id;
}

async function settingsMap(db: D1Database) {
  const { results } = await db.prepare("SELECT * FROM bot_settings").all<any>();
  return new Map(results.map((r) => [r.bot_id, r]));
}

function withSettings(bot: any, s: any, billing?: BotBilling) {
  return {
    ...bot,
    billing: billing ?? null,
    settings: {
      autoDeploy: !!s?.auto_deploy,
      alerts: s ? !!s.alerts : true,
      notes: s?.notes ?? "",
      repo: s?.repo ?? bot.git?.repo ?? null,
      branch: s?.branch ?? bot.git?.wantBranch ?? null,
      webhookId: s?.webhook_id ?? null,
    },
  };
}

bots.get("/overview", async (c) => {
  const settings = await settingsMap(c.env.DB);
  const billing = await billingMap(c.env.DB);
  const recent = await c.env.DB.prepare("SELECT * FROM jobs ORDER BY started_at DESC LIMIT 8").all();
  try {
    const data = await agent<any>(c.env, "GET", "/v1/overview");
    return c.json({
      agent: { ok: true, version: data.agent?.version },
      system: data.system,
      bots: data.bots.map((b: any) => withSettings(b, settings.get(b.id), billing.get(b.id))),
      recentJobs: recent.results,
      stale: false,
    });
  } catch (e: any) {
    // The VPS can't be reached: show the last snapshot the cron saved
    const last = await getSetting(c.env.DB, "last_overview");
    const saved = last ? JSON.parse(last) : null;
    return c.json({
      agent: { ok: false, error: e.message },
      system: saved?.system ?? null,
      bots: (saved?.bots ?? []).map((b: any) => withSettings({ ...b, state: "unknown" }, settings.get(b.id))),
      recentJobs: recent.results,
      stale: true,
      staleAt: saved?.at ?? null,
    });
  }
});

bots.get("/metrics", async (c) => {
  const hours = int(c.req.query("hours") ?? 24, "hours", { min: 1, max: 24 * 7 })!;
  const since = Date.now() - hours * 3600_000;
  const { results } = await c.env.DB.prepare("SELECT * FROM metrics WHERE at >= ? ORDER BY at").bind(since).all();
  return c.json({ metrics: results });
});

bots.get("/bots/:id", async (c) => {
  const id = botId(c.req.param("id"));
  const s = await c.env.DB.prepare("SELECT * FROM bot_settings WHERE bot_id = ?").bind(id).first();
  const { bot } = await agent<{ bot: any }>(c.env, "GET", `/v1/bots/${id}`);
  const history = await c.env.DB.prepare("SELECT id, job_id, action, trigger, username, status, commit_from, commit_to, error, detail, started_at, finished_at FROM jobs WHERE bot_id = ? ORDER BY started_at DESC LIMIT 30").bind(id).all();
  return c.json({ bot: withSettings(bot, s, await billingFor(c.env.DB, id)), history: history.results });
});

// Billing: which subscription pays for this bot, and whether to turn it off when that isn't paid. Owners only.
bots.patch("/bots/:id/billing", async (c) => {
  requireRole(c, "owner");
  const id = botId(c.req.param("id"));
  const b = await body<{ subscriptionId?: number | null; enforce?: boolean; graceDays?: number; autoResume?: boolean }>(c);
  const cur = await c.env.DB.prepare("SELECT * FROM bot_settings WHERE bot_id = ?").bind(id).first<any>();
  const subId = b.subscriptionId === undefined ? (cur?.billing_sub_id ?? null) : int(b.subscriptionId, "Subscription");
  if (subId && !(await c.env.DB.prepare("SELECT 1 FROM subscriptions WHERE id = ?").bind(subId).first())) fail(404, "No such subscription");
  const enforce = b.enforce === undefined ? (cur?.billing_enforce ?? 0) : bool(b.enforce);
  if (enforce && !subId) fail(422, "Link a subscription first.");
  const grace = b.graceDays === undefined ? (cur?.billing_grace_days ?? 0) : int(b.graceDays, "Grace period (days)", { min: 0, max: 60 })!;
  const resume = b.autoResume === undefined ? (cur?.billing_auto_resume ?? 1) : bool(b.autoResume);
  await c.env.DB.prepare(
    `INSERT INTO bot_settings (bot_id, billing_sub_id, billing_enforce, billing_grace_days, billing_auto_resume, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(bot_id) DO UPDATE SET billing_sub_id = excluded.billing_sub_id, billing_enforce = excluded.billing_enforce,
       billing_grace_days = excluded.billing_grace_days, billing_auto_resume = excluded.billing_auto_resume, updated_at = excluded.updated_at`,
  ).bind(id, subId, enforce, grace, resume, Date.now()).run();
  await audit(c, "bot.billing", id, { subscriptionId: subId, enforce: !!enforce, graceDays: grace, autoResume: !!resume });
  c.executionCtx.waitUntil(enforceBilling(c.env));
  return c.json({ billing: await billingFor(c.env.DB, id) });
});

// Payment mode (bots.json "payment"): the bot stays online, but every panel, card and reply says the payment was not
// received, and its logs stop. Owners only, like billing: it's how an unpaid bot is held.
bots.post("/bots/:id/payment", async (c) => {
  requireRole(c, "owner");
  const id = botId(c.req.param("id"));
  const b = await body<{ on?: boolean }>(c);
  if (typeof b.on !== "boolean") fail(422, "Say whether payment mode is on (true) or off (false).");
  const result = await agent<{ payment: unknown }>(c.env, "POST", `/v1/bots/${id}/payment`, { on: b.on, by: `${c.get("user").username} (VPS Manager)` });
  await audit(c, b.on ? "bot.payment.on" : "bot.payment.off", id);
  return c.json(result);
});

bots.get("/bots/:id/status-history", async (c) => {
  const id = botId(c.req.param("id"));
  const hours = int(c.req.query("hours") ?? 24, "hours", { min: 1, max: 24 * 7 })!;
  const { results } = await c.env.DB.prepare("SELECT at, state, cpu, memory FROM bot_status WHERE bot_id = ? AND at >= ? ORDER BY at")
    .bind(id, Date.now() - hours * 3600_000).all();
  return c.json({ points: results });
});

bots.post("/bots/:id/actions/:action", async (c) => {
  const id = botId(c.req.param("id"));
  const action = c.req.param("action");
  if (!["start", "stop", "restart", "update"].includes(action)) fail(400, "Unknown action");
  const b = await body<{ force?: boolean }>(c);
  requireRole(c, b.force ? "owner" : "admin");
  if (action === "start" || action === "restart") {
    const blocked = await blockedForBilling(c.env.DB, id);
    if (blocked) fail(409, blocked);
  }
  let commitFrom: string | null = null;
  if (action === "update") {
    const { bot } = await agent<{ bot: any }>(c.env, "GET", `/v1/bots/${id}`);
    commitFrom = bot.git?.commit?.hash ?? null;
  }
  const job = await startJob(c.env, { botId: id, action, user: c.get("user"), force: !!b.force, commitFrom });
  await audit(c, `bot.${action}${b.force ? ".force" : ""}`, id);
  return c.json({ job });
});

// One part of a bot on its own, e.g. one Void bot: bots.json "restart" on that part
bots.post("/bots/:id/parts/:part/restart", async (c) => {
  const id = botId(c.req.param("id"));
  const part = c.req.param("part");
  if (!/^[a-z0-9-]{1,60}$/.test(part)) fail(400, "Unknown part");
  requireRole(c, "admin");
  const blocked = await blockedForBilling(c.env.DB, id);
  if (blocked) fail(409, blocked);
  const { bot } = await agent<{ bot: any }>(c.env, "GET", `/v1/bots/${id}`);
  const comp = (bot.components || []).find((p: any) => p.key === part);
  if (!comp) fail(404, "Unknown part");
  const job = await startJob(c.env, { botId: id, action: "restart-part", user: c.get("user"), extra: { part }, detail: comp.name });
  await audit(c, "bot.restart-part", id, comp.name);
  return c.json({ job });
});

bots.get("/jobs/:jobId", async (c) => {
  const jobId = c.req.param("jobId");
  if (!/^[0-9a-f-]{36}$/.test(jobId)) fail(404, "No such job");
  const since = int(c.req.query("since") ?? 0, "since")!;
  try {
    const { job } = await agent<{ job: AgentJob & { output: string[]; outputLength: number } }>(c.env, "GET", `/v1/jobs/${jobId}?since=${since}`);
    if (job.status !== "running" && job.status !== "queued") {
      // keep the history in step
      const full = since === 0 ? job : (await agent<{ job: AgentJob }>(c.env, "GET", `/v1/jobs/${jobId}?since=0`)).job;
      c.executionCtx.waitUntil(finishJob(c.env, full));
    }
    return c.json({ job });
  } catch (e) {
    if (e instanceof AgentError && e.status === 404) {
      const row = await c.env.DB.prepare("SELECT * FROM jobs WHERE job_id = ?").bind(jobId).first<any>();
      if (row) {
        return c.json({ job: {
          id: row.job_id, botId: row.bot_id, action: row.action, status: row.status === "running" ? "failed" : row.status,
          startedAt: row.started_at, finishedAt: row.finished_at, error: row.error, result: null,
          output: since === 0 ? (row.log || "").split("\n") : [], outputFrom: since, outputLength: (row.log || "").split("\n").length,
        } });
      }
    }
    throw e;
  }
});

bots.get("/jobs", async (c) => {
  const bot = c.req.query("bot");
  const limit = int(c.req.query("limit") ?? 50, "limit", { min: 1, max: 200 })!;
  const before = int(c.req.query("before"), "before");
  let sql = "SELECT id, job_id, bot_id, action, trigger, username, status, commit_from, commit_to, error, detail, started_at, finished_at FROM jobs WHERE 1=1";
  const args: unknown[] = [];
  if (bot) { sql += " AND bot_id = ?"; args.push(botId(bot)); }
  if (before) { sql += " AND started_at < ?"; args.push(before); }
  sql += " ORDER BY started_at DESC LIMIT ?";
  args.push(limit);
  const { results } = await c.env.DB.prepare(sql).bind(...args).all();
  return c.json({ jobs: results });
});

bots.get("/history/:id", async (c) => {
  requireRole(c, "admin");
  const row = await c.env.DB.prepare("SELECT * FROM jobs WHERE id = ?").bind(int(c.req.param("id"), "id", { required: true })).first();
  if (!row) fail(404, "Not found");
  return c.json({ job: row });
});

bots.get("/bots/:id/logs", async (c) => {
  requireRole(c, "admin"); // logs can contain tokens and webhook URLs
  const id = botId(c.req.param("id"));
  const file = int(c.req.query("file") ?? 0, "file", { max: 100 })!;
  const lines = int(c.req.query("lines") ?? 300, "lines", { min: 10, max: 5000 })!;
  return c.json(await agent(c.env, "GET", `/v1/bots/${id}/logs?file=${file}&lines=${lines}`));
});

// Live console: the bot's logs and the panel's own actions on it, as they happen (Server-Sent Events)
bots.get("/bots/:id/console", async (c) => {
  requireRole(c, "admin"); // logs can contain tokens and webhook URLs
  const stream = openConsole(botId(c.req.param("id")));
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  });
});

// Bot tokens, owners only. The list has no token values: one is sent only when an owner presses Show or Copy, never
// cached, and every press goes to the audit log (who, which bot, from where).
bots.get("/bots/:id/tokens", async (c) => {
  requireRole(c, "owner");
  const id = botId(c.req.param("id"));
  const data = await agent(c.env, "GET", `/v1/bots/${id}/tokens`);
  c.header("cache-control", "no-store");
  return c.json(data);
});

bots.post("/bots/:id/tokens/:part", async (c) => {
  requireRole(c, "owner");
  const id = botId(c.req.param("id"));
  const part = str(c.req.param("part"), "Part", { required: true, max: 60 })!;
  const b = await body<{ why?: string }>(c);
  const why = b.why === "copy" ? "copy" : "show";
  const { name, token } = await agent<{ name: string; token: string }>(c.env, "POST", `/v1/bots/${id}/tokens/${encodeURIComponent(part)}`);
  await audit(c, `bot.token_${why}`, id, name);
  c.header("cache-control", "no-store");
  return c.json({ token });
});

// A command typed in the console (pip / npm / git; see server/bots/commands.js for the full list)
bots.post("/bots/:id/command", async (c) => {
  requireRole(c, "admin");
  const id = botId(c.req.param("id"));
  const b = await body<{ command?: string }>(c);
  const command = str(b.command, "Command", { required: true, max: 300 })!.trim().replace(/\s+/g, " ");
  const job = await startJob(c.env, { botId: id, action: "command", user: c.get("user"), extra: { command }, detail: command });
  await audit(c, "bot.command", id, command);
  return c.json({ job });
});

bots.get("/bots/:id/git", async (c) => {
  const id = botId(c.req.param("id"));
  const fetchNow = c.req.query("fetch") === "1";
  return c.json(await agent(c.env, "GET", `/v1/bots/${id}/git${fetchNow ? "?fetch=1" : ""}`, undefined, 60_000));
});

bots.post("/bots/:id/link", async (c) => {
  requireRole(c, "owner");
  const id = botId(c.req.param("id"));
  const b = await body<{ repo?: string; branch?: string }>(c);
  const repo = str(b.repo, "Repository", { required: true, max: 140 })!
    .replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) fail(422, "Use owner/name or a github.com link");
  const branch = str(b.branch, "Branch", { max: 100, pattern: /^[\w./-]+$/ }) || "main";
  const job = await startJob(c.env, {
    botId: id, action: "link", user: c.get("user"), extra: { url: `https://github.com/${repo}.git`, branch },
  });
  await c.env.DB.prepare(
    `INSERT INTO bot_settings (bot_id, repo, branch, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(bot_id) DO UPDATE SET repo = excluded.repo, branch = excluded.branch, updated_at = excluded.updated_at`,
  ).bind(id, repo, branch, Date.now()).run();
  await audit(c, "bot.link", id, { repo, branch });
  return c.json({ job });
});

bots.patch("/bots/:id/settings", async (c) => {
  requireRole(c, "admin");
  const id = botId(c.req.param("id"));
  const b = await body<{ autoDeploy?: boolean; alerts?: boolean; notes?: string }>(c);
  const cur = await c.env.DB.prepare("SELECT * FROM bot_settings WHERE bot_id = ?").bind(id).first<any>();
  let repo = cur?.repo ?? null, branch = cur?.branch ?? null;
  if (b.autoDeploy && (!repo || !branch)) {
    const { bot } = await agent<{ bot: any }>(c.env, "GET", `/v1/bots/${id}`);
    if (!bot.git?.repo) fail(422, "Link this bot to a GitHub repository first.");
    repo = bot.git.repo;
    branch = bot.git.wantBranch;
  }
  const next = {
    auto_deploy: b.autoDeploy === undefined ? (cur?.auto_deploy ?? 0) : bool(b.autoDeploy),
    alerts: b.alerts === undefined ? (cur?.alerts ?? 1) : bool(b.alerts),
    notes: b.notes === undefined ? (cur?.notes ?? null) : str(b.notes, "Notes", { max: 4000 }),
  };
  await c.env.DB.prepare(
    `INSERT INTO bot_settings (bot_id, auto_deploy, alerts, notes, repo, branch, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(bot_id) DO UPDATE SET auto_deploy = excluded.auto_deploy, alerts = excluded.alerts, notes = excluded.notes,
       repo = excluded.repo, branch = excluded.branch, updated_at = excluded.updated_at`,
  ).bind(id, next.auto_deploy, next.alerts, next.notes, repo, branch, Date.now()).run();
  await audit(c, "bot.settings", id, b);

  // Turning auto-deploy on: make sure GitHub will tell us about pushes
  let webhook: { ok: boolean; id?: number; error?: string; manual?: boolean } | null = null;
  if (b.autoDeploy && repo) {
    if (c.env.GITHUB_TOKEN && c.env.GITHUB_WEBHOOK_SECRET) {
      try {
        const hookId = await ensureWebhook(c.env, repo);
        await c.env.DB.prepare("UPDATE bot_settings SET webhook_id = ? WHERE bot_id = ?").bind(hookId, id).run();
        webhook = { ok: true, id: hookId };
      } catch (e: any) {
        webhook = { ok: false, error: e.message };
      }
    } else {
      webhook = { ok: false, manual: true };
    }
  }
  return c.json({ ok: true, webhook });
});

bots.get("/bots/:id/webhook", async (c) => {
  requireRole(c, "owner");
  return c.json({
    url: webhookUrl(c.env),
    secretSet: !!c.env.GITHUB_WEBHOOK_SECRET,
    secret: c.env.GITHUB_WEBHOOK_SECRET ?? null,
    tokenSet: !!c.env.GITHUB_TOKEN,
  });
});

// Novel's own subscriptions (its MariaDB database), through scripts/novel_subs.py
const NOVEL_WRITE = new Set(["grant", "end", "create_keys", "revoke_key"]);
bots.post("/bots/:id/subscriptions", async (c) => {
  const id = botId(c.req.param("id"));
  const b = await body<Record<string, unknown>>(c);
  const op = String(b.op || "");
  if (NOVEL_WRITE.has(op)) requireRole(c, "admin");
  const user = c.get("user");
  const payload: Record<string, unknown> = { op };
  for (const k of ["status", "q", "limit", "guild_id", "tier", "days", "note", "count", "code"]) if (b[k] !== undefined) payload[k] = b[k];
  if (payload.guild_id !== undefined) str(payload.guild_id, "Server ID", { pattern: /^\d{15,21}$/, required: true });
  if (NOVEL_WRITE.has(op) && /^\d{15,21}$/.test(user.id)) payload.actor = user.id;
  const result = await agent(c.env, "POST", `/v1/bots/${id}/subscriptions`, payload, 60_000);
  if (NOVEL_WRITE.has(op)) await audit(c, `novel.${op}`, String(b.guild_id ?? b.code ?? b.tier ?? id), payload);
  return c.json(result);
});
