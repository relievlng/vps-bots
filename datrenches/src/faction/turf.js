// The turf drawing page (faction bot): a gang's leader draws the gang's turf on the map in a browser, instead of picking
// squares in Discord. Draw turf (blocks.js) gives them a private link to it: signed with BRIDGE_SECRET, for them only and
// good for an hour. Saving checks again that they may (they still lead the gang, are faction staff, or their application
// is still open). What they draw snaps to the 150 m blocks (blockGrid.js) and is saved like a pick in Discord: one gang
// per block, the gang's block limit, the live map and the faction logs (blocks.js).
// The page is on the bot's own web server (web.js: the one datrenches_bridge posts to), which the relay (relay.js, a
// Cloudflare quick tunnel) makes reachable from the internet. The relay's address changes when it starts again, so the
// links are made fresh each time (and stop working then).
//   GET  /turf/<link>                         the page (turf.html), or a page saying why it can't open
//   POST /turf/api/state  { t }               the blocks as they are now (the page asks every 30 seconds)
//   POST /turf/api/save   { t, cells, base }  saves the drawing (base: the blocks the page started from)
//   GET  /turf/tiles/<z>/<x>/<y>.png?t=<link> the map, zoom 4 (the whole island) to 7 (the most detail)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { readRelayUrl } from '../relay.js';
import { addWebRoute, readBody, webListening } from '../web.js';
import { mapTilePng, tilesAcross, Z7 } from '../mapImage.js';
import {
  AREAS, CELL, COLS, ORIGIN, ROWS,
} from './blockGrid.js';
import { inFaction } from './common.js';

export const LINK_MINUTES = 60; // a link works this long
const TILE_GRACE = 12 * 3600_000; // the map still loads this long after (the page can stay open)
const BODY_LIMIT = 200_000; // bytes: every block on the map, twice, fits
const PAGE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'turf.html');
const blocks = () => import('./blocks.js'); // loaded when needed: blocks.js imports this file

// ── Links ──
let baseOverride; // the tests: an address, or null for "the page can't be opened"
export function setTurfBase(url) {
  baseOverride = url;
}
/** Where the page is reached from the internet: the relay's address (null: no relay running) */
const publicBase = () => (baseOverride !== undefined ? baseOverride : readRelayUrl());
/** Whether Draw turf can give out links now: the web server is up and reachable through the relay */
export const turfReady = () => !!config.bridge.secret && webListening() && !!publicBase();

const linkKey = () => crypto.createHmac('sha256', String(config.bridge.secret)).update('datrenches-turf-link').digest();
const sign = (body) => crypto.createHmac('sha256', linkKey()).update(body).digest('base64url');

/**
 * A private link to the drawing page. t, mode: whose blocks and how (blocks.js holderOf: "g<gang id>" / "a<ticket
 * channel id>", 'm' / 's' / 'a'), for this user. Null when the page can't be opened now.
 */
export function turfLink({
  t, mode, userId, guildId,
}) {
  const base = publicBase();
  if (!base || !turfReady() || !t || !userId) return null;
  const data = {
    t, m: mode, u: userId, g: guildId ?? null, x: Date.now() + LINK_MINUTES * 60_000, n: crypto.randomBytes(3).toString('hex'),
  };
  const body = Buffer.from(JSON.stringify(data)).toString('base64url');
  return `${base}/turf/${body}.${sign(body)}`;
}

/** What a link says: { t, m, u, g, x, expired } (null: not a link the bot made) */
export function readLink(token) {
  const m = /^([A-Za-z0-9_-]{16,800})\.([A-Za-z0-9_-]{43})$/.exec(String(token ?? ''));
  if (!m || !config.bridge.secret) return null;
  const want = Buffer.from(sign(m[1]));
  const got = Buffer.from(m[2]);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  let data;
  try {
    data = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!data || typeof data.t !== 'string' || typeof data.u !== 'string' || !Number.isFinite(data.x)) return null;
  return { ...data, expired: Date.now() > data.x };
}

