// Live FiveM / txAdmin server status: auto-updating panel, bot presence, /status (with a Players button),
// online/offline logs and restart countdowns (from RESTART_TIMES or live txAdmin events).
// serverEvents tells other features what happens to the server (restart announcements use it):
//   'online' { downFor } • 'offline' { upFor } • 'restartScheduled' { at, source, reason, by }
//   'restartSkipped' { by } • 'shuttingDown' { by, at, reason, source }
//   'checked' { online }: the first check after the bot started (no online/offline card for that one)
// Where the status comes from, in order: datrenches_bridge (through the relay), the server itself, FiveM's server list.
import { EventEmitter } from 'node:events';
import {
  ActivityType, ButtonStyle, InteractionContextType, MessageFlags, SlashCommandBuilder,
} from 'discord.js';
import { config } from './config.js';
import { db, save } from './store.js';
import { e } from './emojis.js';
import { logCard, sendLog } from './logs.js';
import {
  pullActive, pullAlive, pullCommand, pullLastAt,
} from './pull.js';
import {
  bannerHash, bannerIsFile, btn, Card, Colors, linkBtn, notice, v2,
} from './ui.js';
import { clean, dur, trunc, ts } from './util.js';

export const serverEvents = new EventEmitter();
const emit = (name, data) => {
  try {
    serverEvents.emit(name, data);
  } catch (err) {
    console.warn(`[status] ${name} listener failed: ${err.message}`);
  }
};

const state = {
  online: false,
  known: false, // false until the first check finishes
  checkedAt: 0,
  since: null, // online since
  downSince: null,
  players: [],
  count: 0, // players online (FiveM's server list may count them without naming them)
  max: 0,
  hostname: '',
  ping: 0,
  info: null,
  via: 'direct',
  txRestartAt: null, // from txAdmin scheduledRestart events
  shuttingDown: null, // { at, by }
  peak: 0,
  endpoint: null, // ip:port found from the join code (when FIVEM_HOST is empty)
};
let infoCache = { at: 0, data: null };
let client = null;
let polling = false;
/** A check is running (poll() does nothing until it's done; the tests wait for it before checking themselves) */
export const pollRunning = () => polling;

const stripColors = (s) => String(s ?? '').replace(/\^\d/g, '').replace(/~[a-zA-Z]~/g, '').trim();
const waitUntil = async (fn, ms) => {
  const end = Date.now() + ms;
  while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 250));
};

/** "ip:port" of the FiveM server: FIVEM_HOST if set, otherwise discovered from the cfx.re join code */
export function serverAddress() {
  if (config.fivem.host) return `${config.fivem.host}:${config.fivem.port}`;
  return state.endpoint;
}

/** Small summary for other features (e.g. the Server Live announcement) */
export const liveInfo = () => ({ online: state.online, players: state.count, max: state.max, known: state.known });

