// Login with Discord, sessions, and the middleware that protects /api.
import { Hono } from "hono";
import type { Context, Next } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { BASE, type AppEnv, type Env, type Role, type User } from "../env";
import { clientIp, now, randomHex, sha256hex } from "../lib/util";

const SESSION_DAYS = 30;
const STATE_COOKIE = "oauth_state";

function secure(c: Context) {
  return new URL(c.req.url).protocol === "https:";
}
function sessionCookieName(c: Context) {
  return secure(c) ? "__Host-sid" : "sid";
}

function ownerIds(env: Env): Set<string> {
  return new Set((env.OWNER_IDS || "").split(/[\s,]+/).filter(Boolean));
}

function redirectUri(c: Context<AppEnv>) {
  const base = c.env.PUBLIC_URL && secure(c) ? c.env.PUBLIC_URL : new URL(c.req.url).origin;
  const root = base.replace(/\/+$/, "");
  return `${root}${root.endsWith(BASE) ? "" : BASE}/auth/callback`;
}

async function createSession(c: Context<AppEnv>, userId: string) {
  const token = randomHex(32);
  const id = await sha256hex(token);
  const t = now();
  await c.env.DB.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, userId, t, t + SESSION_DAYS * 86400_000, clientIp(c), (c.req.header("user-agent") || "").slice(0, 200)).run();
  setCookie(c, sessionCookieName(c), token, {
    path: "/", httpOnly: true, secure: secure(c), sameSite: "Lax", maxAge: SESSION_DAYS * 86400,
  });
}

async function logLogin(c: Context<AppEnv>, user: { id: string; username: string }, how: string) {
  await c.env.DB.prepare("INSERT INTO audit_log (at, user_id, username, action, target, detail, ip) VALUES (?, ?, ?, 'login', NULL, ?, ?)")
    .bind(now(), user.id, user.username, how, clientIp(c)).run();
}

export const auth = new Hono<AppEnv>();

auth.get("/login", (c) => {
  if (!c.env.DISCORD_CLIENT_ID || !c.env.DISCORD_CLIENT_SECRET) {
    return c.redirect(BASE + "/login?error=discord_not_configured");
  }
  const state = randomHex(16);
  setCookie(c, STATE_COOKIE, state, { path: BASE + "/auth", httpOnly: true, secure: secure(c), sameSite: "Lax", maxAge: 600 });
  const params = new URLSearchParams({
    client_id: c.env.DISCORD_CLIENT_ID,
    response_type: "code",
    redirect_uri: redirectUri(c),
    scope: "identify",
    state,
    // "none" skips Discord's screen for someone who said yes before. After a refusal (?switch=1) Discord shows it,
    // so the person can pick another account there ("Not you?")
    prompt: c.req.query("switch") ? "consent" : "none",
  });
  return c.redirect(`https://discord.com/oauth2/authorize?${params}`);
});

