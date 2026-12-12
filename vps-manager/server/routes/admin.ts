// /api/me, team, audit log, settings.
import { Hono } from "hono";
import type { AppEnv, Role } from "../env";
import { BASE, VERSION } from "../env";
import { novelLogin, novelNav } from "../lib/novel";
import { alert } from "../lib/alerts";
import { agent } from "../lib/agent";
import { audit, body, fail, getSetting, int, requireRole, setSetting, SNOWFLAKE, str } from "../lib/util";

export const admin = new Hono<AppEnv>();

admin.get("/me", (c) => {
  const owners = new Set((c.env.OWNER_IDS || "").split(/[\s,]+/).filter(Boolean));
  return c.json({
    user: c.get("user"),
    app: { name: c.env.APP_NAME || "VPS Manager", version: VERSION, publicUrl: c.env.PUBLIC_URL, base: BASE },
    // Novel's top bar: which of its links this person gets
    novel: { shared: novelLogin(), ...novelNav(c.get("user").id) },
    config: {
      github: !!c.env.GITHUB_TOKEN,
      webhookSecret: !!c.env.GITHUB_WEBHOOK_SECRET,
      ownersFromEnv: owners.size,
    },
  });
});

// ---- team -------------------------------------------------------------------------------------------------------------
admin.get("/team", async (c) => {
  const owners = new Set((c.env.OWNER_IDS || "").split(/[\s,]+/).filter(Boolean));
  const { results } = await c.env.DB.prepare(
    "SELECT u.*, (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > ?) AS sessions FROM users u ORDER BY u.created_at",
  ).bind(Date.now()).all<any>();
  return c.json({ users: results.map((u) => ({ ...u, role: owners.has(u.id) ? "owner" : u.role, envOwner: owners.has(u.id) })) });
});

const ROLES: Role[] = ["owner", "admin", "viewer"];

admin.post("/team", async (c) => {
  requireRole(c, "owner");
  const b = await body<any>(c);
  const id = str(b.id, "Discord user ID", { required: true, pattern: SNOWFLAKE })!;
  const role = (str(b.role, "Role", { required: true }) as Role);
  if (!ROLES.includes(role)) fail(422, "Role must be owner, admin or viewer");
  const exists = await c.env.DB.prepare("SELECT 1 FROM users WHERE id = ?").bind(id).first();
  if (exists) fail(409, "Already on the team");
  await c.env.DB.prepare("INSERT INTO users (id, username, role, added_by, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, str(b.name, "Name", { max: 60 }) || "", role, c.get("user").id, Date.now()).run();
  await audit(c, "team.add", id, { role });
  return c.json({ ok: true });
});

admin.patch("/team/:id", async (c) => {
  requireRole(c, "owner");
  const id = c.req.param("id");
  const b = await body<any>(c);
  const role = b.role as Role;
  if (!ROLES.includes(role)) fail(422, "Role must be owner, admin or viewer");
  if (id === c.get("user").id && role !== "owner") {
    const others = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND id <> ?").bind(id).first<{ n: number }>();
    if (!others?.n) fail(409, "You're the only owner. Make someone else owner first.");
  }
  await c.env.DB.prepare("UPDATE users SET role = ? WHERE id = ?").bind(role, id).run();
  await audit(c, "team.role", id, { role });
  return c.json({ ok: true });
});

admin.delete("/team/:id", async (c) => {
  requireRole(c, "owner");
  const id = c.req.param("id");
  if (id === c.get("user").id) fail(409, "You can't remove yourself");
  await c.env.DB.prepare("DELETE FROM users WHERE id = ?").bind(id).run(); // sessions go with it (ON DELETE CASCADE)
  await c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id).run();
  await audit(c, "team.remove", id);
  return c.json({ ok: true });
});

admin.post("/sessions/revoke-all", async (c) => {
  await c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND id <> ?").bind(c.get("user").id, c.get("sessionId")).run();
  await audit(c, "sessions.revoke", c.get("user").id);
  return c.json({ ok: true });
});

// ---- audit log --------------------------------------------------------------------------------------------------------
admin.get("/audit", async (c) => {
  const limit = int(c.req.query("limit") ?? 100, "limit", { min: 1, max: 500 })!;
  const before = int(c.req.query("before"), "before");
  const q = str(c.req.query("q"), "q", { max: 100 });
  const where: string[] = [];
  const args: unknown[] = [];
  if (before) { where.push("id < ?"); args.push(before); }
  if (q) { where.push("(action LIKE ? OR target LIKE ? OR username LIKE ?)"); args.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  args.push(limit);
  const { results } = await c.env.DB.prepare(`SELECT * FROM audit_log ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`)
    .bind(...args).all();
  return c.json({ entries: results });
});

// ---- settings ---------------------------------------------------------------------------------------------------------
admin.get("/settings", async (c) => {
  requireRole(c, "owner");
  const webhook = await getSetting(c.env.DB, "alert_webhook");
  let control: any;
  try {
    control = { ok: true, ...(await agent(c.env, "GET", "/v1/health")) };
  } catch (e: any) {
    control = { ok: false, error: e.message };
  }
  return c.json({
    alertWebhook: webhook ? webhook.replace(/\/[\w-]{20,}$/, "/••••••") : null,
    alertWebhookSet: !!webhook,
    control,
    publicUrl: c.env.PUBLIC_URL,
    github: { token: !!c.env.GITHUB_TOKEN, webhookSecret: !!c.env.GITHUB_WEBHOOK_SECRET },
    discordLogin: !!(c.env.DISCORD_CLIENT_ID && c.env.DISCORD_CLIENT_SECRET),
  });
});

admin.put("/settings", async (c) => {
  requireRole(c, "owner");
  const b = await body<any>(c);
  if (b.alertWebhook !== undefined) {
    const url = str(b.alertWebhook, "Discord webhook", { max: 300, pattern: /^https:\/\/(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/ });
    await setSetting(c.env.DB, "alert_webhook", url);
    await audit(c, "settings.alerts", null, url ? "set" : "cleared");
  }
  return c.json({ ok: true });
});

admin.post("/settings/test-alert", async (c) => {
  requireRole(c, "owner");
  const ok = await alert(c.env, { title: "Test alert", description: `Sent from ${c.env.APP_NAME || "VPS Manager"} by ${c.get("user").username}.`, color: 0x6366f1 });
  if (!ok) fail(422, "Couldn't post to the webhook. Check the URL.");
  return c.json({ ok: true });
});

admin.get("/github/repos", async (c) => {
  requireRole(c, "admin");
  if (!c.env.GITHUB_TOKEN) return c.json({ repos: [], tokenSet: false });
  const res = await fetch("https://api.github.com/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member", {
    headers: { authorization: `Bearer ${c.env.GITHUB_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "bot-control-panel" },
  });
  if (!res.ok) fail(502, `GitHub said ${res.status}`);
  const repos = (await res.json()) as any[];
  return c.json({
    tokenSet: true,
    repos: repos.map((r) => ({ fullName: r.full_name, private: r.private, defaultBranch: r.default_branch, pushedAt: r.pushed_at, url: r.html_url })),
  });
});
