// The relay: a Cloudflare quick tunnel (run-relay.ps1, started at boot by the DaTrenchesRelay task) carries the FiveM
// server's logs, screenshots, clips and /fivem commands to this PC, because the FiveM host can't connect to it directly.
// A quick tunnel gets a new random address whenever it starts again (a reboot, a crash), and the FiveM server would
// lose the bot. So the staff bot keeps the address on a "board": one message in the Server Events log channel, posted
// by its own webhook. datrenches_bridge 3.6.1+ learns where that message is from its polls. When the bot stops
// answering, it reads the message (anyone with the webhook's link can, no bot token needed) and switches to the
// address on it. The address is signed with BRIDGE_SECRET, so whoever gets hold of that link can't send the bridge
// (and its secret) anywhere else.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MessageFlags } from 'discord.js';
import { config } from './config.js';
import { e } from './emojis.js';
import { logCard, logTarget, sendLog } from './logs.js';
import { pullVersion } from './pull.js';
import { db, save } from './store.js';
import { Card, Colors } from './ui.js';
import { sleep, ts } from './util.js';

const CHECK_MS = 15_000; // how often relay-url.txt is read
const VERIFY_MS = 30 * 60_000; // how often the bot makes sure the board is still there (posted again if it was deleted)
export const FOLLOWS_FROM = '3.6.1'; // datrenches_bridge finds a new address by itself since this version
const URL_RE = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

const state = {
  client: null, timer: null, busy: null, warned: new Set(),
};
const relayFile = () => process.env.RELAY_URL_FILE || path.resolve('cloudflared', 'relay-url.txt');
const hookName = () => `${config.brand} Relay`.replace(/discord|clyde/gi, '').trim().slice(0, 80) || 'Relay';

const olderThan = (a, b) => {
  const x = String(a).split('.').map((n) => Number.parseInt(n, 10) || 0);
  const y = String(b).split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
};

function warnOnce(key, text) {
  if (state.warned.has(key)) return;
  state.warned.add(key);
  console.warn(`[relay] ${text}`);
}

/** The relay's address as run-relay.ps1 wrote it (one line), or null: no relay on this PC, or the file is half-written */
export function readRelayUrl(file = relayFile()) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  if (!text.endsWith('\n')) return null;
  const url = text.trim().toLowerCase().replace(/\/+$/, '');
  return URL_RE.test(url) ? url : null;
}

/** HMAC-SHA256 of "address|at" with BRIDGE_SECRET (the bridge's sign.js makes the same one to check it) */
export const relaySignature = (url, at) => crypto.createHmac('sha256', config.bridge.secret).update(`${url}|${at}`).digest('hex');

/** The line on the board that the bridge reads */
export const boardLine = (url, at) => `datrenches-relay|${url}|${at}|${relaySignature(url, at)}`;

function boardPayload(url, at) {
  const card = new Card(Colors.light).text([
    '## 📡 Relay Address',
    '-# The FiveM server reads this message to find the bot, so leave it here',
  ]).sep().text([
    `The FiveM server sends its logs and fetches /fivem commands through **${url}**`,
    'When the relay starts again (after a reboot or a crash) it gets a new address. The bot changes it here, and datrenches_bridge 3.6.1+ reads it and switches by itself. If this message is deleted, the bot posts it again.',
    '🔐 Signed with BRIDGE_SECRET, so only this bot can change where the server sends things.',
  ]).footer(`Changed ${ts(at * 1000, 'f')} • \`${boardLine(url, at)}\``);
  return {
    username: hookName(),
    avatar_url: state.client?.user?.displayAvatarURL?.({ extension: 'png', size: 256 }),
    flags: MessageFlags.IsComponentsV2,
    components: [card.build().toJSON()],
    allowed_mentions: { parse: [] },
  };
}

const withQuery = (url, params) => {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u;
};

// One webhook request (waits out Discord's rate limit a few times)
async function request(method, url, body) {
  for (let i = 0; i < 4; i += 1) {
    const res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status !== 429) return res;
    const wait = Number((await res.json().catch(() => ({}))).retry_after) || 2;
    await sleep(wait * 1000 + 250);
  }
  throw new Error('Discord kept rate-limiting the relay address message');
}

// The message is gone (404 Unknown Message), or the whole webhook (401, or 404 Unknown Webhook: a new one is made)
async function forget(res) {
  const code = Number((await res.json().catch(() => ({}))).code) || 0;
  if (res.status === 401 || code === 10015) db.relay.webhook = null;
  db.relay.messageId = null;
}

/** The board's webhook: the one made before, else a new one in the Server Events log channel */
async function boardWebhook() {
  const r = db.relay;
  if (r.webhook) return r.webhook;
  const target = logTarget('fivem_server');
  if (target?.webhook) {
    r.webhook = String(target.webhook).replace(/\/+$/, '');
    return r.webhook;
  }
  if (!target?.channelId || !state.client) {
    warnOnce('channel', 'There is no Server Events log channel yet, so the relay address isn\'t posted for the FiveM server.');
    return null;
  }
  const channel = await state.client.channels.fetch(target.channelId).catch(() => null);
  if (!channel?.createWebhook) return null;
  try {
    const made = await channel.createWebhook({ name: hookName(), reason: 'Posts the relay address that the FiveM server (datrenches_bridge) follows' });
    r.webhook = made.url;
    save();
    console.log(`[relay] Made a webhook in #${channel.name} for the relay address message`);
    return r.webhook;
  } catch (err) {
    warnOnce('webhook', `Could not make a webhook in #${channel.name} for the relay address (${err.message}). The staff bot needs Manage Webhooks there.`);
    return null;
  }
}

