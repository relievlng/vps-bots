// Payment mode: the three bots log in and stay online, but do nothing except show the payment notice.
//  • every panel and card they keep shows it (paymentHold.js saves each one first, so it can be put back)
//  • every log channel gets it once, then the logs stop; the FiveM bridge's logs are taken and dropped
//  • then every other message they ever posted shows it too: log cards, welcome cards, tickets… (paymentSweep.js,
//    again saving each one first). Whatever can't be changed only answers with the notice.
//  • every command, button, menu and form answers with it (only the person who used it sees that)
//  • their status in the member list says it, and their web pages (the turf drawing page) show it
// index.js starts this instead of bots.js while data/payment-mode.json says { "on": true }. Turning it off restarts the
// program normally (run-bot.ps1 starts it again 10 seconds later), and bots.js puts every card back.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { ActivityType, Client, Events, GatewayIntentBits } from 'discord.js';
import { config } from './config.js';
import { PRESENCE_TEXT, readPaymentMode, watchPaymentMode } from './paymentFlag.js';
import { applyHold, noticeIcon, noticePage, noticeReply } from './paymentHold.js';
import { swapAll } from './paymentSweep.js';

const state = readPaymentMode() ?? { on: true };
const message = state.message; // null: the default text
console.log(`[payment] Payment mode is on${state.since ? ` (since ${state.since}${state.by ? `, by ${state.by}` : ''})` : ''}: `
  + 'the bots stay online, show the payment notice everywhere and post no logs. Turn it off in Bot Control or with PAYMENT-MODE.bat.');

// ── The bots ──────────────────────────────────────────────────
const BOTS = [
  { key: 'main', who: 'main-bot', token: config.token },
  { key: 'staff', who: 'staff-bot', token: config.logsToken },
  { key: 'faction', who: 'faction-bot', token: config.factionToken },
];
const clients = {};
const started = [];
const tokens = new Set();

for (const bot of BOTS) {
  if (!bot.token || tokens.has(bot.token)) continue; // not set up, or the same as another bot's (a normal start says so)
  tokens.add(bot.token);
  const client = new Client({
    intents: [GatewayIntentBits.Guilds], // enough to answer, and to find the channels
    presence: { status: 'online', activities: [{ type: ActivityType.Custom, name: 'Custom Status', state: PRESENCE_TEXT }] },
    allowedMentions: { parse: [] },
  });
  clients[bot.key] = client;
  client.on(Events.InteractionCreate, (interaction) => answer(interaction, bot.who));
  client.on(Events.Error, (err) => console.warn(`[${bot.who}] ${err.message}`));
  started.push(new Promise((resolve) => {
    client.once(Events.ClientReady, () => {
      console.log(`[${bot.who}] Ready in payment mode as ${client.user.tag}: every card and reply shows the payment notice`);
      resolve();
    });
    client.login(bot.token).catch((err) => {
      console.error(`[${bot.who}] Login failed: ${err.message}`);
      delete clients[bot.key];
      resolve();
    });
  }));
}

/** Every command, button, menu and form: the notice, seen only by the person who used it */
async function answer(interaction, who) {
  try {
    if (interaction.isAutocomplete()) await interaction.respond([]);
    else if (interaction.isRepliable()) await interaction.reply(noticeReply(message, { since: state.since, icon: noticeIcon(interaction.client) }));
  } catch (err) {
    if (err?.code !== 10062 && err?.code !== 40060) console.warn(`[${who}] Could not answer with the payment notice: ${err.message}`); // expired / answered already
  }
}

