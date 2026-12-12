// Small shared helpers for the agent: .env loading, wildcard matching, JSON responses.
import fs from "node:fs";
import path from "node:path";

/** Reads KEY=value lines from a .env file into process.env (existing variables win). */
export function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
    PANEL_KEYS.add(key);
  }
}

// The panel's own settings (.env) are for the panel only. Bots read the same names (PUBLIC_URL, PORT, OWNER_IDS...)
// from their own .env, and python-dotenv doesn't override what's already set, so they must not inherit ours.
const PANEL_KEYS = new Set([
  "PORT", "HOST", "PUBLIC_URL", "DATA_DIR", "BOTS_CONFIG", "APP_NAME", "DEV_LOGIN", "OWNER_IDS",
  "DISCORD_CLIENT_ID", "DISCORD_CLIENT_SECRET", "GITHUB_TOKEN", "GITHUB_WEBHOOK_SECRET",
]);

/** Environment for anything the panel starts (bot scripts, git, pip): the VPS's own, without the panel's settings. */
export function botEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!PANEL_KEYS.has(k.toUpperCase()) && !/^GIT_CONFIG_/i.test(k)) env[k] = v;
  }
  return Object.assign(env, extra);
}

const wildcardCache = new Map();
/** PowerShell-style -like: * and ? wildcards, case-insensitive, whole string. */
export function like(text, pattern) {
  if (!pattern) return true;
  if (text == null) return false;
  let re = wildcardCache.get(pattern);
  if (!re) {
    const src = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
    re = new RegExp(`^${src}$`, "is");
    wildcardCache.set(pattern, re);
  }
  return re.test(text);
}

export function resolveIn(base, p) {
  return path.isAbsolute(p) ? p : path.join(base, p);
}

export function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(data),
  });
  res.end(data);
}

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function stripAnsi(s) {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

/** Decodes a log file chunk: UTF-16LE (Windows PowerShell 5.1 Out-File) or UTF-8. */
export function decodeText(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
  // Heuristic for UTF-16LE without BOM (tail of a file): many zero bytes at odd positions
  let zeros = 0;
  const sample = Math.min(buf.length, 2000);
  for (let i = 1; i < sample; i += 2) if (buf[i] === 0) zeros++;
  if (sample > 20 && zeros > sample / 4) return buf.toString("utf16le");
  return buf.toString("utf8");
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One KEY=value setting from a .env file (null if the file or setting is missing). Comments and blank lines are
 *  skipped, "export " and quotes around the value are dropped, and a later line wins, as when the bot loads it. */
export function readEnvSetting(file, key) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  let value = null;
  for (const raw of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1 || line.slice(0, eq).replace(/^export\s+/, "").trim() !== key) continue;
    let v = line.slice(eq + 1).trim();
    if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0]) v = v.slice(1, -1);
    value = v;
  }
  return value || null;
}

/** The Discord user ID a bot token belongs to (its first part is that ID in base64), or null. */
export function tokenBotId(token) {
  const first = String(token || "").split(".")[0];
  if (!first) return null;
  const id = Buffer.from(first.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  return /^\d{15,25}$/.test(id) ? id : null;
}
