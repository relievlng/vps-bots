// VPS Manager's Restart button for ONE bot. The main, staff and faction bots share this program (and its saved data),
// so restarting one of them means: that bot logs out of Discord and straight back in, while the other two stay online.
// It doesn't reload the code or run the start-up steps again (slash commands, emojis, panels): for that, restart the
// whole program (Restart at the top of the bot's page in VPS Manager).
//
// The website asks through scripts/restart-one.ps1, which writes data/restart-request.json { id, bot, at }. This
// program answers in data/bot-status.json, which it also keeps up to date (at least every 10 seconds) so the website
// can show each bot online or offline on its own:
//   { pid, at, bots: { main: { state: "ready" | "connecting" | "offline", since, tag }, … },
//     lastRestart: { id, bot, ok, error, seconds, at } }
// Times are milliseconds since 1970 (Date.now()). Payment mode (payment.js) doesn't load this file: while it's on,
// only a full restart works, and restart-one.ps1 says so.
import fs from 'node:fs';
import path from 'node:path';
import { Events, Status } from 'discord.js';

export const REQUEST_FILE = path.resolve('data', 'restart-request.json');
export const STATUS_FILE = path.resolve('data', 'bot-status.json');
const TAG = { main: 'main-bot', staff: 'staff-bot', faction: 'faction-bot' };
/** How long a bot may take to be back; after that every bot restarts (the program stops and run-bot.ps1 starts it) */
const READY_WAIT_MS = 90_000;
const BOOT = Date.now();

const bots = new Map(); // name -> { client, before, after, state, since }
let lastRestart = null;
let busy = false;
let timer = null;
let lastWrite = 0;
let giveUp = () => process.exit(1);

/**
 * Follows one bot's client. Called again when a bot gets a new client (the staff or faction bot starting over without
 * an intent Discord refused). before/after: what to do around this bot's restart (the staff bot holds the logs back).
 */
export function trackBot(name, client, { before, after } = {}) {
  bots.set(name, { client, before, after, state: 'connecting', since: Date.now() });
  timer ??= setInterval(tick, 1000).unref();
}

/** What to do when a bot doesn't come back: the program's own shutdown (saves everything, then stops) */
export function onGiveUp(fn) {
  giveUp = fn;
}

function stateOf(client) {
  if (!client.token) return 'offline';
  const shards = [...client.ws.shards.values()];
  if (shards.length && shards.every((s) => s.status === Status.Ready)) return 'ready';
  if (shards.some((s) => s.status === Status.Disconnected)) return 'offline';
  return 'connecting';
}

function refresh(force = false) {
  let changed = false;
  for (const b of bots.values()) {
    const state = stateOf(b.client);
    if (state !== b.state) {
      b.state = state;
      b.since = Date.now();
      changed = true;
    }
  }
  if (changed || force || Date.now() - lastWrite >= 10_000) writeStatus();
}

function writeStatus() {
  lastWrite = Date.now();
  const out = { pid: process.pid, at: lastWrite, bots: {}, lastRestart };
  for (const [name, b] of bots) out.bots[name] = { state: b.state, since: b.since, tag: b.client.user?.tag ?? null };
  const text = `${JSON.stringify(out, null, 2)}\n`;
  // Written next to it and swapped in, so the website never reads half a file
  const tmp = `${STATUS_FILE}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, STATUS_FILE);
  } catch {
    try {
      fs.writeFileSync(STATUS_FILE, text);
      fs.rmSync(tmp, { force: true });
    } catch (err) {
      console.warn(`[bots] Couldn't save the bots' status for VPS Manager: ${err.message}`);
    }
  }
}

function readRequest() {
  try {
    const j = JSON.parse(fs.readFileSync(REQUEST_FILE, 'utf8').replace(/^﻿/, ''));
    return j && typeof j.id === 'string' && typeof j.bot === 'string' ? j : null;
  } catch {
    return null; // none yet, or half written: looked at again in a second
  }
}

let handled = null;
function tick() {
  refresh();
  if (busy) return;
  const req = readRequest();
  if (!req || req.id === handled) return;
  handled = req.id;
  // A request from before this program started is old news (the restart it asked for already happened)
  if (!(Number(req.at) >= BOOT)) return;
  restart(req).catch((err) => console.error('[bots] Restart:', err));
}

function waitForReady(client, ms) {
  let stop;
  const promise = new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      stop();
      reject(new Error(`it wasn't back within ${ms / 1000} seconds`));
    }, ms);
    const ok = () => {
      stop();
      resolve();
    };
    stop = () => {
      clearTimeout(t);
      client.off(Events.ShardReady, ok);
    };
    client.on(Events.ShardReady, ok);
  });
  return { promise, cancel: () => stop() };
}

async function restart(req) {
  const name = req.bot;
  const b = bots.get(name);
  const started = Date.now();
  const done = (ok, error = null) => {
    lastRestart = { id: req.id, bot: name, ok, error, seconds: Math.round((Date.now() - started) / 100) / 10, at: Date.now() };
    refresh(true);
  };
  if (!b) return done(false, `there's no ${name} bot in this program (is its token set in .env?)`);
  const { client } = b;
  const token = client.token;
  if (!token) return done(false, `the ${name} bot isn't logged in (the log says why); restart all three bots instead`);

  busy = true;
  const tag = TAG[name] || name;
  console.log(`[${tag}] Restarting only this bot (VPS Manager): logging out of Discord and back in. The other bots stay online.`);
  // Discord forgets the bot's status line when it logs in again: put the one it had back
  const p = client.user?.presence;
  const presence = p && {
    status: p.status,
    activities: p.activities.map((a) => ({ name: a.name, type: a.type, state: a.state ?? undefined, url: a.url ?? undefined })),
  };
  try {
    b.before?.();
    await client.destroy();
    // discord.js remembers it was stopped and would skip closing the connection the next time: clear that
    if (client.ws.destroyed) client.ws.destroyed = false;
    const wait = waitForReady(client, READY_WAIT_MS);
    try {
      await client.login(token);
    } catch (err) {
      wait.cancel();
      throw err;
    }
    await wait.promise;
    if (presence) client.user.setPresence(presence);
    b.after?.(client);
    console.log(`[${tag}] Back online as ${client.user.tag} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    done(true);
  } catch (err) {
    const why = String(err.message).replace(/\.+$/, '');
    console.error(`[${tag}] Restart failed: ${why}. Restarting all the bots instead.`);
    done(false, `${why}. Restarting all three bots instead (back in about 15 seconds)`);
    setTimeout(() => giveUp(), 500);
  } finally {
    busy = false;
  }
}