// Once every bot is in (or after 90 seconds, with the ones that are): the panels and cards show the notice, and the
// log channels get it
Promise.race([Promise.all(started), new Promise((resolve) => setTimeout(resolve, 90_000))]).then(async () => {
  let db;
  try {
    db = JSON.parse(fs.readFileSync(path.resolve('data', 'db.json'), 'utf8')); // read only: nothing is saved in payment mode
  } catch (err) {
    console.warn(`[payment] data/db.json could not be read (${err.message}), so the panels keep what they show.`);
    return;
  }
  const warn = (line) => console.warn(`[payment] ${line}`);
  const res = await applyHold(clients, db, message, warn, { since: state.since });
  console.log(`[payment] The payment notice is up: on ${res.changed} panels and cards, and in ${res.notices} log channels`
    + `${res.failed ? ` (${res.failed} could not be changed, see above)` : ''}. Logs are paused.`);
  // then every other message they ever posted (log cards, welcome cards, tickets…): saved, then swapped, newest first
  console.log('[payment] Now every other message the bots posted (log cards, welcome cards, tickets…): each is saved, then swapped for '
    + 'the notice, the newest first. Bot Control shows how far it is.');
  const skip = new Set([db.relay?.messageId].filter(Boolean)); // the FiveM bridge reads the relay's address there
  const all = (await Promise.all(Object.entries(clients).filter(([, c]) => c.isReady()).map(([key, c]) => swapAll(c, key, { message, since: state.since, skip, warn })
    .catch((err) => {
      warn(`Swapping the ${key} bot's messages stopped: ${err.message}`);
      return null;
    })))).filter(Boolean);
  const sum = (k) => all.reduce((n, r) => n + r[k], 0);
  console.log(`[payment] Every message the bots posted shows the payment notice now: ${sum('done') + sum('already')} in ${sum('channels')} channel(s)`
    + `${sum('failed') ? `; ${sum('failed')} could not be swapped (see above)` : ''}`
    + `${sum('skipped') ? `; ${sum('skipped')} left as they were, in channels the bots can't change (their buttons only answer with the notice)` : ''}.`);
}).catch((err) => console.error('[payment]', err));

// ── FiveM ─────────────────────────────────────────────────────
// datrenches_bridge keeps sending: it gets its usual answers, and the logs are dropped (they'd only pile up on the
// FiveM server and flood Discord once payment mode is off). A poll for /fivem commands gets none after 20 seconds,
// as when nothing is waiting. A browser (the turf drawing page's link) gets the notice.
const LIMITS = { '/fivem': 2_000_000, '/fivem/screenshot': 12_000_000, '/fivem/clip': 14_000_000, '/fivem/poll': 1_000_000 };
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
let web = null;

function startFivem() {
  if (!config.bridge.secret) return; // the bridge is off in this setup anyway
  web = http.createServer((req, res) => {
    const limit = req.method === 'POST' ? LIMITS[req.url] : undefined;
    if (!limit) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        res.writeHead(402, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(req.method === 'HEAD' ? undefined : noticePage(message, { since: state.since }));
      } else {
        res.writeHead(404).end();
      }
      return;
    }
    const chunks = [];
    let total = 0;
    req.on('error', () => null);
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) req.destroy();
      else chunks.push(chunk);
    });
    req.on('end', () => {
      let body = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        /* answered below */
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.writeHead(400).end();
        return;
      }
      if (!safeEqual(body.secret ?? '', config.bridge.secret)) {
        res.writeHead(401).end();
        return;
      }
      if (req.url !== '/fivem/poll') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}'); // logs, screenshots, clips: dropped
        return;
      }
      const timer = setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true,"commands":[]}');
      }, 20_000);
      res.on('close', () => clearTimeout(timer));
    });
  });
  web.on('error', (err) => console.error(`[payment] Could not listen on port ${config.bridge.port} for the FiveM bridge: ${err.message}`));
  web.listen(config.bridge.port, config.bridge.host, () => {
    console.log(`[payment] FiveM logs and /fivem commands are paused: port ${config.bridge.port} takes the bridge's logs and drops them`);
  });
}
startFivem();

// ── Turning it off ────────────────────────────────────────────
let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  web?.close();
  Promise.allSettled(Object.values(clients).map((c) => c.destroy())).finally(() => process.exit(0));
}

watchPaymentMode(true, () => {
  console.log('[payment] Payment mode was turned off: restarting the bots normally, every card goes back to how it was');
  shutdown();
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, shutdown);
process.on('unhandledRejection', (err) => console.error('[unhandled]', err));
process.on('uncaughtException', (err) => console.error('[uncaught]', err)); // log it, keep the bots online
