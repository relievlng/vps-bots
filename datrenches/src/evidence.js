// Screenshots and clips of each FiveM player, kept so a ban can carry the latest ones, and a ban appeal ticket can show
// the player why they were banned. txAdmin kicks a banned player the moment the ban goes through, so there's no time
// to take a new screenshot then: the ban takes the ones from the 24 hours before it.
//   • Our own screenshots and clips (the Screenshot + clip button, /fivem screenshot and clip, anticheat flags) are
//     saved as files in data/evidence; Reaper AntiCheat's are links to its own site.
//   • db.evidence.players[<record key>]: the newest few of each player (2 days; the files go after that)
//   • db.evidence.bans[<BAN ID>]: what a ban carries (kept 180 days, the files too)
import fs from 'node:fs';
import path from 'node:path';
import { recordKeyOf } from './staff.js';
import { db, save } from './store.js';
import { trunc } from './util.js';

const PER_PLAYER = 6;
const PLAYER_KEEP_MS = 2 * 86_400_000;
export const BEFORE_BAN_MS = 24 * 3_600_000; // what a ban takes along
const BAN_KEEP_MS = 180 * 86_400_000;
const PER_BAN = 8;
const MAX_FILE = 9_800_000;

const dir = () => path.resolve('data', 'evidence');
const E = () => {
  db.evidence ??= {};
  db.evidence.players ??= {};
  db.evidence.bans ??= {};
  return db.evidence;
};
const banKey = (banId) => String(banId ?? '').trim().toUpperCase();
const fileOf = (name) => path.join(dir(), path.basename(String(name)));

let counter = 0;
const newId = () => `${Date.now().toString(36)}${(counter += 1).toString(36)}`;

/** Is this file still part of any player's or ban's evidence? */
function inUse(file) {
  const { players, bans } = E();
  return Object.values(players).some((list) => list.some((x) => x.file === file))
    || Object.values(bans).some((b) => b.items.some((x) => x.file === file));
}

function dropFiles(items) {
  for (const x of items) {
    if (!x.file || inUse(x.file)) continue;
    try {
      fs.unlinkSync(fileOf(x.file));
    } catch {
      /* already gone */
    }
  }
}

/**
 * Remember a screenshot or clip of a player.
 * item: { kind: 'screenshot' | 'clip' | 'reaper', data?: Buffer, name?: file name, url?: Reaper's screenshot link,
 * clipUrl?: Reaper's screen recording link, why?: what it was taken for }
 */
export function keepEvidence(identifiers, item, now = Date.now()) {
  const key = recordKeyOf(identifiers ?? []);
  if (!key || (!item.data && !item.url && !item.clipUrl)) return null;
  const entry = {
    id: newId(), at: now, kind: item.kind, why: item.why ? trunc(String(item.why), 200) : null,
  };
  if (item.data) {
    if (!Buffer.isBuffer(item.data) || item.data.length > MAX_FILE) return null;
    const ext = path.extname(String(item.name ?? '')).toLowerCase().replace(/[^.a-z0-9]/g, '') || (item.kind === 'clip' ? '.webm' : '.jpg');
    entry.file = `${entry.id}${ext}`;
    fs.mkdirSync(dir(), { recursive: true });
    fs.writeFileSync(fileOf(entry.file), item.data);
  }
  if (item.url) entry.url = String(item.url);
  if (item.clipUrl) entry.clipUrl = String(item.clipUrl);
  const ev = E();
  const list = [entry, ...(ev.players[key] ?? [])];
  ev.players[key] = list.filter((x) => now - x.at < PLAYER_KEEP_MS).slice(0, PER_PLAYER);
  dropFiles(list.filter((x) => !ev.players[key].includes(x)));
  save();
  return entry;
}

/**
 * A ban went through: it keeps the player's screenshots and clips from the 24 hours before it (for the appeal).
 * Returns what it kept (newest first).
 */
export function pinToBan(banId, identifiers, now = Date.now()) {
  const id = banKey(banId);
  const key = recordKeyOf(identifiers ?? []);
  if (!id || !key) return [];
  const items = (E().players[key] ?? []).filter((x) => x.at <= now && now - x.at < BEFORE_BAN_MS)
    .sort((a, b) => b.at - a.at).slice(0, PER_BAN).map((x) => ({ ...x }));
  E().bans[id] = { at: now, key, items };
  save();
  return items;
}

/** Evidence that came after the ban was saved (Reaper's, taken as it went through) */
export function addToBan(banId, identifiers, item, now = Date.now()) {
  const id = banKey(banId);
  if (!id) return null;
  const entry = keepEvidence(identifiers, item, now);
  if (!entry) return null;
  const ban = (E().bans[id] ??= { at: now, key: recordKeyOf(identifiers ?? []), items: [] });
  ban.items = [{ ...entry, atBan: true }, ...ban.items].slice(0, PER_BAN);
  save();
  return entry;
}

/** What a ban carries, newest first ([] when nothing was kept) */
export const banEvidence = (banId) => E().bans[banKey(banId)]?.items ?? [];

/** The file of a kept screenshot or clip, or null if it's gone */
export function evidenceFile(item) {
  if (!item?.file) return null;
  const file = fileOf(item.file);
  return fs.existsSync(file) ? file : null;
}

/** "2 screenshots, 1 clip and a Reaper screenshot" */
export function evidenceSummary(items) {
  const count = (fn) => items.filter(fn).length;
  const said = (n, one, many) => (n === 1 ? one : `${n} ${many}`);
  const parts = [
    [count((x) => x.kind === 'screenshot' && x.file), 'a screenshot', 'screenshots'],
    [count((x) => x.kind === 'clip' && x.file), 'a clip', 'clips'],
    [count((x) => x.kind === 'reaper' && x.url), 'a Reaper screenshot', 'Reaper screenshots'],
    [count((x) => x.kind === 'reaper' && x.clipUrl), 'a Reaper screen recording', 'Reaper screen recordings'],
  ].filter(([n]) => n).map(([n, one, many]) => said(n, one, many));
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0] ?? '';
}

/** Old evidence goes (once a day, and at start): players' after 2 days, bans' after 180, and their files */
export function pruneEvidence(now = Date.now()) {
  const ev = E();
  const gone = [];
  for (const [key, list] of Object.entries(ev.players)) {
    const kept = list.filter((x) => now - x.at < PLAYER_KEEP_MS);
    gone.push(...list.filter((x) => !kept.includes(x)));
    if (kept.length) ev.players[key] = kept;
    else delete ev.players[key];
  }
  for (const [id, ban] of Object.entries(ev.bans)) {
    if (now - ban.at < BAN_KEEP_MS) continue;
    gone.push(...ban.items);
    delete ev.bans[id];
  }
  if (gone.length) {
    dropFiles(gone);
    save();
  }
  return gone.length;
}

let timer = null;
export function evidenceReady() {
  pruneEvidence();
  if (!timer) {
    timer = setInterval(() => pruneEvidence(), 6 * 3_600_000);
    timer.unref?.();
  }
}
