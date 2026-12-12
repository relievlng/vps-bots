import { HTTPException } from "hono/http-exception";
import type { Context } from "hono";
import type { AppEnv, Role } from "../env";

const enc = new TextEncoder();

export function hex(buf: ArrayBuffer | Uint8Array): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const bytes = (data: string | Uint8Array) => (typeof data === "string" ? enc.encode(data) : data) as Uint8Array<ArrayBuffer>;

export async function sha256hex(data: string | Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", bytes(data)));
}

export async function hmacHex(secret: string, data: string | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, bytes(data)));
}

export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function randomHex(bytes = 32): string {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}

const KEY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 chars, no 0/O/1/I: every byte maps evenly
export function licenseCode(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const chars = [...bytes].map((b) => KEY_ALPHABET[b & 31]);
  const groups = [0, 4, 8].map((i) => chars.slice(i, i + 4).join(""));
  return `${prefix.toUpperCase()}-${groups.join("-")}`;
}

export function fail(status: 400 | 401 | 403 | 404 | 409 | 422 | 500 | 502 | 503, message: string): never {
  throw new HTTPException(status, { message });
}

export const RANK: Record<Role, number> = { viewer: 1, admin: 2, owner: 3 };

export function requireRole(c: Context<AppEnv>, role: Role) {
  const user = c.get("user");
  if (!user || RANK[user.role] < RANK[role]) fail(403, `This needs the ${role} role.`);
}

export function now() {
  return Date.now();
}

export function clientIp(c: Context): string | null {
  return c.req.header("cf-connecting-ip") || null;
}

export async function audit(c: Context<AppEnv>, action: string, target: string | null, detail?: unknown) {
  const user = c.get("user");
  await c.env.DB.prepare(
    "INSERT INTO audit_log (at, user_id, username, action, target, detail, ip) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).bind(now(), user?.id ?? null, user?.username ?? null, action, target,
    detail === undefined ? null : typeof detail === "string" ? detail : JSON.stringify(detail), clientIp(c)).run();
}

export async function getSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function setSetting(db: D1Database, key: string, value: string | null) {
  if (value === null) await db.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
  else await db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, value).run();
}

// ---- input checking (small on purpose: the panel is the only client) -------------------------------------------------
export function str(v: unknown, field: string, { max = 500, required = false, pattern }: { max?: number; required?: boolean; pattern?: RegExp } = {}): string | null {
  if (v === undefined || v === null || v === "") {
    if (required) fail(422, `${field} is required`);
    return null;
  }
  if (typeof v !== "string" && typeof v !== "number") fail(422, `${field} must be text`);
  const s = String(v).trim();
  if (required && !s) fail(422, `${field} is required`);
  if (s.length > max) fail(422, `${field} is too long (max ${max})`);
  if (pattern && s && !pattern.test(s)) fail(422, `${field} has the wrong format`);
  return s || null;
}

export function int(v: unknown, field: string, { min = 0, max = 1e12, required = false }: { min?: number; max?: number; required?: boolean } = {}): number | null {
  if (v === undefined || v === null || v === "") {
    if (required) fail(422, `${field} is required`);
    return null;
  }
  const n = Number(v);
  if (!Number.isInteger(n)) fail(422, `${field} must be a whole number`);
  if (n < min || n > max) fail(422, `${field} must be between ${min} and ${max}`);
  return n;
}

export function bool(v: unknown): number {
  return v === true || v === 1 || v === "1" || v === "true" ? 1 : 0;
}

export const SNOWFLAKE = /^\d{15,21}$/;

export async function body<T = Record<string, unknown>>(c: Context): Promise<T> {
  try {
    return (await c.req.json()) as T;
  } catch {
    fail(400, "Send a JSON body");
  }
}
