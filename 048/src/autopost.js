// Auto-posts Pinterest pfps and banners to configured channels on a timer.
const store = require('./store');
const { searchPins } = require('./pinterest');

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

// { guildId: { pfp: Timeout, banner: Timeout } }
const timers = {};

function getMs(minutes) {
  const n = Number(minutes);
  return (Number.isFinite(n) && n >= 1) ? n * 60 * 1000 : DEFAULT_INTERVAL_MS;
}

async function post(client, guildId, type) {
  const cfg = store.get(guildId);
  const channelId = cfg.autopost?.[type]?.channelId;
  if (!channelId) return;

  const query = type === 'pfp' ? 'aesthetic pfp' : 'black and white banner aesthetic';
  try {
    const urls = await searchPins(query);
    if (!urls.length) return;
    const url = urls[Math.floor(Math.random() * urls.length)];
    const ch = client.channels.cache.get(channelId) ?? await client.channels.fetch(channelId).catch(() => null);
    if (ch) await ch.send(url).catch(() => {});
  } catch (err) {
    console.warn(`[autopost:${type}]`, err.message);
  }
}

function startTimer(client, guildId, type, intervalMs) {
  const existing = timers[guildId]?.[type];
  if (existing) clearInterval(existing);

  timers[guildId] ??= {};
  timers[guildId][type] = setInterval(() => post(client, guildId, type), intervalMs);
}

function stopTimer(guildId, type) {
  const t = timers[guildId]?.[type];
  if (t) { clearInterval(t); delete timers[guildId][type]; }
}

// Called from commands.js — saves config and (re)starts the timer.
function enable(client, guildId, type, channelId, intervalMinutes) {
  const intervalMs = getMs(intervalMinutes);
  const cfg = store.get(guildId);
  store.set(guildId, {
    autopost: { ...cfg.autopost, [type]: { channelId, intervalMs } },
  });
  startTimer(client, guildId, type, intervalMs);
  post(client, guildId, type); // post one immediately
}

function disable(guildId, type) {
  stopTimer(guildId, type);
  const cfg = store.get(guildId);
  const ap = { ...cfg.autopost };
  delete ap[type];
  store.set(guildId, { autopost: ap });
}

// Called once on bot startup — restores any saved autopost config.
function resume(client) {
  client.once('ready', () => {
    for (const [guildId, cfg] of Object.entries(
      Object.fromEntries(
        client.guilds.cache.map((g) => [g.id, store.get(g.id)])
      )
    )) {
      for (const type of ['pfp', 'banner']) {
        const ap = cfg.autopost?.[type];
        if (ap?.channelId) startTimer(client, guildId, type, ap.intervalMs ?? DEFAULT_INTERVAL_MS);
      }
    }
  });
}

module.exports = { enable, disable, resume };
