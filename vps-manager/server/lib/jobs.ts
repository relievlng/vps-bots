// Bot actions in the database, so the history survives restarts and shows who did what.
import type { Env, User } from "../env";
import { agent } from "./agent";
import { alert } from "./alerts";

export interface AgentJob {
  id: string;
  botId: string;
  action: string;
  status: "running" | "success" | "failed" | "queued";
  meta?: Record<string, any>;
  startedAt: number;
  finishedAt: number | null;
  error: string | null;
  result: any;
  output?: string[];
}

export async function startJob(env: Env, opts: {
  botId: string; action: string; user?: User | null; trigger?: "manual" | "webhook" | "billing"; force?: boolean;
  commitFrom?: string | null; commitMessage?: string | null; extra?: Record<string, unknown>; detail?: string | null;
  /** bot control's address for it, when it isn't one of a bot's (the Deploy page's jobs) */
  path?: string;
}): Promise<AgentJob> {
  const meta = {
    user: opts.user?.username ?? null, userId: opts.user?.id ?? null, role: opts.user?.role ?? null,
    trigger: opts.trigger ?? "manual", ...opts.extra,
  };
  const path = opts.path ? opts.path
    : opts.action === "link" ? `/v1/bots/${opts.botId}/git/link`
    : opts.action === "command" ? `/v1/bots/${opts.botId}/command`
    : opts.action === "restart-part" ? `/v1/bots/${opts.botId}/parts/${encodeURIComponent(String(opts.extra?.part ?? ""))}/restart`
    : `/v1/bots/${opts.botId}/actions/${opts.action}`;
  const { job } = await agent<{ job: AgentJob }>(env, "POST", path, { meta, force: !!opts.force, ...(opts.extra || {}) });
  await env.DB.prepare(
    `INSERT INTO jobs (job_id, bot_id, action, trigger, user_id, username, status, commit_from, commit_message, detail, started_at)
     VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?) ON CONFLICT(job_id) DO NOTHING`,
  ).bind(job.id, opts.botId, opts.action + (opts.force ? " (forced)" : ""), opts.trigger ?? "manual", opts.user?.id ?? null,
    opts.user?.username ?? (opts.trigger === "webhook" ? "GitHub" : opts.trigger === "billing" ? "Billing" : null),
    opts.commitFrom ?? null, opts.commitMessage ?? null, opts.detail ?? null, job.startedAt).run();
  return job;
}

/** Saves a finished job (called when it finishes, and when the panel polls it). Safe to call more than once. */
export async function finishJob(env: Env, job: AgentJob, tail?: string[]) {
  if (job.status === "running" || job.status === "queued") return;
  const row = await env.DB.prepare("SELECT status, trigger FROM jobs WHERE job_id = ?").bind(job.id).first<{ status: string; trigger: string }>();
  const log = (tail || job.output || []).slice(-200).join("\n").slice(-20000);
  const r = job.result || {};
  if (!row) {
    await env.DB.prepare(
      `INSERT INTO jobs (job_id, bot_id, action, trigger, username, status, commit_from, commit_to, error, log, detail, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(job.id, job.botId, job.action, job.meta?.trigger || "manual", job.meta?.user ?? null, job.status,
      r.from ?? null, r.to ?? null, job.error, log, job.meta?.command ?? null, job.startedAt, job.finishedAt).run();
  } else if (row.status === "running") {
    await env.DB.prepare(
      `UPDATE jobs SET status = ?, error = ?, log = ?, finished_at = ?, commit_from = COALESCE(?, commit_from), commit_to = ? WHERE job_id = ?`,
    ).bind(job.status, job.error, log, job.finishedAt, r.from ?? null, r.to ?? null, job.id).run();
  } else {
    return; // already recorded
  }
  const viaWebhook = (row?.trigger || job.meta?.trigger) === "webhook";
  // A console command failing (pip show of a missing package, say) isn't worth an alert
  if ((job.status === "failed" && job.action !== "command") || (viaWebhook && job.action === "update")) {
    const ok = job.status === "success";
    const what = job.action === "update"
      ? (r.updated ? `updated ${String(r.from).slice(0, 7)} → ${String(r.to).slice(0, 7)}${r.restarted ? " and restarted" : ""}` : "already up to date")
      : job.action;
    await alert(env, {
      title: ok ? `Deployed ${job.botId}` : `${job.action} failed: ${job.botId}`,
      description: ok ? what : (job.error || "failed"),
      color: ok ? 0x22c55e : 0xef4444,
      fields: [{ name: "By", value: String(job.meta?.user || (viaWebhook ? "GitHub push" : "panel")), inline: true }],
    });
  }
}