// ── Answers ──
const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
function send(res, status, type, body, extra = {}) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const data = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  res.writeHead(status, {
    ...HEADERS, 'Content-Type': type, 'Content-Length': data.length, ...extra,
  });
  res.end(data);
}
const sendJson = (res, status, data) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(data), { 'Cache-Control': 'no-store' });
const csp = (nonce) => [
  "default-src 'none'", `script-src 'nonce-${nonce}'`, `style-src 'nonce-${nonce}'`, "img-src 'self'", "connect-src 'self'",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (ch) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[ch]));
/** Discord's **bold** and `code` as plain words (the bot's messages are written for Discord) */
const plain = (s) => String(s ?? '').replace(/\*\*|`/g, '');
/** JSON that is safe inside a <script> tag */
const scriptJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
  .replace(/\u2028/g, '\\u2028')
  .replace(/\u2029/g, '\\u2029');

/** A small page that says why the drawing page didn't open */
function messagePage(res, status, title, text) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style nonce="${nonce}">
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#1e1f22;color:#dbdee1;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:460px;margin:24px;padding:24px 28px;background:#2b2d31;border-radius:12px;border-left:4px solid #ef4444}
h1{margin:0 0 8px;font-size:20px;color:#fff}p{margin:0;color:#b5bac1}</style></head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(plain(text))}</p></main></body></html>`;
  send(res, status, 'text/html; charset=utf-8', html, { 'Cache-Control': 'no-store', 'Content-Security-Policy': csp(nonce) });
}
const NEW_LINK = 'Press Draw turf in Discord again for a new link (/gang → Draw turf, or the button on the live map).';

// ── Too many requests from one place ──
const hits = new Map(); // "what|ip" -> { n, at }
function clientIp(req) {
  const remote = req.socket?.remoteAddress ?? '';
  const cf = req.headers['cf-connecting-ip'];
  // through the relay every request comes from this PC: Cloudflare says whose it is
  return /^(::1$|127\.|::ffff:127\.)/.test(remote) && typeof cf === 'string' && cf.length < 64 ? cf : remote;
}
function tooMany(req, what, perMinute) {
  const now = Date.now();
  const key = `${what}|${clientIp(req)}`;
  let h = hits.get(key);
  if (!h || now - h.at > 60_000) hits.set(key, (h = { n: 0, at: now }));
  h.n += 1;
  if (hits.size > 5000) for (const [k, v] of hits) if (now - v.at > 60_000) hits.delete(k);
  return h.n > perMinute;
}

// ── The page ──
let template = { mtime: -1, html: '' };
function pageHtml() {
  const { mtimeMs } = fs.statSync(PAGE_FILE);
  if (mtimeMs !== template.mtime) template = { mtime: mtimeMs, html: fs.readFileSync(PAGE_FILE, 'utf8') };
  return template.html;
}
/** The map and the grid, for the page's drawing */
const MAP = {
  ...Z7,
  content: 11000, // the map ends here (zoom 7 pixels): the tiles are black past it
  tiles: Object.fromEntries([4, 5, 6, 7].map((z) => [z, tilesAcross(z)])),
  grid: {
    cell: CELL, x: ORIGIN.x, y: ORIGIN.y, cols: COLS, rows: ROWS,
  },
  places: AREAS.map((a) => ({
    name: a.label ?? a.name, x: a.x, y: a.y, big: !!a.show,
  })),
};

async function holderFor(link) {
  const b = await blocks();
  return { b, out: await inFaction(() => b.webHolder(link)) };
}

async function page(req, res, token) {
  if (tooMany(req, 'page', 30)) return messagePage(res, 429, 'Slow down', 'Too many pages were opened from here. Wait a minute, then try again.');
  const link = readLink(token);
  if (!link) return messagePage(res, 404, 'This link doesn\'t work', `It isn't a link to the drawing page, or the bot's address changed since it was made. ${NEW_LINK}`);
  if (link.expired) return messagePage(res, 410, 'This link has expired', `Links to the drawing page work for ${LINK_MINUTES} minutes. ${NEW_LINK}`);
  const { b, out } = await holderFor(link);
  if (out.error) return messagePage(res, out.status ?? 403, out.error[1], out.error[2]);
  const state = await inFaction(() => b.webState(out.h));
  const nonce = crypto.randomBytes(16).toString('base64');
  const data = scriptJson({
    ...state, token, expires: link.x, map: MAP, linkMinutes: LINK_MINUTES,
  });
  const html = pageHtml().replaceAll('__NONCE__', nonce).replace('__STATE__', () => data);
  return send(res, 200, 'text/html; charset=utf-8', html, { 'Cache-Control': 'no-store', 'Content-Security-Policy': csp(nonce) });
}