async function getJSON(url, headers = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(6000), headers: { 'User-Agent': 'DaTrenchesBot/1.0', ...headers } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// cfx.re/join/<code> answers with the server's address in a header, even when the server list doesn't show the
// server (for example while it's offline). Checked at most every 10 minutes.
let joinLookupAt = 0;
async function resolveJoinCode() {
  if (config.fivem.host || !config.fivem.joinCode || Date.now() - joinLookupAt < 600_000) return serverAddress();
  joinLookupAt = Date.now();
  const res = await fetch(`https://cfx.re/join/${encodeURIComponent(config.fivem.joinCode)}`, {
    redirect: 'manual', signal: AbortSignal.timeout(6000), headers: { 'User-Agent': 'DaTrenchesBot/1.0' },
  }).catch(() => null);
  const found = /^http:\/\/([\w.-]+:\d{2,5})\/?$/.exec(res?.headers.get('x-citizenfx-url') ?? '')?.[1];
  if (found && state.endpoint !== found) {
    state.endpoint = found;
    console.log(`[status] Found the FiveM server at ${found} from join code ${config.fivem.joinCode}`);
  }
  return serverAddress();
}

async function fetchDirect() {
  const address = serverAddress() ?? await resolveJoinCode();
  if (!address) throw new Error('Server address not known yet');
  const base = `http://${address}`;
  const started = Date.now();
  const [dyn, players] = await Promise.all([getJSON(`${base}/dynamic.json`), getJSON(`${base}/players.json`)]);
  const ping = Date.now() - started;
  if (!infoCache.data || Date.now() - infoCache.at > 300_000) {
    infoCache = { at: Date.now(), data: await getJSON(`${base}/info.json`).catch(() => infoCache.data) };
  }
  return {
    players: Array.isArray(players) ? players : [],
    max: Number(dyn.sv_maxclients) || Number(infoCache.data?.vars?.sv_maxClients) || 0,
    hostname: dyn.hostname || infoCache.data?.vars?.sv_projectName,
    info: infoCache.data,
    ping,
    via: 'direct',
  };
}

// FiveM's server list knows the city as long as it checks in with FiveM (lastSeen), even when neither the bridge nor
// the bot's own check can reach it. The list moved to frontend.cfx-services.net: the old address answers 404 for every
// server. Right after a crash or a restart the list still shows the city for a few minutes, so it only counts when the
// city checked in AFTER the bridge went quiet (a bridge that stopped with its server isn't overruled).
const CFX_LISTS = ['https://frontend.cfx-services.net', 'https://servers-frontend.fivem.net'];
// The city checks in with FiveM every 3 minutes and the list shows it about a minute later (measured 2026-12-05), so
// lastSeen is up to ~4 minutes old while all is well. Not seen for this long (one missed check-in allowed): down.
const CFX_FRESH_MS = 8 * 60_000;
const QUIET_MARGIN_MS = 60_000; // the city checked in this long after the bridge's last poll: only the link is broken

async function fetchCfx() {
  const started = Date.now();
  let d = null;
  for (const base of CFX_LISTS) {
    d = (await getJSON(`${base}/api/servers/single/${encodeURIComponent(config.fivem.joinCode)}`).catch(() => null))?.Data ?? null;
    if (d) break;
  }
  if (!d) throw new Error('Not on FiveM\'s server list');
  const seenAt = Date.parse(d.lastSeen ?? '') || started;
  if (started - seenAt > CFX_FRESH_MS) throw new Error('FiveM\'s server list hasn\'t seen it lately');
  const quietSince = Math.max(pullLastAt(), db.fivem.bridgeAt ?? 0);
  if (quietSince && seenAt < quietSince + QUIET_MARGIN_MS) throw new Error('Last seen before its bridge went quiet');
  // remember the server's real address so status + /fivem commands can talk to it directly
  const endpoint = (d.connectEndPoints ?? []).find((x) => /^\d{1,3}(\.\d{1,3}){3}:\d{2,5}$/.test(String(x)));
  if (endpoint && !config.fivem.host && state.endpoint !== endpoint) {
    state.endpoint = endpoint;
    console.log(`[status] Found the FiveM server at ${endpoint} from join code ${config.fivem.joinCode}`);
  }
  const players = Array.isArray(d.players) ? d.players : [];
  return {
    players,
    count: Math.max(Number(d.clients) || 0, players.length),
    max: Number(d.sv_maxclients) || Number(d.vars?.sv_maxClients) || 0,
    hostname: d.hostname,
    info: { vars: d.vars ?? {}, resources: d.resources ?? [], server: d.server },
    ping: Date.now() - started,
    via: 'cfx.re',
  };
}

// Through datrenches_bridge while it fetches commands from the bot (pull.js). Its host may not let the bot connect to
// the server, and then the direct check would say "offline" while people are playing.
let bridgeSavedAt = 0;
async function fetchViaBridge() {
  const started = Date.now();
  const res = await pullCommand('players', {}, 12_000);
  // remembered, so after a restart the bot waits for the bridge (and knows when it went quiet); written to disk with
  // the next save, and at least every 10 minutes
  db.fivem.bridgeAt = Date.now();
  if (Date.now() - bridgeSavedAt > 600_000) {
    bridgeSavedAt = Date.now();
    save();
  }
  return {
    players: Array.isArray(res.players) ? res.players : [],
    max: Number(res.max) || state.max || 0,
    hostname: res.hostname || state.hostname,
    info: { server: res.server || state.info?.server, vars: { ...(state.info?.vars ?? {}), ...(res.bannerDetail ? { banner_detail: res.bannerDetail } : {}) } },
    ping: Date.now() - started,
    via: 'bridge',
  };
}

export async function poll() {
  if (polling || !client) return;
  polling = true;
  try {
    // The bot just started and the server's bridge fetched commands lately: it asks again within seconds, so wait
    // for it. Checking without it says "offline", and the next check would then post "Server Online" for nothing.
    if (!state.known && !pullActive() && Date.now() - (db.fivem.bridgeAt ?? 0) < 7 * 86_400_000) await waitUntil(pullActive, 15_000);
    let data = null;
    if (pullActive()) {
      data = await fetchViaBridge().catch(() => null);
      // No answer (lost on the way), but its bridge is checking in right now, so the server is up: keep what we knew
      if (!data && state.online && pullAlive()) {
        data = {
          players: state.players, count: state.count, max: state.max, hostname: state.hostname, info: state.info, ping: state.ping, via: 'bridge',
        };
      }
    }
    if (!data) {
      try {
        data = await fetchDirect();
      } catch {
        if (config.fivem.joinCode) data = await fetchCfx().catch(() => null);
      }
    }
    const wasOnline = state.online;
    const wasKnown = state.known;
    state.checkedAt = Date.now();
    state.known = true;
    state.online = !!data;
    if (data) {
      Object.assign(state, data);
      state.count = Number.isFinite(data.count) ? data.count : data.players.length;
      state.hostname = stripColors(data.hostname) || config.brand;
      const today = new Date().toDateString();
      if (state.peakDay !== today) Object.assign(state, { peakDay: today, peak: 0 });
      state.peak = Math.max(state.peak, state.count);
    } else {
      state.players = [];
      state.count = 0;
    }

    if (state.online && !wasOnline) {
      const downFor = state.downSince ? Date.now() - state.downSince : null;
      state.since = Date.now();
      state.downSince = null;
      state.txRestartAt = null;
      state.shuttingDown = null;
      if (wasKnown) {
        emit('online', { downFor });
        await sendLog(client, 'fivem_server', logCard('fivem_server', 'Server Online', 'online').text([
          `${e('server')} **${clean(state.hostname)}** is back up.`,
          downFor ? `${e('clock')} **Downtime:** ${dur(downFor)}` : null,
          `${e('users')} **Players:** ${state.count}/${state.max}`,
        ]));
      }
    } else if (!state.online && (wasOnline || !wasKnown)) {
      const upFor = state.since ? Date.now() - state.since : null;
      state.downSince = Date.now();
      state.since = null;
      if (wasOnline) {
        emit('offline', { upFor });
        await sendLog(client, 'fivem_server', logCard('fivem_server', state.shuttingDown ? 'Server Restarting' : 'Server Offline', 'offline').text([
          `${e('server')} **${clean(state.hostname || config.brand)}** stopped responding.`,
          upFor ? `${e('clock')} **Was up for:** ${dur(upFor)}` : null,
          state.shuttingDown ? `${e('restart')} Shutdown requested by **${clean(state.shuttingDown.by)}**` : `${e('warning')} If this wasn't planned, check txAdmin.`,
        ]));
      }
    }
    if (!wasKnown) emit('checked', { online: state.online }); // e.g. the verify panel says whether the city is up
    if (client.user) updatePresence();
    await updatePanel();
  } finally {
    polling = false;
  }
}

function updatePresence() {
  const n = state.count;
  client.user.setPresence({
    status: state.online ? 'online' : 'dnd',
    activities: [{ type: ActivityType.Watching, name: state.online ? `${n}/${state.max} players` : 'the server (offline)' }],
  });
}

// ── Restarts ──────────────────────────────────────────────────
function nextScheduled() {
  const now = new Date();
  let best = null;
  for (const t of config.fivem.restartTimes) {
    const [h, m] = t.split(':').map(Number);
    const d = new Date(now);
    d.setHours(h, m, 0, 0);
    if (d <= now) d.setDate(d.getDate() + 1);
    if (!best || d < best) best = d;
  }
  return best;
}

function nextRestart() {
  const tx = state.txRestartAt && state.txRestartAt > Date.now() ? new Date(state.txRestartAt) : null;
  const sched = nextScheduled();
  if (tx && (!sched || tx < sched)) return tx;
  return sched;
}

/** A restart is coming (txAdmin's warnings, or /server restart). info: { source, reason, by } */
export function onTxRestart(secondsRemaining, info = {}) {
  state.txRestartAt = Date.now() + Number(secondsRemaining) * 1000;
  emit('restartScheduled', { at: state.txRestartAt, source: 'txadmin', ...info });
  updatePanel().catch(() => null);
}

export function onTxRestartSkipped(by = null) {
  state.txRestartAt = null;
  emit('restartSkipped', { by });
  updatePanel().catch(() => null);
}

/** The server is going down right now (txAdmin restart/stop, or the end of a /server restart countdown) */
export function onTxShutdown(author, delayMs, info = {}) {
  state.shuttingDown = { at: Date.now() + (Number(delayMs) || 0), by: author ?? 'txAdmin' };
  emit('shuttingDown', { by: author ?? null, at: state.shuttingDown.at, ...info });
  updatePanel().catch(() => null);
}

// ── Cards ─────────────────────────────────────────────────────
const isUrl = (u) => /^https?:\/\//.test(u ?? '');

function thumbnail() {
  if (isUrl(config.fivem.logoUrl)) return config.fivem.logoUrl;
  if (!client) return null;
  const guild = (config.guildId && client.guilds.cache.get(config.guildId)) || client.guilds.cache.first();
  return guild?.iconURL({ extension: 'png', size: 256 }) ?? client.user?.displayAvatarURL({ extension: 'png', size: 256 });
}

// txAdmin-style "field boxes": monospace code blocks with the label on top and the value below,
// two fields side by side (emoji take two columns in a monospace font).
const cellWidth = (s) => [...String(s)].reduce((w, ch) => w + (/\p{Extended_Pictographic}/u.test(ch) ? 2 : 1), 0);
const padTo = (s, n) => `${s}${' '.repeat(Math.max(2, n - cellWidth(s)))}`;
function box(left, right) {
  const col = Math.max(18, cellWidth(left[0]) + 3, cellWidth(left[1]) + 3);
  const rows = right ? [padTo(left[0], col) + right[0], padTo(left[1], col) + right[1]] : left;
  return `\`\`\`\n${rows.join('\n')}\n\`\`\``;
}

export function statusCard() {
  const s = state;
  const vars = s.info?.vars ?? {};
  const now = Date.now();
  const restart = nextRestart();
  const card = new Card(s.online ? Colors.primary : Colors.grape);

  // header: name, welcome line, store link, logo on the right
  card.section([
    `## ${config.brand}`,
    `Welcome to **${config.brand}**! Connect to the city!`,
    isUrl(config.fivem.storeUrl) ? `${e('cart')} [Visit our Store](${config.fivem.storeUrl})` : null,
  ], { thumbnail: thumbnail() });

  let status;
  const restarting = s.shuttingDown && now - s.shuttingDown.at < 15 * 60_000; // a restart, not a long stop
  if (!s.known) status = '⏳ Checking…';
  else if (restarting) status = '🔄 Restarting';
  else if (s.online) status = '🟣 Online';
  else status = '⚫ Offline';
  const players = `${s.online ? s.count : 0}/${s.max || '?'}`;
  const uptime = s.online && s.since ? dur(now - s.since) : !s.online && s.downSince ? `down ${dur(now - s.downSince)}` : '—';
  const restartIn = restart ? `in ${dur(restart.getTime() - now)}` : 'not scheduled';

  card.text(box(['STATUS', status], ['PLAYERS', players]));
  if (config.fivem.joinCode) card.text(box(['F8 CONNECT COMMAND', `F8 connect ${config.fivem.joinCode}`]));
  card.text(box(['NEXT RESTART', restartIn], ['UPTIME', uptime]));

  // the banner: SERVER_BANNER_URL, else the Da Trenches banner (assets/banner.webp), else the FiveM server's own
  if (isUrl(config.fivem.bannerUrl) || bannerHash()) card.banner();
  else if (isUrl(vars.banner_detail)) card.gallery([vars.banner_detail]);

  const build = /v1\.0\.0\.(\d+)/.exec(s.info?.server ?? '')?.[1];
  card.text(`-# ${e('tx')} txAdmin${build ? ` • Artifact ${build}` : ''} • Updated every ${config.fivem.interval}s • ${ts(s.checkedAt || now)}`);

  const links = [];
  if (config.fivem.joinCode) links.push(linkBtn(`https://cfx.re/join/${config.fivem.joinCode}`, 'Connect', 'gamepad'));
  if (isUrl(config.fivem.storeUrl)) links.push(linkBtn(config.fivem.storeUrl, 'Store', 'cart'));
  if (isUrl(config.fivem.txAdminUrl)) links.push(linkBtn(config.fivem.txAdminUrl, 'txAdmin', 'tx'));
  card.buttons(...links, btn('status:players', 'Players', { emoji: 'users' }), btn('status:refresh', null, { emoji: 'restart', style: ButtonStyle.Primary }));
  return card;
}

function playersCard() {
  const sorted = [...state.players].sort((a, b) => Number(a.id) - Number(b.id));
  const card = new Card(Colors.primary).title('Players Online', 'users', `${state.count}/${state.max} • ${clean(state.hostname || config.brand)}`);
  if (!state.online) return card.text(`${e('offline')} The server is offline.`);
  if (!sorted.length && state.count) return card.text(`${state.count} ${state.count === 1 ? 'person is' : 'people are'} in the city right now. Their names can't be seen at the moment.`);
  if (!sorted.length) return card.text('Nobody is online right now.');
  const lines = sorted.map((p) => `\`${String(p.id).padStart(3, ' ')}\` ${clean(trunc(stripColors(p.name), 30))} · ${p.ping ?? '?'}ms`);
  // two columns of text keep long lists readable
  const half = Math.ceil(lines.length / 2);
  card.sep().text(lines.slice(0, half).join('\n'));
  if (lines.length > 1) card.text(lines.slice(half).join('\n'));
  return card;
}

// ── Panel message ─────────────────────────────────────────────
// Updates run one at a time, so two overlapping updates can never post two panels.
let panelQueue = Promise.resolve();
function updatePanel() {
  panelQueue = panelQueue.then(writePanel).catch((err) => console.warn('[status] Panel update failed:', err.message));
  return panelQueue;
}

async function writePanel() {
  const st = db.status;
  if (!st.channelId || !client) return;
  const channel = await client.channels.fetch(st.channelId).catch((err) => (err.code === 10003 ? 'gone' : null));
  if (channel === 'gone') {
    db.status = { channelId: null, messageId: null };
    save();
    return;
  }
  if (!channel?.isTextBased()) return;
  // The panel is edited every few seconds: the banner image is only uploaded when the message doesn't have it yet
  const banner = bannerIsFile() ? bannerHash() : null;
  if (st.messageId) {
    const upload = !!banner && st.banner !== banner;
    try {
      await channel.messages.edit(st.messageId, v2(statusCard(), { upload }));
      if (upload) {
        st.banner = banner;
        save();
      }
      return;
    } catch (err) {
      if (err.code !== 10008) { // anything but "Unknown Message": keep the panel, try again next refresh
        console.warn('[status] Could not edit panel:', err.message);
        return;
      }
    }
  }
  const sent = await channel.send(v2(statusCard()));
  st.messageId = sent.id;
  st.banner = banner;
  save();
}

// ── Commands ──────────────────────────────────────────────────
export const commands = [
  new SlashCommandBuilder().setName('status').setDescription('Is the FiveM server up, and who is playing?').setContexts(InteractionContextType.Guild),
  // /setup status is part of the /setup command (see setup.js)
];

let lastManualRefresh = 0;

export const onCommand = {
  status: async (interaction) => {
    if (Date.now() - state.checkedAt > 10_000) {
      await interaction.deferReply();
      await poll();
      return interaction.editReply(v2(statusCard()));
    }
    return interaction.reply(v2(statusCard()));
  },
  'setup.status': async (interaction) => {
    client ??= interaction.client; // the command can arrive before startup has finished
    const channel = interaction.options.getChannel('channel', true);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const st = db.status;
    if (st.channelId && st.messageId) {
      const old = await client.channels.fetch(st.channelId).catch(() => null);
      await old?.messages.delete(st.messageId).catch(() => null);
    }
    db.status = { channelId: channel.id, messageId: null };
    save();
    await updatePanel();
    return interaction.editReply(v2(notice(db.status.messageId ? 'ok' : 'error',
      db.status.messageId ? 'Status panel posted' : 'Couldn\'t post the panel',
      db.status.messageId ? `${channel} — it refreshes every **${config.fivem.interval}s**.` : `Check that I can send messages in ${channel}.`)));
  },
};

export const onComponent = {
  status: async (interaction, _client, [what]) => {
    if (what === 'players') return interaction.reply(v2(playersCard(), { ephemeral: true }));
    if (Date.now() - lastManualRefresh > 10_000) {
      lastManualRefresh = Date.now();
      await interaction.deferUpdate();
      await poll(); // updates the panel message itself
      if (interaction.message.id !== db.status.messageId) await interaction.editReply(v2(statusCard()));
      return;
    }
    return interaction.update(v2(statusCard()));
  },
};

export function ready(c) {
  client = c;
  poll().catch((err) => console.warn('[status]', err.message));
  setInterval(() => poll().catch((err) => console.warn('[status]', err.message)), config.fivem.interval * 1000);
}
