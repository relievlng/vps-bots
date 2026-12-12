import { escapeMarkdown, PermissionFlagsBits } from 'discord.js';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Discord timestamp: R = "5 minutes ago", f = full date, D = date, T = time */
export const ts = (date, style = 'R') => `<t:${Math.floor(new Date(date).getTime() / 1000)}:${style}>`;

/** 93784000 -> "1d 2h" */
export function dur(ms, parts = 2) {
  let left = Math.max(0, Number(ms) || 0);
  const out = [];
  for (const [unit, size] of [['d', 864e5], ['h', 36e5], ['m', 6e4], ['s', 1e3]]) {
    const n = Math.floor(left / size);
    if (n) {
      out.push(`${n}${unit}`);
      left -= n * size;
    }
    if (out.length === parts) break;
  }
  return out.join(' ') || '0s';
}

/** "1h30m" / "2d" / "45s" -> milliseconds (null if invalid) */
export function parseDuration(text) {
  const mult = { w: 6048e5, d: 864e5, h: 36e5, m: 6e4, s: 1e3 };
  let total = 0;
  for (const m of String(text).matchAll(/(\d+(?:\.\d+)?)\s*(w|d|h|m|s)/gi)) total += parseFloat(m[1]) * mult[m[2].toLowerCase()];
  return total > 0 ? Math.round(total) : null;
}

export const trunc = (s, n) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Put user text in a code block safely */
export function quote(text, max = 1000) {
  const t = trunc(text, max).replace(/```/g, '`​``');
  return t.trim() ? `\`\`\`\n${t}\n\`\`\`` : '*empty*';
}

export const clean = (s) => escapeMarkdown(String(s ?? ''));

/** A web address people can open: http(s) and a real domain name ("123/com" became https://0.0.0.123/com once) */
export function isWebLink(s) {
  try {
    const u = new URL(String(s ?? ''));
    return /^https?:$/.test(u.protocol) && /\.[a-z]{2,}$/i.test(u.hostname);
  } catch {
    return false;
  }
}

export const userLine = (u) => (u ? `${u} \`${u.tag ?? u.username}\`` : '*Unknown*');

export const avatar = (u) => u?.displayAvatarURL?.({ extension: 'png', size: 256 }) ?? null;

export function size(bytes) {
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

export function bar(current, max, width = 14) {
  const ratio = max ? Math.min(1, current / max) : 0;
  const filled = Math.round(ratio * width);
  return '▰'.repeat(filled) + '▱'.repeat(width - filled);
}

export const prettyPerm = (p) => p.replace(/([a-z])([A-Z])/g, '$1 $2');

/** ['license:abc', 'discord:123'] -> { license: 'abc', discord: '123' } */
export function parseIds(list) {
  const ids = {};
  for (const raw of Array.isArray(list) ? list : []) {
    const [type, ...rest] = String(raw).split(':');
    if (type && rest.length && !ids[type]) ids[type] = rest.join(':');
  }
  return ids;
}

export const money = (n) => (Number.isFinite(Number(n)) ? `$${Math.round(Number(n)).toLocaleString('en-US')}` : '?');

export function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ── Audit log lookups ("who did it?") ─────────────────────────
const groupedCounts = new Map();

/**
 * Find the audit log entry for something that just happened.
 * @param type  AuditLogEvent or an array of them
 * @param opts  target: id the action was done to, match: extra filter, within: max age in ms
 */
export async function findAudit(guild, type, { target, match, within = 10_000 } = {}) {
  if (!guild?.members?.me?.permissions.has(PermissionFlagsBits.ViewAuditLog)) return null;
  await sleep(1200); // Discord writes audit entries slightly after the gateway event
  try {
    const types = Array.isArray(type) ? type : [type];
    const logs = await guild.fetchAuditLogs(types.length === 1 ? { type: types[0], limit: 10 } : { limit: 25 });
    const now = Date.now();
    for (const entry of logs.entries.values()) {
      if (!types.includes(entry.action)) continue;
      if (target && entry.targetId !== target) continue;
      if (match && !match(entry)) continue;
      // Message deletes are grouped: Discord bumps a counter instead of making a new entry
      if (typeof entry.extra?.count === 'number') {
        const prev = groupedCounts.get(entry.id);
        groupedCounts.set(entry.id, entry.extra.count);
        if (now - entry.createdTimestamp < within || (prev !== undefined && entry.extra.count > prev)) return entry;
        continue;
      }
      if (now - entry.createdTimestamp < within) return entry;
    }
  } catch {
    /* no access */
  }
  return null;
}

export const byLine = (entry) => (entry?.executor ? `${entry.executor} \`${entry.executor.tag}\`` : '*Unknown*');