async function api(req, res, what) {
  if (req.method !== 'POST') return sendJson(res, 405, { message: 'Use POST.' });
  if (tooMany(req, 'api', 90)) return sendJson(res, 429, { message: 'Too many requests from here. Wait a minute, then try again.' });
  const raw = await readBody(req, BODY_LIMIT);
  if (!raw) return sendJson(res, 413, { message: 'That drawing is too big to save.' });
  let body = null;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    /* below */
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { message: 'That request isn\'t valid.' });
  const link = readLink(body.t);
  if (!link) return sendJson(res, 403, { error: 'link', message: `This link doesn't work any more. ${NEW_LINK}` });
  if (link.expired) return sendJson(res, 410, { error: 'expired', message: `This link has expired (they work for ${LINK_MINUTES} minutes). ${NEW_LINK} Your drawing stays on this device and comes back on the new link.` });
  const { b, out } = await holderFor(link);
  if (out.error) return sendJson(res, out.status ?? 403, { error: 'holder', title: out.error[1], message: plain(out.error[2]) });
  if (what === 'state') return sendJson(res, 200, { ok: true, state: await inFaction(() => b.webState(out.h)) });
  const list = (v) => Array.isArray(v) && v.length <= COLS * ROWS;
  if (!list(body.cells) || (body.base != null && !list(body.base))) return sendJson(res, 400, { message: 'That drawing isn\'t valid.' });
  const result = await inFaction(() => b.saveDrawing(out.h, body.cells, body.base, link.u));
  const state = await inFaction(() => b.webState(out.h));
  if (result.error) return sendJson(res, 409, { error: result.error, message: result.message, state });
  return sendJson(res, 200, {
    ok: true, message: result.message, notes: result.notes, changed: result.changed, state,
  });
}

function tile(req, res, url) {
  const m = /^\/turf\/tiles\/([4-7])\/(\d{1,2})\/(\d{1,2})\.png$/.exec(url.pathname);
  if (!m || req.method !== 'GET') return send(res, 404, 'text/plain; charset=utf-8', 'Not found');
  const link = readLink(url.searchParams.get('t'));
  if (!link || Date.now() > link.x + TILE_GRACE) return send(res, 403, 'text/plain; charset=utf-8', 'This link has expired');
  if (tooMany(req, 'tile', 1500)) return send(res, 429, 'text/plain; charset=utf-8', 'Slow down');
  const png = mapTilePng(Number(m[1]), Number(m[2]), Number(m[3]));
  if (!png) return send(res, 404, 'text/plain; charset=utf-8', 'No map here', { 'Cache-Control': 'private, max-age=3600' });
  return send(res, 200, 'image/png', png, { 'Cache-Control': 'private, max-age=86400, immutable' });
}

addWebRoute('/turf', async (req, res, url) => {
  const rest = url.pathname.slice('/turf/'.length);
  if (rest.startsWith('tiles/')) return tile(req, res, url);
  if (rest === 'api/state' || rest === 'api/save') return api(req, res, rest.slice(4));
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'text/plain; charset=utf-8', 'Method not allowed');
  if (!rest || rest.includes('/')) return messagePage(res, 404, 'Nothing here', `Open the drawing page from Discord. ${NEW_LINK}`);
  return page(req, res, rest);
});

// The whole island (zoom 4) is made from the zoom 6 tiles the first time it's asked for. After the faction bot
// starts it's made a tile at a time in the background, so the first page opens straight away.
export function warmTurfTiles() {
  if (!config.bridge.secret) return;
  const n = tilesAcross(4);
  let i = 0;
  const step = () => {
    if (i >= n * n) return;
    try {
      mapTilePng(4, i % n, Math.floor(i / n));
    } catch {
      /* the page makes it when it's asked for */
    }
    i += 1;
    setTimeout(step, 40).unref?.();
  };
  setTimeout(step, 5_000).unref?.();
}