// Posts the board, or edits it to the current address. verify: first make sure it's still there.
async function updateBoard({ verify }) {
  const r = db.relay;
  let hook = await boardWebhook();
  if (!hook) return;
  if (r.messageId && verify) {
    const res = await request('GET', `${hook}/messages/${r.messageId}`);
    if (res.status === 404 || res.status === 401) {
      await forget(res);
      console.log('[relay] The relay address message was deleted: posting it again');
    }
    r.checkedAt = Date.now();
  }
  if (r.messageId && r.shown !== r.at) {
    const { flags, components, allowed_mentions: allowedMentions } = boardPayload(r.url, r.at);
    const res = await request('PATCH', withQuery(`${hook}/messages/${r.messageId}`, { with_components: 'true' }), { flags, components, allowed_mentions: allowedMentions });
    if (res.ok) r.shown = r.at;
    else if (res.status === 404 || res.status === 401) await forget(res);
    else console.warn(`[relay] Could not update the relay address message (HTTP ${res.status})`);
  }
  if (!r.messageId) {
    hook = r.webhook ?? await boardWebhook();
    if (!hook) return;
    const res = await request('POST', withQuery(hook, { wait: 'true', with_components: 'true' }), boardPayload(r.url, r.at));
    if (res.ok) {
      r.messageId = String((await res.json()).id);
      r.shown = r.at;
      r.checkedAt = Date.now();
      console.log('[relay] Posted the relay address for the FiveM server in the Server Events log channel');
    } else {
      console.warn(`[relay] Could not post the relay address (HTTP ${res.status}): ${(await res.text().catch(() => '')).slice(0, 200)}`);
      if (res.status === 404 || res.status === 401) r.webhook = null; // that webhook is gone: a new one next time
    }
  }
  save();
}

// A log card when the address changed: with 3.6.1+ the server follows by itself, older ones need the new address
function announce(from, to) {
  const v = pullVersion();
  const follows = v && !olderThan(v, FOLLOWS_FROM);
  const card = logCard('fivem_server', 'Relay Address Changed', 'link').text([
    `${e('restart')} The relay started again, so it has a new address: **${to}**`,
    `${e('clock')} Before: ${from}`,
  ]).text(follows
    ? `${e('check')} The FiveM server runs datrenches_bridge v${v}: it finds the new address by itself, within about two minutes.`
    : [
      `${e('warning')} ${v ? `The FiveM server runs datrenches_bridge v${v}, which` : 'A datrenches_bridge older than 3.6.1'} can't find the new address by itself. Run this in the txAdmin console, and change datrenches_url in server.cfg too:`,
      `\`\`\`\nset datrenches_url "${to}/fivem"\nrestart datrenches_bridge\n\`\`\``,
      `-# datrenches_bridge ${FOLLOWS_FROM} and newer follow the address by themselves.`,
    ]);
  sendLog(null, 'fivem_server', card).catch(() => null);
}

/** Reads relay-url.txt and brings the board up to date. verify: also make sure the message is still there. */
export function relayCheck({ verify = false } = {}) {
  if (!config.bridge.secret) return Promise.resolve();
  if (state.busy) return state.busy;
  state.busy = (async () => {
    const url = readRelayUrl();
    if (!url) return;
    const r = db.relay;
    if (r.url !== url) {
      const from = r.url;
      r.url = url;
      r.at = Math.max(Math.floor(Date.now() / 1000), (Number(r.at) || 0) + 1); // only ever goes up: the bridge ignores older ones
      save();
      console.log(`[relay] ${from ? `New relay address: ${url} (was ${from})` : `Relay address: ${url}`}`);
      if (from) announce(from, url);
    }
    await updateBoard({ verify: verify || Date.now() - (Number(r.checkedAt) || 0) > VERIFY_MS });
  })().catch((err) => console.warn(`[relay] ${err.message}`)).finally(() => {
    state.busy = null;
  });
  return state.busy;
}

/** Start watching the relay's address (client: the staff bot, which makes the webhook). watch: false = check once. */
export function relayReady(client, { watch = true } = {}) {
  state.client = client;
  if (!config.bridge.secret) return Promise.resolve();
  if (watch && !state.timer) {
    state.timer = setInterval(() => relayCheck(), CHECK_MS);
    state.timer.unref?.();
  }
  return relayCheck({ verify: true });
}

/**
 * Added to a poll's answer while the bridge doesn't know the board (or it moved): where the message is, and the
 * address on it now. The bridge sends back the key it has, so this goes out once, not with every poll.
 */
export function relayForPoll(body) {
  const r = db.relay;
  if (!r.url || !r.webhook || !r.messageId || r.shown !== r.at) return null;
  const key = `${r.at}:${r.messageId}`;
  if (String(body?.relayKey ?? '') === key) return null;
  return {
    board: `${r.webhook}/messages/${r.messageId}`, url: r.url, at: String(r.at), key,
  };
}