auth.get("/callback", async (c) => {
  const { code, state, error } = c.req.query();
  const expected = getCookie(c, STATE_COOKIE);
  deleteCookie(c, STATE_COOKIE, { path: BASE + "/auth" });
  if (error) return c.redirect(BASE + "/login?error=cancelled");
  if (!code || !state || !expected || state !== expected) return c.redirect(BASE + "/login?error=state");

  const tokenRes = await fetch("https://discord.com/api/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: c.env.DISCORD_CLIENT_ID,
      client_secret: c.env.DISCORD_CLIENT_SECRET,
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri(c),
    }),
  });
  if (!tokenRes.ok) return c.redirect(BASE + "/login?error=discord");
  const { access_token } = (await tokenRes.json()) as { access_token: string };
  const meRes = await fetch("https://discord.com/api/users/@me", { headers: { authorization: `Bearer ${access_token}` } });
  if (!meRes.ok) return c.redirect(BASE + "/login?error=discord");
  const me = (await meRes.json()) as { id: string; username: string; global_name?: string; avatar?: string };

  const db = c.env.DB;
  let row = await db.prepare("SELECT id, role FROM users WHERE id = ?").bind(me.id).first<{ id: string; role: Role }>();
  const username = me.global_name || me.username;
  if (!row && ownerIds(c.env).has(me.id)) {
    await db.prepare("INSERT INTO users (id, username, avatar, role, created_at) VALUES (?, ?, ?, 'owner', ?)")
      .bind(me.id, username, me.avatar || null, now()).run();
    row = { id: me.id, role: "owner" };
  }
  if (!row) {
    await db.prepare("INSERT INTO audit_log (at, user_id, username, action, detail, ip) VALUES (?, ?, ?, 'login_denied', 'not on the team', ?)")
      .bind(now(), me.id, username, clientIp(c)).run();
    return c.redirect(`${BASE}/login?error=denied&id=${me.id}`);
  }
  await db.prepare("UPDATE users SET username = ?, avatar = ?, last_login = ? WHERE id = ?")
    .bind(username, me.avatar || null, now(), me.id).run();
  await createSession(c, me.id);
  await logLogin(c, { id: me.id, username }, "discord");
  return c.redirect(BASE + "/");
});

// Local development only: DEV_LOGIN=true in .dev.vars and the request comes to localhost.
auth.get("/dev", async (c) => {
  const host = new URL(c.req.url).hostname;
  // never through Cloudflare (it adds cf-connecting-ip), only on the VPS itself
  if (c.env.DEV_LOGIN !== "true" || !["localhost", "127.0.0.1"].includes(host) || c.req.header("cf-connecting-ip")) return c.notFound();
  const id = "100000000000000001";
  await c.env.DB.prepare("INSERT INTO users (id, username, role, created_at) VALUES (?, 'Local dev', 'owner', ?) ON CONFLICT(id) DO NOTHING")
    .bind(id, now()).run();
  await createSession(c, id);
  await logLogin(c, { id, username: "Local dev" }, "dev login");
  return c.redirect(BASE + "/");
});

auth.post("/logout", async (c) => {
  const token = getCookie(c, sessionCookieName(c));
  if (token) await c.env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(await sha256hex(token)).run();
  deleteCookie(c, sessionCookieName(c), { path: "/", secure: secure(c) });
  return c.json({ ok: true, next: BASE + "/login" });
});

/** Where to send someone who isn't logged in: the panel's own login page (Discord, through the 048 bot's app). */
function loginUrl(_c: Context<AppEnv>) {
  return BASE + "/login";
}

/** The panel's own session (from its Discord login), if the cookie is valid. */
async function panelUser(c: Context<AppEnv>): Promise<{ user: User; sessionId: string } | null> {
  const token = getCookie(c, sessionCookieName(c));
  if (!token) return null;
  const id = await sha256hex(token);
  const row = await c.env.DB.prepare(
    "SELECT u.id, u.username, u.avatar, u.role, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?",
  ).bind(id).first<User & { expires_at: number }>();
  if (!row || row.expires_at < now()) return null;
  return { user: { id: row.id, username: row.username, avatar: row.avatar, role: row.role }, sessionId: id };
}

/** /api middleware: a valid session, and for anything that changes data, a request from this site.
 *  The only way to get a session is the panel's own Discord login (the 048 bot's app). Being logged in on Novel's
 *  website no longer counts: the panel has its own site now. */
export async function requireSession(c: Context<AppEnv>, next: Next) {
  const who = await panelUser(c);
  if (!who) return c.json({ error: "Not logged in", login: loginUrl(c) }, 401);

  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    const origin = c.req.header("origin");
    if (!origin || origin !== new URL(c.req.url).origin) return c.json({ error: "Cross-site request refused" }, 403);
  }
  const role: Role = ownerIds(c.env).has(who.user.id) ? "owner" : who.user.role;
  c.set("user", { ...who.user, role });
  c.set("sessionId", who.sessionId);
  await next();
}
