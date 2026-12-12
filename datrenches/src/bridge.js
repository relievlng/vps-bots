// Bridge from the datrenches_bridge FiveM resource: it POSTs everything that happens in-game
// (+ txAdmin events) to http://BOT:BRIDGE_PORT/fivem and this file turns each event into a log for the
// staff bot, laid out like JD_logs: one line saying what happened, then a short player block (name and server ID,
// postal, health, armour, ping, their Discord and history). Joins, flags, anticheat and bans list every identifier.
// Screenshots arrive separately on /fivem/screenshot, screen clips on /fivem/clip, and the resource fetches /fivem
// commands on /fivem/poll (pull.js). (The /fivem control commands live in fivem.js.)
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import {
  accountName, damageContext, fightLines, isGun, newBadge, noteAlts, noteCharacter, noteDrop, noteGun, noteHit, noteItem, noteJoin,
  noteKill, noteMoney, noteShots, onFlag, playtime, playtimeMs, sessionDetails, sessionLine, tierOf, timing, trackingNote,
} from './activity.js';
import { config, mainGuild } from './config.js';
import { e, eUrl } from './emojis.js';
import {
  addToBan, evidenceReady, evidenceSummary, keepEvidence, pinToBan,
} from './evidence.js';
import {
  digestLog, LOG_TYPES, logCard, playerButtons, sendLog,
} from './logs.js';
import { mapPicture } from './mapImage.js';
import { onPoll, pullVersion } from './pull.js';
import { relayForPoll } from './relay.js';
import {
  historySummary, markRevoked, recordByKey, recordFor, recordKeyOf, trackAction, trackDrop, trackFlag, trackJoin, trackReaper,
} from './staff.js';
import {
  onTxRestart, onTxRestartSkipped, onTxShutdown, poll,
} from './status.js';
import { db, save } from './store.js';
import {
  btn, Card, Colors, linkBtn,
} from './ui.js';
import { setWebListening, webRoute } from './web.js';
import {
  avatar, clean, dur, money, parseIds, quote, sleep, trunc, ts,
} from './util.js';
import { fixWebmDuration, isWebm } from './webm.js';

const EXPLOSIONS = [
  'Grenade', 'Grenade launcher', 'Sticky bomb', 'Molotov', 'Rocket', 'Tank shell', 'Hi-octane', 'Car', 'Plane', 'Petrol pump',
  'Bike', 'Steam', 'Flame', 'Water hydrant', 'Gas canister', 'Boat', 'Ship destroy', 'Truck', 'Bullet', 'Smoke launcher',
  'Smoke grenade', 'BZ gas', 'Flare', 'Gas canister', 'Extinguisher', 'Programmable AR', 'Train', 'Barrel', 'Propane', 'Blimp',
  'Flame explode', 'Tanker', 'Plane rocket', 'Vehicle bullet', 'Gas tank', 'Bird crap', 'Railgun', 'Blimp 2', 'Firework', 'Snowball',
  'Proximity mine',
];
const BIG_BOOMS = new Set([2, 4, 5, 32, 36, 40]); // sticky bomb, rocket, tank shell, plane rocket, railgun, prox mine

const WEAPON_NAMES = {
  COMBATPISTOL: 'Combat Pistol', APPISTOL: 'AP Pistol', PISTOL50: 'Pistol .50', SNSPISTOL: 'SNS Pistol', HEAVYPISTOL: 'Heavy Pistol',
  VINTAGEPISTOL: 'Vintage Pistol', MARKSMANPISTOL: 'Marksman Pistol', DOUBLEACTION: 'Double-Action Revolver', CERAMICPISTOL: 'Ceramic Pistol',
  NAVYREVOLVER: 'Navy Revolver', GADGETPISTOL: 'Perico Pistol', STUNGUN: 'Taser', FLAREGUN: 'Flare Gun', MICROSMG: 'Micro SMG',
  ASSAULTSMG: 'Assault SMG', COMBATPDW: 'Combat PDW', MACHINEPISTOL: 'Machine Pistol', MINISMG: 'Mini SMG', PUMPSHOTGUN: 'Pump Shotgun',
  SAWNOFFSHOTGUN: 'Sawed-Off Shotgun', ASSAULTSHOTGUN: 'Assault Shotgun', BULLPUPSHOTGUN: 'Bullpup Shotgun', HEAVYSHOTGUN: 'Heavy Shotgun',
  DBSHOTGUN: 'Double Barrel Shotgun', AUTOSHOTGUN: 'Sweeper Shotgun', COMBATSHOTGUN: 'Combat Shotgun', ASSAULTRIFLE: 'Assault Rifle',
  CARBINERIFLE: 'Carbine Rifle', ADVANCEDRIFLE: 'Advanced Rifle', SPECIALCARBINE: 'Special Carbine', BULLPUPRIFLE: 'Bullpup Rifle',
  COMPACTRIFLE: 'Compact Rifle', MILITARYRIFLE: 'Military Rifle', HEAVYRIFLE: 'Heavy Rifle', TACTICALRIFLE: 'Service Carbine',
  COMBATMG: 'Combat MG', SNIPERRIFLE: 'Sniper Rifle', HEAVYSNIPER: 'Heavy Sniper', MARKSMANRIFLE: 'Marksman Rifle',
  PRECISIONRIFLE: 'Precision Rifle', GRENADELAUNCHER: 'Grenade Launcher', HOMINGLAUNCHER: 'Homing Launcher', COMPACTLAUNCHER: 'Compact Launcher',
  RAYMINIGUN: 'Widowmaker', EMPLAUNCHER: 'EMP Launcher', STICKYBOMB: 'Sticky Bomb', PROXMINE: 'Proximity Mine', PIPEBOMB: 'Pipe Bomb',
  SMOKEGRENADE: 'Tear Gas', BZGAS: 'BZ Gas', PETROLCAN: 'Jerry Can', FIREEXTINGUISHER: 'Fire Extinguisher', GOLFCLUB: 'Golf Club',
  POOLCUE: 'Pool Cue', STONE_HATCHET: 'Stone Hatchet', BATTLEAXE: 'Battle Axe', RUN_OVER_BY_CAR: 'Run over by a car',
  RAMMED_BY_CAR: 'Rammed by a car', DROWNING_IN_VEHICLE: 'Drowned in a vehicle', HIT_BY_WATER_CANNON: 'Water cannon',
  ELECTRIC_FENCE: 'Electric fence', BARBED_WIRE: 'Barbed wire', VEHICLE_ROCKET: 'Vehicle rocket', UNARMED: 'Fists',
};
/**
 * What to call a weapon. label: the name your server gives it (datrenches_bridge v3.5 reads ox_inventory / QBCore /
 * ESX weapon lists, so add-on guns show as "Glock 17" instead of a number), used as it is.
 */
export function prettyWeapon(name, hash, label) {
  if (label) return trunc(String(label).replace(/[*_~`|<>\\]/g, '').trim(), 60) || 'unknown';
  if (!name) return hash ? `unknown weapon \`${hash}\`` : 'unknown';
  const key = String(name).replace(/^WEAPON_/i, '').toUpperCase();
  if (/^-?\d+$/.test(key)) return `unknown weapon \`${key}\``;
  if (WEAPON_NAMES[key]) return WEAPON_NAMES[key];
  return key.toLowerCase().split('_').map((w) => (w === 'mk2' ? 'Mk II' : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
}

// ── Incoming requests ─────────────────────────────────────────
const ROUTES = {
  '/fivem': { limit: 2_000_000, run: onEvents }, // batches of events
  '/fivem/screenshot': { limit: 12_000_000, run: onScreenshot }, // one screenshot (base64 image)
  '/fivem/clip': { limit: 14_000_000, run: onClip }, // one screen clip (base64 WebM video), or how far it got
  '/fivem/poll': { limit: 1_000_000, respond: pollAnswer }, // the resource fetching /fivem commands (answered with them)
};

// A poll's answer: the commands, and where the relay address is posted while the bridge doesn't know that (relay.js)
async function pollAnswer(body, res) {
  const out = await onPoll(body, res);
  const relay = relayForPoll(body);
  return relay ? { ...out, relay } : out;
}

// The datrenches_bridge version that comes with this bot, to spot an outdated copy on the FiveM server
const BUNDLED_VERSION = (() => {
  try {
    return fs.readFileSync(new URL('../fivem/datrenches_bridge/fxmanifest.lua', import.meta.url), 'utf8').match(/^version\s+'([^']+)'/m)?.[1] ?? null;
  } catch {
    return null;
  }
})();
const olderThan = (a, b) => {
  const x = String(a).split('.').map((n) => Number.parseInt(n, 10) || 0);
  const y = String(b).split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
};

export function ready(client) {
  mainBot = client;
  if (!config.bridge.secret) {
    console.log('[bridge] BRIDGE_SECRET is empty — in-game/txAdmin logs and /fivem commands are off.');
    return;
  }
  evidenceReady(); // screenshots and clips kept for bans: old ones go
  const server = http.createServer((req, res) => {
    if (webRoute(req, res)) return; // pages other files add (web.js), e.g. the faction bot's turf drawing page
    const route = req.method === 'POST' ? ROUTES[req.url] : null;
    if (!route) {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    let total = 0;
    req.on('error', () => null); // client hung up — nothing to do
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > route.limit) req.destroy();
      else chunks.push(chunk);
    });
    req.on('end', () => {
      let body = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        /* handled below */
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        note(req, 'bad', 'Got a request from {ip} that wasn\'t valid JSON', 600_000);
        res.writeHead(400).end();
        return;
      }
      if (!safeEqual(String(body.secret ?? ''), config.bridge.secret)) {
        note(req, 'secret', 'Rejected logs from {ip}: its datrenches_secret doesn\'t match BRIDGE_SECRET in .env', 60_000);
        res.writeHead(401).end();
        return;
      }
      note(req, 'ok', 'Receiving in-game logs from the FiveM server at {ip}', 3_600_000);
      if (route.respond) { // answered with data, maybe after a wait (a poll waits until a command comes in)
        Promise.resolve(route.respond(body, res)).then((out) => {
          if (!res.writableEnded && !res.destroyed) res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(out ?? { ok: true }));
        }).catch((err) => {
          console.warn(`[bridge] ${err.message}`);
          if (!res.writableEnded && !res.destroyed) res.writeHead(500).end();
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
      Promise.resolve(route.run(client, body)).catch((err) => console.warn(`[bridge] ${err.message}`));
    });
  });
  server.on('error', (err) => {
    setWebListening(false);
    console.error(`[bridge] Could not listen on port ${config.bridge.port}: ${err.message}`);
  });
  server.listen(config.bridge.port, config.bridge.host, () => {
    setWebListening(true);
    console.log(`[bridge] Listening for FiveM events on ${config.bridge.host}:${config.bridge.port}`);
  });
  // yesterday's Reaper report, once a day
  setInterval(() => reaperDailyReport(client).catch((err) => console.warn(`[bridge] Reaper report: ${err.message}`)), 10 * 60_000).unref?.();
}

// Console notes about who is sending (so "are my in-game logs arriving?" has an answer), at most once per window
const lastNote = new Map();
function note(req, kind, text, everyMs) {
  const ip = String(req.socket?.remoteAddress ?? '?').replace(/^::ffff:/, '');
  const key = `${kind}|${ip}`;
  if (Date.now() - (lastNote.get(key) ?? 0) < everyMs) return;
  lastNote.set(key, Date.now());
  console.log(`[bridge] ${text.replace('{ip}', ip)}`);
}

function safeEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function onEvents(client, body) {
  for (const ev of Array.isArray(body.events) ? body.events.slice(0, 100) : []) {
    handle(client, ev).catch((err) => console.warn(`[bridge:${ev?.type}] ${err.message}`));
  }
}

// ── Resources started / stopped ───────────────────────────────
// A slow server boot (or `ensure` on a whole folder) starts a hundred or more resources within seconds. A card for
// each would flood the server-events channel and, as Discord takes about one a second, hold up the cards behind it
// (Bridge Connected, Server Online) for minutes. So they're collected while more keep coming in: a few still get a
// card each, a burst becomes one card that lists them.
const RESOURCE_QUIET_MS = 3000; // a burst is over once nothing came in for this long (the resource sends 50 a second)…
const RESOURCE_MAX_MS = 20_000; // …or this long after it began
const RESOURCE_SINGLE = 3; // up to this many of one kind (started / stopped) still get a card each
const resourceQueue = { list: [], since: 0, timer: null, client: null };
const resourceState = (state) => (state === 'started' ? 'Started' : state === 'stopped' ? 'Stopped' : 'Refreshed');
const codeName = (name) => trunc(String(name ?? '?').replace(/[`\r\n]/g, "'"), 80); // goes inside `…`: no escaping there

function onResource(client, d) {
  const q = resourceQueue;
  if (!q.list.length) q.since = Date.now();
  q.client = client;
  q.list.push({ name: String(d.name ?? '?'), state: String(d.state ?? 'started') });
  clearTimeout(q.timer);
  q.timer = setTimeout(flushResources, Math.max(0, Math.min(RESOURCE_QUIET_MS, q.since + RESOURCE_MAX_MS - Date.now())));
}

/** Post what's collected right away (the tests use it) */
export function flushResources() {
  const q = resourceQueue;
  clearTimeout(q.timer);
  q.timer = null;
  const byState = new Map();
  for (const r of q.list.splice(0)) {
    if (!byState.has(r.state)) byState.set(r.state, []);
    byState.get(r.state).push(r.name);
  }
  for (const [state, names] of byState) {
    const icon = e(state === 'stopped' ? 'offline' : 'online');
    if (names.length <= RESOURCE_SINGLE) {
      for (const name of names) {
        sendLog(q.client, 'fivem_resources', logCard('fivem_resources', `Resource ${resourceState(state)}`, 'cube')
          .text(`${icon} \`${codeName(name)}\` was **${clean(state)}**.`)).catch(() => null);
      }
      continue;
    }
    const shown = [];
    let length = 0;
    for (const name of names) {
      if (length + name.length + 2 > 1700) break;
      shown.push(name);
      length += name.length + 2;
    }
    sendLog(q.client, 'fivem_resources', logCard('fivem_resources', `${names.length} Resources ${resourceState(state)}`, 'cube').text([
      `${icon} **${names.length} resources** were ${clean(state)} at once${state === 'started' ? ' (the server starting up, or `ensure` on a whole folder)' : ''}.`,
      quote(shown.join(', '), 1800),
      names.length > shown.length ? `-# …and ${names.length - shown.length} more` : null,
    ])).catch(() => null);
  }
}

const discordCache = new Map();
async function discordUser(client, id) {
  if (!id) return null;
  if (discordCache.has(id)) return discordCache.get(id);
  const user = await client.users.fetch(id).catch(() => null);
  discordCache.set(id, user);
  setTimeout(() => discordCache.delete(id), 600_000);
  return user;
}

// ── Formatting helpers ────────────────────────────────────────
const pName = (p) => `**${clean(trunc(p?.name ?? 'Unknown', 40))}**${p?.id ? ` \`[${p.id}]\`` : ''}`;
const discordOf = (p) => parseIds(p?.identifiers).discord;
const mention = (p) => (discordOf(p) ? ` <@${discordOf(p)}>` : '');
const xyz = (c) => (c ? `\`${Number(c.x ?? 0).toFixed(1)}, ${Number(c.y ?? 0).toFixed(1)}, ${Number(c.z ?? 0).toFixed(1)}\`` : null);
const postalTag = (p) => (p?.postal?.code ? ` • ${e('pin')} \`${clean(String(p.postal.code))}\`` : '');
const seatName = (s) => (Number(s) === -1 ? 'driver' : Number(s) === 0 ? 'front passenger' : `rear seat ${s}`);
const vehicleLine = (p) => (p?.vehicle ? `**Vehicle:** ${p.vehicle.driver ? 'driving' : 'passenger'}${p.vehicle.plate ? `, plate \`${clean(String(p.vehicle.plate).trim())}\`` : ''}` : null);
const joined = (parts) => parts.filter(Boolean).join(' • ') || null; // facts that belong together, on one line
const plural = (n, word) => `${n} ${word}${Number(n) === 1 ? '' : 's'}`;

/** Health on the 0-100 scale players see (player peds have 100 extra: 200 health = 100/100) */
function health(p) {
  if (p?.health == null) return null;
  const max = Number(p.maxHealth) || 200;
  const now = Number(p.health) || 0;
  return max > 100 ? { now: Math.max(0, now - 100), max: max - 100 } : { now: Math.max(0, now), max };
}

function steamProfile(hex) {
  try {
    return hex ? BigInt(`0x${hex}`).toString() : null;
  } catch {
    return null;
  }
}

// The main bot's client (the bridge runs on it): it has every member of your community server loaded
let mainBot = null;

/** " • account 2y old • in the Discord since 3 Mar" (or "not in the Discord") for a linked Discord account */
function discordContext(id, user) {
  if (!id) return '';
  const parts = [];
  if (user?.createdTimestamp) {
    const age = Date.now() - user.createdTimestamp;
    parts.push(`account ${dur(age, 1)} old${age < 30 * 864e5 ? ` ${e('warning')} **new**` : ''}`);
  }
  const guild = mainGuild(mainBot); // every member is loaded at startup (discordLogs.js), so "not in the Discord" is true
  if (guild?.members?.cache?.size) {
    const member = guild.members.cache.get(id);
    parts.push(member ? `in the Discord since ${ts(member.joinedTimestamp ?? Date.now(), 'D')}` : `**not in the Discord**`);
  }
  return parts.length ? ` • ${parts.join(' • ')}` : '';
}

/**
 * Every identifier, grouped: Discord, IP (only if you turned IP logging on), Steam, the licences, then FiveM, Xbox,
 * Microsoft and the hardware tokens on one line
 */
/** "**Discord:** @them `name` (`id`) • account 2y old • in the Discord since 3 Mar", or "not linked" */
const discordLine = (ids, user) => `**Discord:** ${ids.discord ? `<@${ids.discord}>${user ? ` \`${clean(user.username)}\`` : ''} (\`${ids.discord}\`)${discordContext(ids.discord, user)}` : '*not linked*'}`;

function idLines(ids, p = {}, user = null) {
  const profile = steamProfile(ids.steam);
  const sameLicense = ids.license && ids.license2 && ids.license === ids.license2;
  return [
    discordLine(ids, user),
    ids.ip || p.endpoint ? `**IP:** ||${ids.ip ?? p.endpoint}||` : null,
    ids.steam ? `**Steam:** ||\`steam:${ids.steam}\`||${profile ? ` • [profile](https://steamcommunity.com/profiles/${profile})` : ''}` : null,
    ids.license ? `**License:** \`license:${ids.license}\`${sameLicense ? ' *(License 2 is the same)*' : ''}` : null,
    ids.license2 && !sameLicense ? `**License 2:** \`license2:${ids.license2}\`` : null,
    joined([
      ids.fivem ? `**FiveM:** \`fivem:${ids.fivem}\`` : null,
      ids.xbl ? `**Xbox:** \`xbl:${ids.xbl}\`` : null,
      ids.live ? `**Microsoft:** \`live:${ids.live}\`` : null,
      p.tokens != null ? `**Hardware tokens:** \`${p.tokens}\`${p.tokenList?.length ? ` ${p.tokenList.map((t) => `||\`${trunc(t, 24)}\`||`).join(' ')}` : ''}` : null,
    ]),
  ].filter(Boolean);
}

/**
 * The player block, short and the same everywhere: their Discord avatar, their name and server ID, then one line each
 * for where they are (postal, health, armour), their connection (ping, time on) and what they're doing (vehicle,
 * holding), their Discord, and their history on the server in one line.
 * ids: 'short' = only their Discord (most logs; the rest is one press away on Player history), 'full' = every
 * identifier (joins, flags, anticheat, bans), false = none • session: what they did this session (kills, shots, guns,
 * money) • buttons: Player history + Screenshot + clip + Clip 1 min (online: false = they left, so no screen buttons)
 */
async function addPlayer(card, client, p, {
  label = null, icon = 'staff', ids = 'short', history = true, session = false, buttons = false, online = true,
} = {}) {
  if (!p) return card;
  const parsed = parseIds(p.identifiers);
  const user = await discordUser(client, parsed.discord);
  const hp = health(p);
  const holding = (p.weapon && p.weapon !== 'WEAPON_UNARMED') || p.weaponLabel || p.weaponHash;
  card.section([
    `### ${e(icon)} ${label ? `${label}: ` : ''}${clean(trunc(p.name ?? 'Unknown', 40))}${p.id != null ? ` \`[${p.id}]\`` : ''}`,
    joined([
      p.postal?.code
        ? `**Postal:** \`${clean(String(p.postal.code))}\`${p.postal.dist != null ? ` *(${Math.round(p.postal.dist)}m)*` : ''}`
        : p.coords ? `**Position:** ${xyz(p.coords)}` : null,
      hp ? `**Health:** \`${hp.now}/${hp.max}\`` : null,
      p.armor != null ? `**Armour:** \`${p.armor}/100\`` : null,
    ]),
    joined([
      p.ping != null ? `**Ping:** \`${p.ping}ms\`` : null,
      p.sessionMs ? `**On for:** ${dur(p.sessionMs)}` : null,
      p.bucket ? `**Routing bucket:** \`${p.bucket}\`` : null,
    ]),
    joined([
      vehicleLine(p),
      holding ? `**Holding:** ${prettyWeapon(p.weapon, p.weaponHash, p.weaponLabel)}` : null,
    ]),
  ], { thumbnail: user ? avatar(user) : eUrl(icon) });
  const record = p.identifiers ? recordFor(p.identifiers) : null;
  const past = history ? historySummary(record) : null;
  const lines = [
    session ? sessionLine(p) : null,
    ...(ids === 'full' || ids === true ? idLines(parsed, p, user) : ids ? [discordLine(parsed, user)] : []),
    past ? `-# ${tierOf(p)?.key === 'new' ? '**New player** • ' : ''}${past}` : null,
  ].filter(Boolean);
  if (lines.length) card.text(lines);
  if (buttons) card.buttons(...playerButtons({ key: record ? recordKeyOf(p.identifiers) : null, id: p.id, online }));
  return card;
}

const SEVERITY = { high: [Colors.magenta, 'HIGH'], medium: [Colors.orchid, 'MEDIUM'], low: [Colors.lavender, 'LOW'] };
/** Says what's on its way: a screenshot (📸》screenshots), a clip (🎥》screen-clips, datrenches_bridge 3.6+), or both */
function shotNote(d) {
  const shots = LOG_TYPES.fivem_screenshots.channel;
  const clips = LOG_TYPES.fivem_clips.channel;
  if (d?.screenshot && d?.clip) return `${e('camera')} A screenshot and a clip of their screen are on their way to ${shots} and ${clips}.`;
  if (d?.screenshot) return `${e('camera')} A screenshot of their screen is on its way to ${shots}.`;
  if (d?.clip) return `${e('camera')} A clip of their screen is on its way to ${clips}.`;
  return null;
}

/** A player's name for the line under a map */
const dotName = (p) => `**${clean(trunc(p?.name ?? 'the player', 30))}**`;

/** A map picture (mapImage.js): a red dot on spot, a yellow one on other. null: no map tiles, no position, off the map */
function picture(spot, other = null) {
  try {
    return mapPicture([spot, other]);
  } catch (err) {
    console.warn(`[bridge] Couldn't draw the map: ${err.message}`);
    return null;
  }
}

/** The map at the bottom of a card, with a line saying what the dots are. Returns the files for sendLog (or undefined) */
function addMap(card, pic, says) {
  if (!pic || card.usedComponents + 4 > 40) return undefined; // a divider, the line, the picture, and the footer
  card.sep().text(`-# **Map:** ${says(pic)} • ${pic.across} across`).gallery([`attachment://${pic.name}`]);
  return [{ name: pic.name, data: pic.data }];
}

/** The usual map: where this player was when it was logged */
const mapOf = (card, p) => addMap(card, picture(p?.coords), () => `the red dot is where ${dotName(p)} was`);

/** map(card) → files: a different map than where the player was (an explosion's) */
async function anticheat(client, level, title, icon, p, lines, d, map = null) {
  const [color, label] = SEVERITY[level];
  const card = logCard('fivem_anticheat', title, icon, color).text([`${e('warning')} **Severity: ${label}**`, ...lines, shotNote(d)]).sep();
  await addPlayer(card, client, p, { ids: 'full', session: true, buttons: true });
  const files = map ? map(card) : mapOf(card, p);
  return sendLog(client, 'fivem_anticheat', card, { files });
}

// ── Unusual activity (activity.js raises the flags) → 🚩》unusual-activity, 💸》money-flags, 🏃》combat-logging, 🕵️》ban-evasion ──
const FLAG_ICONS = {
  gun_new: 'gun', gun_burst: 'gun', money_new: 'money', money_huge: 'money', rich_new: 'coins', kill_streak: 'skull', combat_log: 'leave', ban_evasion: 'hammer',
};
const FLAG_LOGS = {
  money_new: 'fivem_money_flags', money_huge: 'fivem_money_flags', rich_new: 'fivem_money_flags', combat_log: 'fivem_combat_logging', ban_evasion: 'fivem_ban_evasion',
};
const ABOUT_NEW_PLAYERS = new Set(['gun_new', 'money_new', 'rich_new']);

async function postFlag(client, flag) {
  const [color, label] = SEVERITY[flag.severity] ?? SEVERITY.medium;
  const ping = flag.severity === 'high' ? db.flags?.alertRoleId ?? null : null;
  const p = flag.p;
  const before = flag.before;
  const type = FLAG_LOGS[flag.rule] ?? 'fivem_flags';
  const card = logCard(type, flag.title, FLAG_ICONS[flag.rule] ?? 'flag', color).text([
    ping ? `<@&${ping}>` : null,
    `${e('flag')} **Severity: ${label}**`,
    ...flag.lines,
  ]).text([
    `${e('info')} **Why this is flagged:** ${flag.why}`,
    before ? `-# Flagged for this ${ts(before.at)} too${before.quiet ? `, and ${plural(before.quiet, 'more time')} since without a new card` : ''}. It got worse, so here it is again.` : null,
    ABOUT_NEW_PLAYERS.has(flag.rule) && trackingNote(p) ? `-# ${trackingNote(p)}` : null,
  ]);
  const details = sessionDetails(p);
  if (details.length) card.sep().text(['**This session**', ...details]);
  card.sep();
  await addPlayer(card, client, p, { ids: 'full', buttons: true, online: flag.rule !== 'combat_log' });
  // the players the gun or money came from: their history is one click away
  const own = p?.identifiers ? recordKeyOf(p.identifiers) : null;
  const others = (flag.related ?? []).filter((r) => r?.key && r.key !== own && `lg:p:${r.key}`.length <= 100 && recordByKey(r.key));
  if (others.length) card.buttons(...others.slice(0, 3).map((r) => btn(`lg:p:${r.key}`, `${trunc(r.name ?? 'Player', 40)}'s history`, { emoji: 'id' })));
  const files = flag.rule === 'combat_log'
    ? addMap(card, picture(p?.coords), () => `the red dot is where ${dotName(p)} was when they left`)
    : mapOf(card, p);
  return sendLog(client, type, card, { ping, files });
}
onFlag((flag) => {
  if (!mainBot) return;
  postFlag(mainBot, flag).catch((err) => console.warn(`[bridge:flag] ${err.message}`));
});

// Categories your own scripts can log to (exports.datrenches_bridge:log(..., category))
const CUSTOM_TYPES = {
  reports: 'fivem_reports', joins: 'fivem_joins', connections: 'fivem_connecting', connecting: 'fivem_connecting', leaving: 'fivem_leaves', leaves: 'fivem_leaves',
  kills: 'fivem_kills', deaths: 'fivem_deaths', combat: 'fivem_kills', damage: 'fivem_damage', shooting: 'fivem_shooting', explosions: 'fivem_explosions',
  weapons: 'fivem_guns', guns: 'fivem_guns', anticheat: 'fivem_anticheat', flags: 'fivem_flags',
  kicks: 'fivem_staff', bans: 'fivem_staff', warnings: 'fivem_staff', staff: 'fivem_staff',
  txadmin: 'tx_system', restarts: 'txadmin', chat: 'fivem_chat', commands: 'fivem_commands', vehicles: 'fivem_vehicles',
  economy: 'fivem_economy', money: 'fivem_economy', items: 'fivem_items', jobs: 'fivem_jobs', characters: 'fivem_characters',
  screenshots: 'fivem_screenshots', clips: 'fivem_clips', server: 'fivem_server', resources: 'fivem_resources', custom: 'fivem_custom',
};

// ── Event → log ───────────────────────────────────────────────
const ordinal = (n) => {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`;
};
// What a player got, for the item lines (activity.js has the same words for the flags)
const GOT = {
  created: 'got', bought: 'bought', crafted: 'crafted', given: 'was given', taken: 'took', pickup: 'picked up', container: 'took', received: 'got',
};
function itemSource(d) {
  switch (d.how) {
    case 'created': return ' *(added by a script)*';
    case 'bought': return `${d.shop ? ` at **${clean(trunc(String(d.shop), 40))}**` : ''}${d.price != null ? ` for ${money(d.price)}` : ''}`;
    case 'given': return d.from ? ` by ${pName(d.from)}` : '';
    case 'taken': return ` from ${d.from ? pName(d.from) : 'another player'}'s pockets`;
    case 'container': return d.container ? ` out of a ${clean(trunc(String(d.container), 30))}` : ' out of storage';
    default: return '';
  }
}

async function handle(client, ev) {
  const d = ev?.data ?? {};
  mainBot = client;
  switch (ev?.type) {
    case 'bridgeOnline':
      console.log(`[bridge] datrenches_bridge started on the FiveM server${d.hostname ? ` "${String(d.hostname).replace(/\^\d/g, '').slice(0, 60)}"` : ''} (postals: ${d.postals ?? '?'}${d.postalFrom ? ` from ${String(d.postalFrom).slice(0, 80)}` : ''}, screenshots: ${d.screenshots ? 'on' : 'off'})`);
      setTimeout(() => poll().catch(() => null), 3000); // the status panel (and a restart announcement) can say "back up" right away
      return sendLog(client, 'fivem_server', logCard('fivem_server', 'Bridge Connected', 'link').text([
        `${e('check')} The **datrenches_bridge** resource started and is streaming logs.`,
        d.hostname ? `${e('server')} ${clean(String(d.hostname).replace(/\^\d/g, ''))}` : null,
        [d.resources ? `${e('cube')} ${d.resources} resources` : null, d.maxClients ? `${e('users')} ${d.maxClients} slots` : null,
          d.onesync ? `${e('bolt')} OneSync ${clean(d.onesync)}` : null, d.gameBuild ? `${e('gamepad')} build ${clean(d.gameBuild)}` : null].filter(Boolean).join(' • ') || null,
        d.postals != null ? `${e('pin')} ${d.postals
          ? `Postals: ${d.postals} loaded${d.postalFrom ? ` from \`${String(d.postalFrom).replace(/`/g, '\'').slice(0, 80)}\`` : ''}, so logs show the nearest postal`
          : 'Postals: no postal list found, so logs show coordinates. Install `nearest-postal`, or set `datrenches_postal_resource` to the resource that has one'}` : null,
        d.screenshots != null ? `${e('camera')} Screenshots: ${d.screenshots ? 'on (screenshot-basic found)' : 'off (start screenshot-basic to turn them on)'}` : null,
        d.clips != null ? `${e('camera')} Screen clips: ${d.clips ? `on${d.autoClips ? ', and recorded by themselves on anticheat flags, cheat checks and Reaper detections' : ''}` : 'off (datrenches_clips)'}` : null,
        d.cheatChecks != null ? `${e('shield')} Cheat checks: ${d.cheatChecks ? 'on (every 15 seconds: super jump, damage multipliers, health or armour above the max, staff skipped; every 10 minutes: injected or stopped resources)' : 'off (datrenches_cheat_checks)'}` : null,
        d.txadmin != null ? `${e('tx')} txAdmin: ${d.txadmin ? 'yes, so /server restart works' : 'not found (/server restart needs txAdmin to start the server again)'}` : null,
        d.reaper != null ? `${e('shield')} Reaper AntiCheat: ${d.reaper ? 'found, so its detections, bans and evidence are logged' : 'not running'}` : null,
        d.luxu ? `${e('crown')} Luxu Admin: found, so its bans, kicks, jail and reports are logged` : null,
        d.poll != null ? `${e('terminal')} /fivem commands: ${d.poll ? 'fetched through datrenches_url, so they work even if the bot can\'t reach this server' : 'sent straight to this server (datrenches_url isn\'t https, so it doesn\'t fetch them)'}` : null,
        d.followRelay != null ? `${e('link')} Relay address: ${d.followRelay ? 'if it changes, this server finds the new one by itself (the bot posts it in Discord, signed)' : 'following a new address is off (datrenches_follow_relay)'}` : null,
        d.inventory !== undefined ? `${e('cube')} Items: ${d.inventory ? `${clean(String(d.inventory))}${d.itemHooks ? ' (logs what players get and how: spawned in, bought, crafted, given, picked up)' : ''}` : 'no inventory resource found (only the framework\'s own item events)'}` : null,
        d.weaponLabels != null ? `${e('gun')} Weapon names: ${d.weaponLabels ? `${d.weaponLabels} read from your inventory / framework (add-on guns show by name)` : 'only GTA\'s own (no weapon list found)'}${d.weaponWatch === false ? ' • weapons drawn: off' : ''}` : null,
        BUNDLED_VERSION && (!d.bridgeVersion || olderThan(d.bridgeVersion, BUNDLED_VERSION))
          ? `${e('warning')} **Update datrenches_bridge:** this server runs ${d.bridgeVersion ? `v${clean(String(d.bridgeVersion))}` : 'an older version'}, the bot comes with v${BUNDLED_VERSION}. Replace the files in \`resources/datrenches_bridge\`, then run \`refresh\` and \`restart datrenches_bridge\`.`
          : null,
        d.version ? `-# ${d.bridgeVersion ? `datrenches_bridge v${clean(String(d.bridgeVersion))} • ` : ''}${clean(trunc(d.version, 120))}` : null,
      ]));

    // datrenches_bridge 3.6.1+ lost the bot, read the relay's new address in Discord and switched to it (relay.js)
    case 'relayFollowed':
      console.log(`[bridge] The FiveM server found the new relay address by itself${d.after ? ` (after ${dur(Number(d.after) * 1000)})` : ''}`);
      return sendLog(client, 'fivem_server', logCard('fivem_server', 'Relay Address Found', 'link').text([
        `${e('check')} The FiveM server lost the bot at the old relay address, read the new one in Discord and switched to it by itself${d.after ? ` after ${dur(Number(d.after) * 1000)}` : ''}.`,
        d.to ? `${e('link')} Now sending to **${clean(trunc(String(d.to), 120))}**` : null,
        d.from ? `-# Before: ${clean(trunc(String(d.from), 120))}` : null,
      ]));

    // datrenches_bridge 3.6.1+ read the relay address message once, as soon as it learned where it is: can it follow?
    case 'relayBoard': {
      if (d.found && d.signed) {
        console.log('[bridge] The FiveM server can read the relay address message in Discord, and the signature checks out: it will follow a new address by itself');
        return null;
      }
      let why = `It couldn't read it (${Number(d.status) ? `HTTP ${Number(d.status)}` : 'no answer'}), so it can't find a new address by itself. Its host may block discord.com.`;
      if (d.found && d.signer === false) why = 'It read it, but couldn\'t check the signature: `sign.js` isn\'t running. Upload the whole `datrenches_bridge` folder, including `sign.js` and `fxmanifest.lua`, then `refresh` and `restart datrenches_bridge`.';
      else if (d.found) why = 'It read it, but the signature doesn\'t match: `datrenches_secret` in server.cfg must be the same as `BRIDGE_SECRET` in the bot\'s `.env`.';
      console.warn(`[bridge] The FiveM server can't use the relay address message: ${why}`);
      return sendLog(client, 'fivem_server', logCard('fivem_server', 'Relay Address Not Readable', 'warning').text([
        `${e('warning')} The FiveM server tried the message where the bot posts its relay address. ${why}`,
        `${e('info')} Until that's fixed, when the relay's address changes, use the commands on the **Relay Address Changed** card.`,
      ]));
    }

    // the end of a /server restart countdown: the server is about to shut down (txAdmin starts it again)
    case 'restarting':
      onTxShutdown(d.by ?? null, 0, { reason: d.reason || null, source: 'discord' });
      return sendLog(client, 'txadmin', logCard('txadmin', 'Server Restarting', 'restart').text([
        `${e('crown')} Requested by **${clean(d.by ?? 'staff')}** from Discord`,
        d.reason ? `${e('file')} **Reason:** ${clean(d.reason)}` : null,
        `${e('users')} ${d.players ?? 0} player(s) were kicked with a restart message.`,
      ]));

    // ── joins & leaving ──
    case 'playerConnecting': {
      const p = { name: d.name, identifiers: d.identifiers, tokens: d.tokens, tokenList: d.tokenList, endpoint: d.endpoint };
      const r = recordFor(d.identifiers);
      const card = logCard('fivem_connecting', 'Player Connecting', 'globe').text([
        `${pName(p)} is connecting to the server…`,
        r ? `${e('clock')} **Last seen** ${ts(r.lastSeen ?? r.firstSeen)} • ${playtime(playtimeMs(p) ?? 0)} played` : `${e('sparkle')} **First visit:** never seen before (since these logs started)`,
        ...noteAlts(p, { flag: false }), // flagged once they're in (playerJoined)
      ]).sep();
      await addPlayer(card, client, p, { ids: 'full' });
      return sendLog(client, 'fivem_connecting', card);
    }

    case 'playerJoined': {
      const lastSeen = recordFor(d.p?.identifiers)?.lastSeen ?? null;
      const { firstTime } = trackJoin(d.p);
      noteJoin(d.p);
      const alts = noteAlts(d.p); // also flags an account linked to a banned player (ban evasion)
      const tier = firstTime ? null : tierOf(d.p);
      const type = firstTime ? 'fivem_first_joins' : 'fivem_joins';
      const card = logCard(type, firstTime ? 'New Player Joined' : 'Player Joined', firstTime ? 'sparkle' : 'join').text([
        `${pName(d.p)} joined the server${firstTime ? ` for the **first time** ${e('sparkle')}` : ''}`,
        !firstTime && lastSeen ? `${e('clock')} **Back after** ${dur(Date.now() - lastSeen)} away (last seen ${ts(lastSeen)})` : null,
        tier?.line,
        ...alts,
        `-# ${e('users')} ${d.playerCount != null ? plural(d.playerCount, 'player') : '? players'} online`,
      ]).sep();
      // the 📡》connecting card just before has every identifier; a first-timer's are here too, for the record
      await addPlayer(card, client, d.p, { ids: firstTime || alts.length ? 'full' : 'short', history: !firstTime, buttons: true });
      return sendLog(client, type, card);
    }

    case 'playerDropped': {
      const r = trackDrop(d.p, d.sessionMs);
      const at = Date.now();
      await sleep(timing.combatDelay); // the last hits of a fight they were in arrive a few seconds after they left
      const { combatLog, summary } = noteDrop(d.p, { reason: d.reason, at });
      const card = logCard('fivem_leaves', combatLog && !combatLog.crashed ? 'Player Left Mid-Fight' : 'Player Left', 'leave').text([
        `${pName(d.p)}${mention(d.p)} left the server`,
        `${e('file')} **Reason:** ${clean(trunc(d.reason ?? 'Unknown', 300))}`,
        combatLog ? `${e('warning')} **Left ${combatLog.seconds}s after a fight** — they ${combatLog.took ? 'were hurt by' : 'hurt'} **${clean(trunc(combatLog.otherName ?? 'another player', 30))}**${combatLog.otherId != null ? ` \`[${combatLog.otherId}]\`` : ''}${combatLog.crashed ? ' (their game crashed or lost connection)' : ` • possible combat logging, see ${LOG_TYPES.fivem_combat_logging.channel}`}` : null,
        `${e('clock')} **Session:** ${d.sessionMs ? dur(d.sessionMs) : 'unknown'}${r ? ` • **Total playtime:** ${dur(r.playtimeMs)} over ${plural(r.joins, 'join')}` : ''}`,
        summary,
        `-# ${e('users')} ${d.playerCount != null ? plural(d.playerCount, 'player') : '? players'} still online`,
      ]).sep();
      await addPlayer(card, client, { ...d.p, sessionMs: null }, { history: false, buttons: true, online: false });
      const files = combatLog && !combatLog.crashed // where they logged off mid-fight
        ? addMap(card, picture(d.p?.coords), () => `the red dot is where ${dotName(d.p)} was when they left`)
        : undefined;
      return sendLog(client, 'fivem_leaves', card, { files });
    }

    // ── reports ──
    case 'report': {
      const nearby = (d.nearby ?? []).slice(0, 10).map((n) => `\`[${n.id}]\` ${clean(trunc(n.name ?? '?', 24))} *(${Math.round(Number(n.dist) || 0)}m)*`);
      const card = logCard('fivem_reports', 'In-Game Report', 'megaphone').text([
        `${pName(d.p)}${mention(d.p)} sent a report:`,
        quote(d.message, 1200),
        `${e('users')} **Nearby:** ${nearby.length ? nearby.join(', ') : 'nobody within 50m'}`,
        `-# Answer in-game with /fivem dm id:${d.p?.id ?? '?'} • see their screen with /fivem screenshot id:${d.p?.id ?? '?'}`,
      ]).sep();
      await addPlayer(card, client, d.p, { session: true, buttons: true });
      const files = addMap(card, picture(d.p?.coords), () => `the red dot is where ${dotName(d.p)} was when they sent it`);
      return sendLog(client, 'fivem_reports', card, { files });
    }

    // ── chat & commands (bundled every few seconds) ──
    case 'chat':
      return digestLog('fivem_chat', 'Game Chat', 'chat', `${e('chat')} ${pName(d.p)}${newBadge(d.p)}${mention(d.p)}: ${clean(trunc(d.message ?? '', 300))}${postalTag(d.p)}`);

    case 'command':
      return digestLog('fivem_commands', 'Player Commands', 'terminal', `${e('terminal')} ${pName(d.p)}${newBadge(d.p)}${mention(d.p)} ran \`/${trunc(String(d.command ?? '').replace(/`/g, "'"), 150)}\`${postalTag(d.p)}`);

    // ── deaths, damage, shooting ──
    case 'kill': {
      const killer = d.killer && d.killer.id !== d.victim?.id ? d.killer : null;
      if (!killer) return handle(client, { type: 'death', data: { victim: d.victim, cause: d.weaponName, causeHash: d.weapon, causeLabel: d.weaponLabel } });
      const at = Date.now();
      const weapon = prettyWeapon(d.weaponName, d.weapon, d.weaponLabel);
      noteGun(killer, { name: d.weaponName ?? (d.weapon != null ? String(d.weapon) : null), label: d.weaponLabel, how: 'kill' });
      const stats = noteKill(killer, d.victim, { weapon }); // may flag a kill streak
      await sleep(timing.combatDelay); // the hits that led up to the kill arrive a few seconds after it
      const extra = [
        d.distance != null ? `${Number(d.distance).toFixed(1)}m away` : null,
        d.killerInVehicle ? `${e('car')} Killed from a vehicle (${clean(d.killerVehicle ?? 'unknown')}${d.killerSeat != null ? `, ${seatName(d.killerSeat)}` : ''})` : null,
      ].filter(Boolean);
      const killerName = clean(trunc(killer.name ?? 'Killer', 30));
      const card = logCard('fivem_kills', 'Player Killed', 'skull').text([
        `${pName(d.victim)} was killed by ${pName(killer)} with **${weapon}**`,
        extra.length ? `-# ${extra.join(' • ')}` : null,
      ]).text([
        ...fightLines(killer, d.victim, { at }),
        stats ? `${e('skull')} **${killerName}:** ${ordinal(stats.session)} kill this session${stats.recent > 1 ? ` (${stats.recent} in the last 10 min)` : ''}${stats.same > 1 ? ` • killed this player **${stats.same}×** in 30 min` : ''} • **${clean(trunc(d.victim?.name ?? 'Victim', 30))}:** ${plural(stats.victimDeaths, 'death')} this session` : null,
      ]).sep();
      await addPlayer(card, client, killer, { label: 'Killer', icon: 'gun', buttons: true });
      card.sep();
      await addPlayer(card, client, d.victim, { label: 'Victim', icon: 'skull', history: false });
      const files = addMap(card, picture(d.victim?.coords, killer.coords), (pic) => {
        const died = `the red dot is where ${dotName(d.victim)} died`;
        if (!killer.coords) return died;
        return pic.shown[1] ? `${died}, the yellow dot is ${dotName(killer)}` : `${died} (${dotName(killer)} was too far away to show)`;
      });
      return sendLog(client, 'fivem_kills', card, { files });
    }

    case 'death': {
      noteKill(null, d.victim); // counts the death
      const card = logCard('fivem_deaths', 'Player Died', 'skull').text([
        `${pName(d.victim)} died`,
        `${e('skull')} **Cause:** ${d.cause || d.causeHash || d.causeLabel ? prettyWeapon(d.cause, d.causeHash, d.causeLabel) : 'unknown (no other player involved)'}`,
      ]).sep();
      await addPlayer(card, client, d.victim, { history: false });
      const files = addMap(card, picture(d.victim?.coords), () => `the red dot is where ${dotName(d.victim)} died`);
      return sendLog(client, 'fivem_deaths', card, { files });
    }

    case 'damage': {
      const v = d.victim ?? {};
      // health/armour before the first hit vs. after the last one (older resource versions only send the damage total)
      const lostHp = d.healthBefore != null && v.health != null ? Math.max(0, d.healthBefore - v.health) : Math.round(Number(d.damage) || 0);
      const lostArmor = d.armorBefore != null && v.armor != null ? Math.max(0, d.armorBefore - v.armor) : 0;
      const names = (d.weapons ?? []).map((w, i) => prettyWeapon(w, null, d.weaponLabels?.[i]));
      (d.weapons ?? []).forEach((w, i) => noteGun(d.attacker, { name: w, label: d.weaponLabels?.[i], how: 'damage' }));
      const before = noteHit(d.attacker, v, { hits: d.hits, hp: lostHp, armor: lostArmor, weapons: names, killed: d.killed, seconds: d.seconds });
      const details = [
        names.join(', ') || 'unknown weapon',
        `${plural(d.hits ?? 1, 'hit')}${d.seconds > 1 ? ` in ${d.seconds}s` : ''}`,
        d.distance != null ? `${Number(d.distance).toFixed(1)}m away` : null,
        d.killed ? `${e('skull')} fatal` : null,
      ].filter(Boolean);
      const card = logCard('fivem_damage', d.killed ? 'Fatal Damage' : 'Damage', 'blood').text([
        `${pName(v)} has been damaged by ${pName(d.attacker)} and lost \`${lostHp}\` health${lostArmor ? ` and \`${lostArmor}\` armour` : ''}`,
        `-# ${details.join(' • ')}`,
        damageContext(d.attacker, v, before),
      ]).sep();
      await addPlayer(card, client, v, { label: 'Player', icon: 'blood' });
      card.sep();
      await addPlayer(card, client, d.attacker, { label: 'Attacker', icon: 'gun', history: false, buttons: true });
      return sendLog(client, 'fivem_damage', card);
    }

    case 'shooting':
      noteShots(d.p, { shots: d.shots, name: d.weapon ?? (d.weaponHash ? String(d.weaponHash) : null), label: d.weaponLabel }); // may flag a new player with a gun
      return digestLog('fivem_shooting', 'Shots Fired', 'gun',
        `${e('gun')} ${pName(d.p)}${newBadge(d.p)}${mention(d.p)} fired **${plural(d.shots ?? 1, 'shot')}** with **${prettyWeapon(d.weapon, d.weaponHash, d.weaponLabel)}**${d.seconds > 1 ? ` in ${d.seconds}s` : ''}${d.silenced ? ' • silenced' : ''}${d.driveBy ? ` • ${e('car')} from a vehicle` : ''}${postalTag(d.p)}`);

    // a player pulled out a gun (datrenches_bridge v3.5 checks what everyone holds every few seconds)
    case 'weaponOut': {
      const name = d.weapon ?? (d.hash != null ? String(d.hash) : null);
      if (!isGun(name ?? d.weaponLabel)) return null;
      noteGun(d.p, { name, label: d.weaponLabel, how: 'holding' });
      return digestLog('fivem_weapons_drawn', 'Weapons Drawn', 'gun',
        `${e('gun')} ${pName(d.p)}${newBadge(d.p)}${mention(d.p)} pulled out **${prettyWeapon(d.weapon, d.hash, d.weaponLabel)}**${postalTag(d.p)}`);
    }

    // ── explosions & anticheat ──
    case 'explosion': {
      const name = EXPLOSIONS[d.type] ?? `Type ${d.type}`;
      const level = d.invisible || (d.damageScale ?? 1) > 1 ? 'high' : BIG_BOOMS.has(d.type) ? 'medium' : 'low';
      const lines = [
        `${pName(d.p)} caused a **${name}** explosion${d.postal?.code ? ` near postal \`${clean(String(d.postal.code))}\`` : ''}`,
        `-# type ${d.type} • at ${xyz({ x: d.x, y: d.y, z: d.z })} • invisible: ${d.invisible ? 'yes' : 'no'} • audible: ${d.audible === false ? 'no' : 'yes'} • damage ×${d.damageScale ?? 1}${d.suppressed ? ` • +${d.suppressed} more in the last few seconds` : ''}`,
      ];
      const card = logCard('fivem_explosions', level === 'high' ? 'Suspicious Explosion' : 'Explosion', 'boom', level === 'high' ? SEVERITY.high[0] : undefined)
        .text([...lines, shotNote(d)]).sep();
      await addPlayer(card, client, d.p, { buttons: level !== 'low', history: level !== 'low' });
      // the map: the explosion, and where the player who caused it was (far away from it is how a mod menu looks)
      // (0, 0: an explosion stuck to a car or a ped can come without a real position)
      const spot = d.x != null && d.y != null && (Math.abs(d.x) > 1 || Math.abs(d.y) > 1) ? { x: Number(d.x), y: Number(d.y) } : null;
      const pc = d.p?.coords?.x != null && d.p.coords.y != null ? d.p.coords : null;
      const away = spot && pc ? Math.round(Math.hypot(spot.x - pc.x, spot.y - pc.y, (Number(d.z) || 0) - (Number(pc.z) || 0))) : null;
      const pic = spot ? picture(spot, pc) : picture(pc);
      const boomMap = (c) => addMap(c, pic, (m) => {
        if (!spot) return `the red dot is where ${dotName(d.p)} was`;
        if (away == null) return 'the red dot is the explosion';
        return m.shown[1] ? `the red dot is the explosion, the yellow dot is ${dotName(d.p)} (${away}m from it)` : `the red dot is the explosion (${dotName(d.p)} was ${away}m away, too far to show)`;
      });
      await sendLog(client, 'fivem_explosions', card, { files: boomMap(card) });
      if (level === 'high') await anticheat(client, 'high', 'Suspicious Explosion', 'boom', d.p, [...lines, `-# Invisible or extra-strong explosions usually come from a mod menu.`], d, boomMap);
      return null;
    }

    case 'giveWeapon':
      return anticheat(client, 'high', 'Gave a Weapon to Another Player', 'warning', d.p, [
        `${e('gun')} Gave **${prettyWeapon(d.weaponName, d.weapon, d.weaponLabel)}**${d.ammo ? ` with ${d.ammo} ammo` : ''} to ${pName(d.target)}${mention(d.target)}${d.pickup ? ' (as a pickup)' : ''}`,
        `-# Normal players can't do this — it usually means a mod menu.`,
      ], d);

    case 'removeWeapon':
      return anticheat(client, 'medium', 'Removed Another Player\'s Weapon', 'warning', d.p, [
        `${e('minus')} Took **${prettyWeapon(d.weaponName, d.weapon, d.weaponLabel)}** from ${pName(d.target)}${mention(d.target)}`,
      ], d);

    case 'removeAllWeapons':
      return anticheat(client, 'high', 'Stripped Another Player\'s Weapons', 'warning', d.p, [
        `${e('minus')} Removed **all weapons** from ${pName(d.target)}${mention(d.target)}`,
      ], d);

    case 'clearTasks':
      return anticheat(client, 'medium', 'Froze / Pulled Another Player', 'warning', d.p, [
        `${e('noentry')} Cleared ${pName(d.target)}${mention(d.target)}'s tasks${d.immediately ? ' **instantly**' : ''} — mod menus use this to yank people out of cars or freeze them.`,
      ], d);

    case 'spam': {
      const kinds = {
        entities: ['Entity Spam', 'cube', 'medium', 'spawned'],
        particles: ['Particle Spam', 'sparkle', 'medium', 'created particle effects'],
        projectiles: ['Projectile Spam', 'gun', 'high', 'fired projectiles'],
        fires: ['Fire Spam', 'warning', 'high', 'started fires'],
      };
      const [title, icon, level, verb] = kinds[d.kind] ?? ['Spam', 'warning', 'medium', 'triggered'];
      return anticheat(client, level, title, icon, d.p, [
        `${e(icon)} ${verb} **${d.count}** ${d.kind === 'entities' ? 'script entities ' : ''}in **${d.seconds}s**${d.detail ? ` • \`${clean(trunc(String(d.detail), 60))}\`` : ''}`,
      ], d);
    }

    // ── vehicles, server, economy ──
    case 'vehicleEnter':
    case 'vehicleExit':
      return digestLog('fivem_vehicles', 'Vehicles', 'car',
        `${e('car')} ${pName(d.p)}${mention(d.p)} ${ev.type === 'vehicleEnter' ? 'got in' : 'got out of'} **${clean(d.vehicle ?? 'a vehicle')}**${d.plate ? ` \`${clean(String(d.plate).trim())}\`` : ''} • ${seatName(d.seat)}${postalTag(d.p)}`);

    case 'resource':
      return onResource(client, d); // collected first, so a burst becomes one card

    case 'charLoaded': {
      const total = noteCharacter(d.p, { cash: d.cash, bank: d.bank, dirty: d.dirty, char: d.char }); // may flag a new player who is rich
      const tier = tierOf(d.p);
      const card = logCard('fivem_characters', d.isNew ? 'New Character Created' : 'Character Loaded', d.isNew ? 'sparkle' : 'id').text([
        `${e('id')} **Character:** ${clean(d.char ?? 'unknown')}${d.citizenid ? ` \`${clean(d.citizenid)}\`` : ''} • ${clean(d.framework ?? '')}`,
        d.job ? `${e('briefcase')} **Job:** ${clean(d.job)}${d.grade ? ` — ${clean(d.grade)}` : ''}${d.gang ? ` • **Gang:** ${clean(d.gang)}` : ''}` : null,
        d.cash != null || d.bank != null
          ? `${e('money')} **Cash:** ${money(d.cash)} • **Bank:** ${money(d.bank)}${d.dirty ? ` • **Dirty:** ${money(d.dirty)}` : ''}${total != null && (d.dirty || d.cash) ? ` • **Total:** ${money(total)}` : ''}`
          : null,
        tier?.line,
      ]).sep();
      await addPlayer(card, client, d.p, { history: false });
      return sendLog(client, 'fivem_characters', card);
    }

    case 'jobChange':
    case 'gangChange': {
      const isJob = ev.type === 'jobChange';
      const card = logCard('fivem_jobs', isJob ? 'Job Changed' : 'Gang Changed', isJob ? 'briefcase' : 'flag').text(
        `${e('briefcase')} **${isJob ? 'Job' : 'Gang'}:** ${d.last ? `${clean(d.last)} ${e('arrow')} ` : ''}**${clean(d.name ?? 'none')}**${d.grade ? ` — ${clean(d.grade)}` : ''}${d.onduty != null ? ` • ${d.onduty ? 'on duty' : 'off duty'}` : ''}`,
      ).sep();
      await addPlayer(card, client, d.p, { ids: false, history: false });
      return sendLog(client, 'fivem_jobs', card);
    }

    case 'money': {
      // the same change can come twice (the framework's event and the money item in ox_inventory): logged once
      const res = noteMoney(d.p, { account: d.account, amount: d.amount, action: d.action, balance: d.balance, reason: d.reason });
      if (res?.duplicate) return null;
      let sign = d.action === 'remove' ? '−' : '+';
      let amount = d.amount;
      if (d.action === 'set') { // ESX's "set" (mostly ox_inventory syncing the money item): shown as the change when it's known
        if (res?.change === 0) return null; // nothing changed
        if (res?.change != null) [sign, amount] = [res.change < 0 ? '−' : '+', Math.abs(res.change)];
        else sign = '=';
      }
      const big = sign === '+' && Number(amount) >= 10_000;
      const reason = /^sync account with item$/i.test(String(d.reason ?? '')) ? 'through the inventory' : d.reason;
      return digestLog('fivem_economy', 'Money', 'money',
        `${e(big ? 'coins' : 'money')} ${pName(d.p)}${newBadge(d.p)}${mention(d.p)} **${sign}${money(amount)}** ${d.account != null ? clean(accountName(d.account)) : ''}${reason ? ` — ${clean(trunc(reason, 60))}` : ''}${d.balance != null ? ` • now ${money(d.balance)}` : ''}`);
    }

    // ESX's own item events (no idea how they got it)
    case 'item': {
      const kind = d.action === 'remove' ? 'item' : noteItem(d.p, { item: d.item, count: d.count, how: 'received' });
      if (kind === 'duplicate') return null;
      const [type, title] = kind === 'gun' ? ['fivem_guns', 'Guns Received'] : ['fivem_items', 'Items'];
      return digestLog(type, title, kind === 'gun' ? 'gun' : 'cube',
        `${e(kind === 'gun' ? 'gun' : 'cube')} ${pName(d.p)}${newBadge(d.p)}${mention(d.p)} ${d.action === 'remove' ? '−' : '+'}${d.count ?? 1}× **${clean(d.label ?? d.item ?? 'item')}**`);
    }

    // ox_inventory (datrenches_bridge v3.5): an item entered a player's inventory, and how
    case 'itemGot': {
      const kind = noteItem(d.p, {
        item: d.item, label: d.label, count: d.count, how: d.how, from: d.from, shop: d.shop, price: d.price, container: d.container,
      }); // guns and money can be flagged
      if (kind === 'duplicate') return null;
      const icon = kind === 'gun' ? 'gun' : kind === 'money' ? 'money' : 'cube';
      const what = kind === 'money' ? `**${money(d.count)}** ${clean(d.label ?? d.item)}` : `**${Number(d.count) || 1}× ${clean(trunc(d.label ?? d.item ?? 'item', 40))}**`;
      // guns → 🎒》guns-received, the money item → 💵》money, everything else → 📦》items
      const [type, title] = kind === 'gun' ? ['fivem_guns', 'Guns Received'] : kind === 'money' ? ['fivem_economy', 'Money Items'] : ['fivem_items', 'Items'];
      return digestLog(type, title, icon === 'money' ? 'money' : icon === 'gun' ? 'gun' : 'cube',
        `${e(icon)} ${pName(d.p)}${newBadge(d.p)}${mention(d.p)} ${GOT[d.how] ?? 'got'} ${what}${itemSource(d)}${postalTag(d.p)}`);
    }

    case 'custom': {
      const type = CUSTOM_TYPES[d.category] ?? 'fivem_custom';
      const fields = d.fields && typeof d.fields === 'object' ? Object.entries(d.fields).slice(0, 15).map(([k, v]) => `**${clean(trunc(k, 40))}:** ${clean(trunc(String(v), 200))}`) : [];
      const card = logCard(type, clean(trunc(d.title ?? 'Log', 80)), 'cube').text([d.description ? clean(trunc(d.description, 1500)) : null, ...fields]);
      if (d.p) await addPlayer(card.sep(), client, d.p, { ids: false, history: false });
      if (d.resource) card.text(`-# from resource \`${clean(d.resource)}\``);
      return sendLog(client, type, card);
    }

    case 'tx':
      return txEvent(client, d.event, d.data ?? {});
    case 'txMenu':
      return txMenu(client, d);
    case 'luxu':
      return luxuEvent(client, d);
    case 'reaper':
      return reaperEvent(client, d);

    case 'cheatSign':
      return cheatSignLog(client, d);

    default:
      return null;
  }
}

// ── txAdmin events → kicks / bans / warnings / staff actions / txadmin ──
const by = (name) => `${e('crown')} **By:** ${clean(name ?? 'txAdmin')}`;

/** On a ban card: the screenshots and clips the ban keeps for the appeal (evidence.js) */
function keptLine(kept) {
  if (kept.length) return `${e('camera')} **Kept with the ban for their appeal:** ${evidenceSummary(kept)} (the newest ${ts(kept[0].at)})`;
  return `-# ${e('camera')} No screenshot or clip of them from the 24 hours before the ban. Press **Screenshot + clip** under one of their logs before banning: it's kept with the ban and shown in their appeal ticket.`;
}
const ACTION_WORDS = { ban: 'ban', warn: 'warning', kick: 'kick' };

/** "3rd warning on record • also 1 ban, 2 kicks" (counted after the new one was saved) */
function priorLine(ids, type) {
  const acts = recordFor(ids)?.actions ?? [];
  const n = acts.filter((a) => a.type === type).length;
  if (!n) return null;
  const others = ['ban', 'warn', 'kick'].filter((t) => t !== type)
    .map((t) => [t, acts.filter((a) => a.type === t).length]).filter(([, c]) => c).map(([t, c]) => plural(c, ACTION_WORDS[t])).join(', ');
  return `${e('list')} **${n > 1 ? ordinal(n) : 'First'} ${ACTION_WORDS[type]}** on record${others ? ` • also ${others}` : ''}`;
}

// Who txAdmin logged in as an admin in-game (record key), so losing it can be told from never having had it
const txAdmins = new Set();
const ADMINS_UPDATED_FROM = '3.6.3'; // the bridge version that forwards txAdmin's adminsUpdated
// The scheduled restart already logged: txAdmin warns 30, 15, 10, 5, 4, 3, 2 and 1 minutes before it, one card is enough
let txRestartLogged = 0;

// How many txAdmin menu actions / heals each admin did today (a busy admin stands out)
const adminDay = { day: null, counts: new Map() };
function adminTally(name) {
  const today = new Date().toDateString();
  if (adminDay.day !== today) {
    adminDay.day = today;
    adminDay.counts.clear();
  }
  const key = String(name ?? '?').toLowerCase();
  const n = (adminDay.counts.get(key) ?? 0) + 1;
  adminDay.counts.set(key, n);
  return n;
}

async function txEvent(client, name, d) {
  const target = d._player; // the player's live info, when they were online
  const post = async (type, title, icon, lines, { color, player = target } = {}) => {
    const card = logCard(type, title, icon, color).text(lines);
    if (player) await addPlayer(card.sep(), client, player, { buttons: true });
    return sendLog(client, type, card);
  };
  // For players who may be offline: identifiers + history from what txAdmin sent
  const offline = (card, ids, extra = {}) => {
    card.sep().text(idLines(parseIds(ids), extra));
    const record = recordFor(ids);
    const past = historySummary(record);
    if (past) card.text(`-# ${past}`);
    if (record) card.buttons(...playerButtons({ key: recordKeyOf(ids) }));
    return card;
  };

  switch (name) {
    // txAdmin system events
    case 'serverShuttingDown':
      onTxShutdown(d.author, d.delay, { reason: d.message ? String(d.message).slice(0, 200) : null, source: 'txadmin-manual' });
      return post('txadmin', 'Server Shutting Down', 'offline', [by(d.author), `${e('clock')} **In:** ${dur(d.delay)}`, d.message ? quote(d.message, 600) : null]);
    case 'scheduledRestart': {
      onTxRestart(d.secondsRemaining, { source: 'txadmin' });
      const at = Date.now() + Number(d.secondsRemaining) * 1000;
      if (Math.abs(at - txRestartLogged) < 90_000) return null; // the same restart, a later warning
      txRestartLogged = at;
      return post('txadmin', 'Scheduled Restart', 'restart', [
        `${e('clock')} Restarting ${ts(at)} (${ts(at, 't')}, in ${dur(Number(d.secondsRemaining) * 1000)})`,
        d.translatedMessage ? quote(d.translatedMessage, 400) : null,
        '-# txAdmin warns the players again before it happens; only this first warning is logged.',
      ]);
    }
    case 'scheduledRestartSkipped':
    case 'skippedNextScheduledRestart':
      onTxRestartSkipped(d.author ?? null);
      return post('txadmin', 'Scheduled Restart Skipped', 'restart', [
        by(d.author), d.secondsRemaining ? `${e('clock')} Was due in ${dur(Number(d.secondsRemaining) * 1000)}` : null,
        d.temporary ? `${e('info')} Temporary (only the next restart)` : null,
      ]);
    case 'whitelistPlayer':
      return post('tx_whitelist', `Whitelist ${d.action === 'added' ? 'Added' : 'Removed'}`, 'list', [
        `${e('gamepad')} **Player:** ${clean(d.playerName ?? 'Unknown')}`, by(d.adminName), d.license ? `${e('key')} \`license:${d.license}\`` : null,
      ]);
    case 'whitelistPreApproval':
      return post('tx_whitelist', `Whitelist Pre-Approval ${d.action === 'added' ? 'Added' : 'Removed'}`, 'list', [
        d.playerName ? `${e('gamepad')} **Player:** ${clean(d.playerName)}` : null, `${e('id')} \`${clean(d.identifier ?? '?')}\``, by(d.adminName),
      ]);
    case 'whitelistRequest':
      return post('tx_whitelist', `Whitelist Request ${clean(d.action ?? '')}`, 'list', [
        d.playerName ? `${e('gamepad')} **Player:** ${clean(d.playerName)}` : `${e('list')} All pending requests`,
        d.adminName ? by(d.adminName) : null,
        d.requestId ? `${e('id')} Request \`${d.requestId}\`` : null,
        d.license ? `${e('key')} \`license:${d.license}\`` : null,
      ]);
    case 'configChanged':
      return post('tx_system', 'txAdmin Settings Changed', 'sliders', [
        `${e('sliders')} Someone changed txAdmin's settings.`,
        '-# txAdmin only says so for settings the game server uses (like the menu language), and not who or what changed.',
      ]);
    case 'adminsUpdated': { // datrenches_bridge 3.6.3: the admins online, with their names
      const online = Array.isArray(d.admins) ? d.admins : [];
      return post('tx_admins', 'Admin List Changed', 'key', [
        `${e('key')} Someone changed txAdmin's admins: who is one, their permissions or their identifiers.`,
        online.length
          ? `**Admins in the server now:** ${online.slice(0, 15).map((a) => pName(a)).join(', ')}${online.length > 15 ? ` and ${online.length - 15} more` : ''}`
          : '**Admins in the server now:** none',
        '-# txAdmin makes the admins in the server log in again, so their new permissions count straight away.',
      ], { player: null });
    }

    // bans, warnings, kicks
    case 'playerBanned': {
      trackAction(d.targetIds, { type: 'ban', reason: d.reason, by: d.author, ref: d.actionId, duration: d.durationTranslated ?? d.durationInput });
      const kept = d.actionId ? pinToBan(d.actionId, d.targetIds) : [];
      const expires = d.expiration ? ts(Number(d.expiration) * 1000) : 'never (permanent)';
      const card = logCard('tx_bans', 'Player Banned', 'hammer', Colors.fuchsia).text([
        `${e('gamepad')} **${clean(d.targetName ?? 'Unknown')}**${d.targetNetId ? ` \`[${d.targetNetId}]\`` : ''}${mention({ identifiers: d.targetIds })} was banned`,
        by(d.author),
        `${e('file')} **Reason:** ${clean(d.reason ?? 'none')}`,
        `${e('clock')} **Duration:** ${clean(d.durationTranslated ?? d.durationInput ?? '?')} • expires ${expires}`,
        d.actionId ? `${e('id')} **Action ID:** \`${d.actionId}\`` : null,
        priorLine(d.targetIds, 'ban'),
        d.actionId ? keptLine(kept) : null,
      ]);
      if (target) await addPlayer(card.sep(), client, target, { ids: 'full', session: true, buttons: true });
      else offline(card, d.targetIds, { tokens: d.targetHwids?.length });
      return sendLog(client, 'tx_bans', card);
    }
    case 'playerWarned': {
      const ids = d.targetIds ?? target?.identifiers;
      trackAction(ids, { type: 'warn', reason: d.reason, by: d.author, ref: d.actionId });
      const card = logCard('tx_warns', 'Player Warned', 'warning').text([
        `${e('gamepad')} **${clean(d.targetName ?? target?.name ?? 'Unknown')}**${d.targetNetId ? ` \`[${d.targetNetId}]\`` : ''}${mention({ identifiers: ids })} was warned`,
        by(d.author),
        `${e('file')} **Reason:** ${clean(d.reason ?? 'none')}`,
        d.actionId ? `${e('id')} **Action ID:** \`${d.actionId}\`` : null,
        priorLine(ids, 'warn'),
      ]);
      if (target) await addPlayer(card.sep(), client, target, { buttons: true });
      else offline(card, ids);
      return sendLog(client, 'tx_warns', card);
    }
    case 'playerKicked':
      if (Number(d.target) === -1) return post('tx_kicks', 'Everyone Kicked', 'kick', [by(d.author), `${e('file')} **Reason:** ${clean(d.reason ?? 'none')}`], { player: null });
      if (target) trackAction(target.identifiers, { type: 'kick', reason: d.reason, by: d.author });
      return post('tx_kicks', 'Player Kicked', 'kick', [
        target ? `${pName(target)}${mention(target)} was kicked by txAdmin` : null, by(d.author), `${e('file')} **Reason:** ${clean(d.reason ?? 'none')}`,
        d.dropMessage && (!String(d.reason ?? '').trim() || !String(d.dropMessage).includes(String(d.reason).trim()))
          ? `**What they saw:** ${clean(trunc(String(d.dropMessage), 300))}` : null,
        target ? priorLine(target.identifiers, 'kick') : null,
      ]);

    // what staff do
    case 'announcement':
      return post('tx_announcements', 'Server Announcement', 'megaphone', [by(d.author), quote(d.message, 1500)]);
    case 'playerDirectMessage':
      return post('tx_dms', 'Admin DM', 'mail', [by(d.author), quote(d.message, 800)]);
    case 'playerHealed':
    case 'healedPlayer': {
      const n = adminTally(d.author);
      const today = n > 1 ? `-# ${clean(d.author ?? 'txAdmin')}'s ${ordinal(n)} txAdmin action today` : null;
      if (Number(d.target ?? d.id) === -1) return post('tx_heals', 'Whole Server Healed', 'heart', [`${e('heart')} **${clean(d.author ?? 'txAdmin')}** healed **everyone** on the server`, today], { player: null });
      const who = target ? `${pName(target)}${mention(target)}` : `server ID \`${d.target ?? d.id ?? '?'}\``;
      return post('tx_heals', 'Player Healed', 'heart', [`${e('heart')} **${clean(d.author ?? 'txAdmin')}** healed ${who} from txAdmin`, today]);
    }
    case 'actionRevoked':
      markRevoked(d.actionId, d.revokedBy); // ban appeals then show that the ban was already lifted
      return post('tx_revoked', `${clean(d.actionType ?? 'Action')} Revoked`, 'unlock', [
        `${e('gamepad')} **Player:** ${clean(d.playerName || 'Unknown')}`,
        `${e('crown')} **Revoked by:** ${clean(d.revokedBy ?? '?')} • originally by ${clean(d.actionAuthor ?? '?')}`,
        `${e('file')} **Original reason:** ${clean(d.actionReason ?? 'none')}`,
        d.actionId ? `${e('id')} \`${d.actionId}\`` : null,
      ], { player: null });
    case 'adminAuth': {
      if (Number(d.netid) === -1) {
        // txAdmin sends this right after adminsUpdated, which bridge 3.6.3+ forwards with more in it
        const v = pullVersion();
        if (v && !olderThan(v, ADMINS_UPDATED_FROM)) return null;
        return post('tx_admins', 'Admins Re-checked', 'key', `${e('key')} txAdmin's admin list changed, so it reset everyone's in-game admin permissions and checked the admins in the server again.`, { player: null });
      }
      const who = target ? `${pName(target)}${mention(target)}` : `Server ID \`${d.netid ?? '?'}\``;
      const key = target?.identifiers ? recordKeyOf(target.identifiers) : `id:${d.netid}`;
      if (d.isAdmin) {
        txAdmins.add(key);
        return post('tx_admins', 'Admin Logged In', 'key', [
          `${e('key')} ${who} logged in as a txAdmin admin in-game${d.username ? `: account **${clean(d.username)}**` : ''}`,
        ]);
      }
      // txAdmin sends this for everyone it refuses, not only for admins who lost it
      if (txAdmins.delete(key)) {
        return post('tx_admins', 'Admin Permissions Removed', 'key', [`${e('key')} ${who} lost their txAdmin admin permissions in-game`]);
      }
      return post('tx_admins', 'Admin Login Refused', 'key', [
        `${e('key')} txAdmin checked ${who} and did **not** make them an admin in-game.`,
        '-# Their identifiers don\'t match a txAdmin admin account, or the check failed. If they should be one, add their Discord or FiveM ID to their account in txAdmin → Admins.',
      ]);
    }
    case 'consoleCommand':
      return post('tx_console', 'Live Console Command', 'terminal', [by(d.author), quote(d.command, 800)], { player: null });
    default:
      return post('tx_system', `txAdmin: ${clean(name)}`, 'tx', quote(JSON.stringify(d, null, 2), 1500));
  }
}

// ── txAdmin in-game menu → 👑》tx-admin-menu (an action txAdmin refused → anticheat) ──
// [title, icon, what they did (the target's name is added after it)]. Heals and announcements aren't listed:
// txAdmin reports those itself (playerHealed / announcement), so they're logged once, from there.
const TX_MENU = {
  playerModeChanged: (d) => (d.value === 'none'
    ? ['Player Mode Off', 'minus', 'turned off noclip / godmode / super jump']
    : [`${d.value === 'superjump' ? 'Super Jump' : d.value === 'godmode' ? 'Godmode' : 'Noclip'} On`, d.value === 'godmode' ? 'shield' : 'sparkle', `turned on **${d.value === 'superjump' ? 'super jump' : clean(d.value ?? '?')}**`]),
  teleportWaypoint: () => ['Teleported to Waypoint', 'pin', 'teleported to their waypoint'],
  teleportCoords: () => ['Teleported to Coordinates', 'pin', 'teleported to coordinates'],
  teleportPlayer: () => ['Went to a Player', 'pin', 'teleported to'],
  summonPlayer: () => ['Brought a Player', 'pin', 'brought'],
  spectatePlayer: () => ['Spectating a Player', 'camera', 'started spectating'],
  freezePlayer: () => ['Froze / Unfroze a Player', 'timeout', 'froze or unfroze'],
  drunkEffect: () => ['Troll: Drunk Effect', 'skull', 'made this player drunk:'],
  setOnFire: () => ['Troll: Set on Fire', 'boom', 'set this player on fire:'],
  wildAttack: () => ['Troll: Wild Animal Attack', 'skull', 'sent wild animals at'],
  spawnVehicle: (d) => ['Spawned a Vehicle', 'car', `spawned a **${clean(d.value ?? 'vehicle')}**`],
  deleteVehicle: () => ['Deleted a Vehicle', 'car', 'deleted a vehicle'],
  vehicleRepair: () => ['Repaired a Vehicle', 'car', 'repaired their vehicle'],
  vehicleBoost: () => ['Boosted a Vehicle', 'car', 'boosted their vehicle'],
  clearArea: (d) => ['Cleared an Area', 'trash', `cleared everything within **${clean(d.value ?? '?')}m**`],
  showPlayerIDs: (d) => [d.value === 'true' ? 'Player IDs Shown' : 'Player IDs Hidden', 'id', d.value === 'true' ? 'turned on player IDs above heads' : 'turned off player IDs'],
  healPlayer: () => ['Healed a Player', 'heart', 'healed'],
  healSelf: () => ['Healed Themselves', 'heart', 'healed themselves'],
  healAll: () => ['Healed Everyone', 'heart', 'healed the whole server'],
  announcement: () => ['Announcement', 'megaphone', 'sent an announcement'],
};
const TX_SKIP = new Set(['healPlayer', 'healSelf', 'healAll', 'announcement']); // already logged by txAdmin's own events
const TX_BUNDLED = new Set(['playerModeChanged', 'teleportWaypoint', 'teleportCoords', 'vehicleRepair', 'vehicleBoost', 'deleteVehicle', 'showPlayerIDs']);
// vehicles → 🚙》tx-vehicles, troll actions → 🤡》tx-trolls, the rest → 👑》tx-admin-menu
const TX_MENU_LOGS = {
  spawnVehicle: 'tx_vehicles', deleteVehicle: 'tx_vehicles', vehicleRepair: 'tx_vehicles', vehicleBoost: 'tx_vehicles',
  drunkEffect: 'tx_trolls', setOnFire: 'tx_trolls', wildAttack: 'tx_trolls',
};

async function txMenu(client, d) {
  const [title, icon, did] = (TX_MENU[d.action] ?? (() => [`txAdmin Menu: ${clean(d.action ?? '?')}`, 'tx', `used **${clean(d.action ?? '?')}**`]))(d);
  const type = TX_MENU_LOGS[d.action] ?? 'tx_menu';
  const targetName = d.target ? ` ${pName(d.target)}${mention(d.target)}` : d.targetId ? ` server ID \`${d.targetId}\`` : '';
  const where = d.coords ? ` → ${xyz(d.coords)}${d.postal?.code ? ` (postal \`${clean(String(d.postal.code))}\`)` : ''}` : '';
  if (!d.allowed) {
    return anticheat(client, 'medium', 'txAdmin Menu Action Blocked', 'noentry', d.p, [
      `${e('warning')} ${pName(d.p)}${mention(d.p)} tried **${title}**${targetName ? ` on${targetName}` : ''} from the txAdmin menu, and txAdmin refused (no permission).`,
      `-# Either an admin without that permission, or someone firing txAdmin's menu events with a mod menu.`,
    ], d);
  }
  if (TX_SKIP.has(d.action)) return null;
  const n = adminTally(d.p?.name);
  const line = `${e(icon)} ${pName(d.p)}${mention(d.p)} ${did}${targetName}${where}${postalTag(d.p)}`;
  if (TX_BUNDLED.has(d.action)) {
    return digestLog(type, type === 'tx_vehicles' ? 'txAdmin Vehicles' : 'txAdmin Menu', type === 'tx_vehicles' ? 'car' : 'crown', `${line}${n >= 10 ? ` • ${ordinal(n)} today` : ''}`);
  }
  const card = logCard(type, title, icon).text([line, n > 1 ? `-# Their ${ordinal(n)} txAdmin menu action today` : null]);
  await addPlayer(card.sep(), client, d.p, { label: 'Admin', icon: 'crown', ids: false, history: false });
  if (d.target) await addPlayer(card.sep(), client, d.target, { label: 'Target', buttons: true });
  return sendLog(client, type, card);
}

// ── Luxu Admin (luxu_admin) → its own 「🔒」Luxu Admin Logs category ──
const luxuBy = (s) => `${e('crown')} **By:** ${clean(s?.name ?? 'Luxu Admin')}${s?.group ? ` \`${clean(s.group)}\`` : ''}`;
const onDuty = new Map(); // staff (licence, else server ID) -> when they went on duty

async function luxuEvent(client, d) {
  // the punished player (online: full block; offline: what Luxu sent), then the staff member if they're online
  const send = async (type, title, icon, lines, { color, target = d.target, ids = null } = {}) => {
    const card = logCard(type, title, icon, color).text(lines);
    if (target) await addPlayer(card.sep(), client, target, { buttons: true });
    else if (ids?.length) {
      card.sep().text(idLines(parseIds(ids)));
      const record = recordFor(ids);
      const past = historySummary(record);
      if (past) card.text(`-# ${past}`);
      if (record) card.buttons(...playerButtons({ key: recordKeyOf(ids) }));
    }
    if (d.staff?.p) await addPlayer(card.sep(), client, d.staff.p, { label: 'Staff', icon: 'crown', ids: false, history: false });
    return sendLog(client, type, card);
  };
  const who = (p, fallback) => (p ? `${pName(p)}${mention(p)}` : fallback);
  const reason = `${e('file')} **Reason:** ${clean(d.reason || 'none')}`;
  switch (d.event) {
    case 'banned': {
      const permanent = !Number(d.expiresAt);
      const length = permanent ? null : dur(Number(d.expiresAt) - (Number(d.createdAt) || Date.now()));
      // remembered like txAdmin bans, so /lookup shows it and a ban appeal with this ban ID finds it
      trackAction(d.identifiers, { type: 'ban', reason: d.reason, by: d.staff?.name, ref: d.banId != null ? String(d.banId) : undefined, duration: permanent ? 'permanent' : length, source: 'luxu' });
      const kept = d.banId != null ? pinToBan(String(d.banId), d.identifiers) : [];
      return send('luxu_bans', 'Player Banned', 'hammer', [
        `${e('gamepad')} **${clean(d.playerName ?? 'Unknown')}**${mention({ identifiers: d.identifiers })} was banned`,
        luxuBy(d.staff), reason,
        `${e('clock')} **Duration:** ${permanent ? 'permanent' : `${length} • expires ${ts(Number(d.expiresAt))}`}`,
        d.banId != null ? `${e('id')} **Ban ID:** \`${clean(String(d.banId))}\`` : null,
        d.banId != null ? keptLine(kept) : null,
      ], { color: Colors.fuchsia, target: null, ids: d.identifiers });
    }
    case 'unbanned': {
      const ban = recordFor(d.identifiers)?.actions?.find((a) => a.type === 'ban' && a.source === 'luxu' && !a.revoked);
      if (ban?.ref) markRevoked(ban.ref, d.staff?.name); // ban appeals then say the ban was already lifted
      return send('luxu_unbans', 'Player Unbanned', 'unlock', [
        `${e('gamepad')} **${clean(d.playerName ?? 'Unknown')}**${mention({ identifiers: d.identifiers })} was unbanned`,
        luxuBy(d.staff), `${e('file')} **Original reason:** ${clean(d.reason || 'none')}`,
        ban?.ref ? `${e('id')} **Ban ID:** \`${clean(ban.ref)}\`` : null,
      ], { color: Colors.light, target: null, ids: d.identifiers });
    }
    case 'kicked':
      if (d.target) trackAction(d.target.identifiers, { type: 'kick', reason: d.reason, by: d.staff?.name, source: 'luxu' });
      return send('luxu_kicks', 'Player Kicked', 'kick', [`${who(d.target, `Server ID \`${d.targetId ?? '?'}\``)} was kicked`, luxuBy(d.staff), reason]);
    case 'warned':
      if (d.target) trackAction(d.target.identifiers, { type: 'warn', reason: d.reason, by: d.staff?.name, source: 'luxu' });
      return send('luxu_warns', 'Player Warned', 'warning', [
        `${who(d.target, `Server ID \`${d.targetId ?? '?'}\``)} was warned`, luxuBy(d.staff), reason, d.target ? priorLine(d.target.identifiers, 'warn') : null,
      ]);
    case 'jailed':
      return send('luxu_jail', 'Player Jailed', 'lock', [
        `${who(d.target, `Character \`${clean(String(d.charId ?? '?'))}\``)} was jailed for **${dur(Number(d.duration) * 1000)}**`,
        luxuBy(d.staff), reason, d.target ? `-# Character \`${clean(String(d.charId ?? '?'))}\`` : null,
      ]);
    case 'unjailed':
      return send('luxu_jail', 'Released from Jail', 'unlock', [`${who(d.target, `Character \`${clean(String(d.charId ?? '?'))}\``)} was let out of jail`, luxuBy(d.staff)]);
    case 'reportCreated':
      return send('luxu_reports', `Report #${clean(String(d.reportId ?? '?'))} Opened`, 'megaphone', [
        `${who(d.author?.identifiers ? d.author : null, `**${clean(d.author?.name ?? 'Someone')}**`)} opened a report in Luxu Admin`,
      ], { target: d.author?.identifiers ? d.author : null });
    case 'reportClosed':
      return send('luxu_reports', `Report #${clean(String(d.reportId ?? '?'))} Closed`, 'check', [
        `${e('check')} Closed by ${d.closedBy === 'player' ? 'the player who made it' : `staff${d.staff?.name ? ` (**${clean(d.staff.name)}**)` : ''}`}`,
      ], { target: null });
    case 'duty': {
      // how long they were on duty (since the bot saw them go on)
      const key = d.p?.identifiers ? recordKeyOf(d.p.identifiers) : `${d.staffSource ?? d.staff?.name ?? '?'}`;
      let length = '';
      if (d.on) onDuty.set(key, Date.now());
      else if (onDuty.has(key)) {
        length = ` after **${dur(Date.now() - onDuty.get(key))}**`;
        onDuty.delete(key);
      }
      return digestLog('luxu_duty', 'Staff Duty', 'crown',
        `${d.on ? e('online') : e('offline')} ${who(d.p, `Server ID \`${d.staffSource ?? '?'}\``)} went **${d.on ? 'on' : 'off'} duty**${length} in Luxu Admin${d.on ? ` • ${onDuty.size} on duty now` : ''}`);
    }
    default:
      return null;
  }
}

// ── Reaper AntiCheat v4 → its own 「🔒」Reaper AC Logs category ──
// What a detection is about, from Reaper's reason text ("Attempting to teleport. Distance: 254", …)
const REAPER_KINDS = [
  [/teleport|no-?clip|distance/i, 'Teleport / Noclip', 'pin'],
  [/god ?mode|invincib|semi.?god|health|armou?r|heal/i, 'Godmode / Health', 'shield'],
  [/invisib|alpha/i, 'Invisible', 'noentry'],
  [/voice|proximity/i, 'Voice Exploit', 'voice'],
  [/trigger|server or client event|\bevents?\b/i, 'Event Exploit', 'terminal'],
  [/weapon|ammo|aim|silent|magic bullet|damage|one.?shot|rapid/i, 'Weapons / Aim', 'gun'],
  [/explo|fire/i, 'Explosions / Fire', 'boom'],
  [/entit|object|\bpeds?\b|spawn/i, 'Spawned Entities', 'cube'],
  [/vehicle|speed|car\b|plate/i, 'Vehicle Hack', 'car'],
  [/inject|executor|menu|\blua\b|resource|native|stopp?ed|devtools|nui/i, 'Injection / Mod Menu', 'warning'],
  [/word|chat|message|spam|blacklist/i, 'Blacklisted Words / Spam', 'chat'],
  [/vpn|proxy|\balt\b|hwid|token|spoof|ban evasion/i, 'Spoofer / Alt / VPN', 'globe'],
];
export function reaperKind(reason) {
  for (const [re, label, icon] of REAPER_KINDS) if (re.test(String(reason ?? ''))) return { label, icon };
  return { label: 'Detection', icon: 'shield' };
}

// Counts per day for the daily report (kept for a week)
const dayKey = (t = Date.now()) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
function countReaper(what, d) {
  const R = (db.reaper ??= { days: {}, lastReport: null });
  const day = (R.days[dayKey()] ??= { detections: 0, bans: 0, kicks: 0, kinds: {}, players: {} });
  day[what] = (day[what] ?? 0) + 1;
  const who = trunc(String(d.p?.name ?? d.name ?? '?'), 40);
  if (what === 'detections') {
    const kind = reaperKind(d.reason).label;
    day.kinds[kind] = (day.kinds[kind] ?? 0) + 1;
    day.players[who] = (day.players[who] ?? 0) + 1;
  }
  const oldest = dayKey(Date.now() - 8 * 864e5);
  for (const k of Object.keys(R.days)) if (k < oldest) delete R.days[k];
  save();
}

const evidenceButtons = (shot, clip) => [
  clip ? linkBtn(clip, 'Watch the screen recording') : null, // no custom emoji: log webhooks may not be allowed to use it
  shot ? linkBtn(shot, 'Open the screenshot') : null,
].filter(Boolean);

async function reaperDetection(client, d) {
  const kind = reaperKind(d.reason);
  const p = d.p?.identifiers ? d.p : null;
  const history = p ? trackReaper(p.identifiers, d.reason) : null;
  if (d.screenshot || d.clip) keep(p, { kind: 'reaper', url: d.screenshot, clipUrl: d.clip, why: `Reaper detection: ${d.reason ?? '?'}` });
  countReaper('detections', d);
  const day = db.reaper?.days?.[dayKey()];
  const theirsToday = day?.players?.[trunc(String(d.p?.name ?? d.name ?? '?'), 40)] ?? 1;
  const serverToday = `${plural(day?.detections ?? 1, 'detection')} on the server today`;
  let counts;
  if (history?.count === 1) counts = `**First Reaper detection** for this player • ${serverToday}`;
  else if (history) counts = `**${plural(history.count, 'Reaper detection')}** for this player (${theirsToday} today) • ${serverToday}`;
  else counts = `**${plural(theirsToday, 'detection')}** for them today • ${serverToday}`;
  const card = logCard('reaper_detections', `Reaper Detection • ${kind.label}`, kind.icon, Colors.magenta).text([
    `${e('warning')} ${pName(d.p ?? { name: d.name })}${mention(d.p)} was caught by **Reaper AntiCheat**${d.left ? ' *(they had already left)*' : ''}`,
    `> ${clean(trunc(d.reason ?? '?', 500))}`,
    `${e('list')} ${counts}`,
  ]);
  if (d.screenshot) card.gallery([d.screenshot]);
  const buttons = evidenceButtons(d.screenshot, d.clip);
  if (buttons.length) card.buttons(...buttons);
  else card.text(`-# ${e('camera')} No screenshot or clip from Reaper for this one${d.left ? ' (the player was gone)' : ''}.`);
  if (d.ownClip) card.text(`${e('camera')} A clip of their screen is also on its way to ${LOG_TYPES.fivem_clips.channel}.`);
  if (p) await addPlayer(card.sep(), client, p, { ids: 'full', session: true, buttons: true, online: !d.left });
  await sendLog(client, 'reaper_detections', card, { files: p ? mapOf(card, p) : undefined });
  if (d.screenshot || d.clip) await reaperEvidenceLog(client, d, `${e(kind.icon)} **Detection:** ${clean(trunc(d.reason ?? '?', 150))} *(${kind.label})*`);
}

/** line: what the evidence is for (already formatted) */
async function reaperEvidenceLog(client, d, line) {
  const card = logCard('reaper_evidence', `Evidence • ${clean(trunc(d.p?.name ?? d.name ?? 'Unknown', 40))}`, 'camera').text([
    line,
    d.by ? `${e('crown')} **Requested by:** ${clean(d.by)} (from Discord)` : null,
  ]);
  if (d.screenshot) card.gallery([d.screenshot]);
  const buttons = evidenceButtons(d.screenshot, d.clip);
  if (buttons.length) card.buttons(...buttons);
  else card.text(`${e('warning')} Reaper didn't send a screenshot or a clip.`);
  if (d.p?.identifiers) await addPlayer(card.sep(), client, d.p, { ids: false, history: false });
  return sendLog(client, 'reaper_evidence', card);
}

async function reaperRemoved(client, d) {
  const type = d.banned ? 'reaper_bans' : 'reaper_kicks';
  countReaper(d.banned ? 'bans' : 'kicks', d);
  if (d.p?.identifiers) trackAction(d.p.identifiers, { type: d.banned ? 'ban' : 'kick', reason: d.last?.reason ?? d.reason, by: 'Reaper AntiCheat', source: 'reaper' });
  const card = logCard(type, d.banned ? 'Banned by Reaper' : 'Kicked by Reaper', d.banned ? 'hammer' : 'kick', d.banned ? Colors.fuchsia : Colors.orchid).text([
    `${e('warning')} ${pName(d.p)}${mention(d.p)} was **${d.banned ? 'banned' : 'kicked'}** by Reaper AntiCheat`,
    d.last ? `${e('shield')} **Caught for:** ${clean(trunc(d.last.reason ?? '?', 300))}` : null,
    d.last ? `-# ${e(reaperKind(d.last.reason).icon)} ${reaperKind(d.last.reason).label} • detected ${ts(Number(d.last.at) * 1000)}` : null,
    `${e('file')} **They saw:** ${clean(trunc(d.reason || '?', 300))}`,
    d.sessionMs ? `${e('clock')} **They had been on for** ${dur(d.sessionMs)}` : null,
    d.banned ? '-# To unban: Reaper panel → your server → Ban Manager' : null,
  ]);
  if (d.last?.screenshot) card.gallery([d.last.screenshot]);
  const buttons = evidenceButtons(d.last?.screenshot, d.last?.clip);
  if (buttons.length) card.buttons(...buttons);
  if (d.p) await addPlayer(card.sep(), client, d.p, { ids: 'full', buttons: true, online: false });
  return sendLog(client, type, card);
}

// /fivem reaper (and the Screenshot + clip button) wait here for the evidence the server sends back.
// how: what the reaper-evidence log says it was asked for with.
const reaperWaiting = new Map(); // requestId -> { resolve, timer, how }
export function waitForReaper(requestId, ms = 60_000, { how } = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reaperWaiting.delete(requestId);
      reject(new Error(`Reaper didn't answer within ${Math.round(ms / 1000)} seconds. The player may have left.`));
    }, ms);
    reaperWaiting.set(requestId, { resolve, timer, how });
  });
}
export function cancelReaper(requestId) {
  const w = reaperWaiting.get(requestId);
  if (!w) return;
  clearTimeout(w.timer);
  reaperWaiting.delete(requestId);
}

async function reaperEvent(client, d) {
  switch (d.kind) {
    case 'detection':
      return reaperDetection(client, d);
    case 'removed':
      return reaperRemoved(client, d);
    case 'evidence': {
      // taken as a txAdmin ban went through (datrenches_bridge 3.6.2): the ban keeps it for the appeal
      if (d.banId && (d.screenshot || d.clip)) {
        try {
          addToBan(d.banId, d.p?.identifiers, { kind: 'reaper', url: d.screenshot, clipUrl: d.clip, why: 'Taken as they were banned' });
        } catch (err) {
          console.warn(`[bridge] Could not keep Reaper's evidence for ban ${d.banId}: ${err.message}`);
        }
        return reaperEvidenceLog(client, d, `${e('hammer')} Taken as they were banned in txAdmin (ban \`${clean(String(d.banId))}\`), kept with the ban for their appeal`);
      }
      const w = d.requestId && reaperWaiting.get(d.requestId);
      if (w) {
        clearTimeout(w.timer);
        reaperWaiting.delete(d.requestId);
        w.resolve(d);
      }
      if (d.screenshot || d.clip) keep(d.p, { kind: 'reaper', url: d.screenshot, clipUrl: d.clip, why: 'Asked for from Discord' });
      return reaperEvidenceLog(client, d, `${e('shield')} Asked for from Discord ${w?.how ?? 'with `/fivem reaper`'}`);
    }
    case 'console':
      return digestLog('reaper_console', 'Reaper Console', 'terminal', `\`${String(d.text ?? '').replace(/`/g, "'").slice(0, 300)}\``);
    default:
      return null;
  }
}

/** Yesterday's Reaper numbers in 📊》reaper-daily-report (checked every 10 minutes; posted once a day if Reaper caught anything) */
export async function reaperDailyReport(client, { day = dayKey(Date.now() - 864e5) } = {}) {
  const R = db.reaper;
  const stats = R?.days?.[day];
  if (!stats || R.lastReport === day) return null;
  R.lastReport = day;
  save();
  const top = (obj, n = 5) => Object.entries(obj ?? {}).sort((a, b) => b[1] - a[1]).slice(0, n);
  const medal = ['🥇', '🥈', '🥉'];
  const card = logCard('reaper_reports', 'Reaper Daily Report', 'list').text([
    `${e('calendar')} **${new Date(`${day}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })}**`,
    `${e('shield')} **${plural(stats.detections, 'detection')}** • ${e('hammer')} **${plural(stats.bans, 'ban')}** • ${e('kick')} **${plural(stats.kicks, 'kick')}**`,
  ]);
  const kinds = top(stats.kinds);
  if (kinds.length) card.sep().text([`**What Reaper caught**`, ...kinds.map(([kind, n]) => `${e(reaperKind(kind).icon)} ${clean(kind)} — **${n}**`)]);
  const players = top(stats.players);
  if (players.length) card.text([`**Most flagged players**`, ...players.map(([name, n], i) => `${medal[i] ?? `\`#${i + 1}\``} ${clean(name)} — **${plural(n, 'detection')}**`)]);
  return sendLog(client, 'reaper_reports', card);
}

// ── Screenshots (screenshot-basic) ────────────────────────────
// datrenches_bridge 3.5.1+ takes the picture in the player's game and sends it over the game connection, and tells
// the bot how far it got (stage), so a picture that doesn't come says where it got stuck. Older versions let
// screenshot-basic upload it to the FiveM server's own address, which some hosts' DDoS protection blocks.
const waiting = new Map(); // requestId -> { resolve, reject, timer, ms, until, started, stage, size }
const IMAGE_RE = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\r\n]+)$/;
const SHOTS_IN_GAME_FROM = '3.5.1';
const SHOT_FAILS = { // what the bridge reports when it gave up (fail)
  noAnswer: 'Their game didn\'t answer the screenshot request within 15 seconds. They may still be loading in. If it happens with everyone, the `client.lua` in `resources/datrenches_bridge` is older than `server.lua`: replace it too, then run `restart datrenches_bridge`.',
  left: 'They left the server before their game sent the screenshot.',
  notPicture: 'Their game sent something that isn\'t a picture.',
  tooBig: 'The picture was too big to send.',
};
const kb = (n) => `${Math.max(1, Math.round(n / 1024)).toLocaleString('en-US')} KB`;

function shotStuck(w, secs) {
  if (w?.stage === 'sending') return `Their game took the picture${w.size ? ` (${kb(w.size)})` : ''}, but it didn't arrive within ${secs} seconds. If it gets here later, it goes to ${LOG_TYPES.fivem_screenshots.channel}.`;
  if (w?.stage === 'taking') return `Their game got the request but didn't finish the picture within ${secs} seconds. That can happen while their game is minimized. If it finishes later, it goes to ${LOG_TYPES.fivem_screenshots.channel}.`;
  const v = pullVersion();
  if (v && olderThan(v, SHOTS_IN_GAME_FROM)) {
    return `No screenshot came back within ${secs} seconds. Your server runs datrenches_bridge v${clean(v)}, where screenshot-basic uploads the picture to the FiveM server's own address, and on your server it never arrives. Version ${SHOTS_IN_GAME_FROM} and newer send it over the game connection instead: upload the new datrenches_bridge (every file in it) to \`resources/datrenches_bridge\`, then run \`refresh\` and \`restart datrenches_bridge\`.`;
  }
  return `No screenshot came back within ${secs} seconds. The player may have left, or their game didn't send it.`;
}

/** Resolves with { data, name, p, signs, game } when the screenshot a /fivem screenshot command asked for arrives */
export function waitForScreenshot(requestId, ms = 45_000) {
  return new Promise((resolve, reject) => {
    const w = { resolve, reject, ms, started: Date.now(), stage: null, size: null };
    w.wait = (wait) => {
      clearTimeout(w.timer);
      w.until = Date.now() + wait;
      w.timer = setTimeout(() => {
        waiting.delete(requestId);
        reject(new Error(shotStuck(w, Math.round((Date.now() - w.started) / 1000))));
      }, wait);
    };
    w.wait(ms);
    waiting.set(requestId, w);
  });
}

export function cancelScreenshot(requestId) {
  const w = waiting.get(requestId);
  if (!w) return;
  clearTimeout(w.timer);
  waiting.delete(requestId);
}

/** Keeps a screenshot or clip of a player for a ban that may come (evidence.js); never stops the log */
function keep(p, item) {
  if (!p?.identifiers) return;
  try {
    keepEvidence(p.identifiers, item);
  } catch (err) {
    console.warn(`[bridge] Could not keep the ${item.kind} for a ban: ${err.message}`);
  }
}

async function onScreenshot(client, body) {
  const id = body.requestId ? String(body.requestId) : null;
  const w = id ? waiting.get(id) : null;
  if (body.stage && !body.image && !body.error && !body.fail) { // how far it got, not the picture yet
    if (w && (body.stage === 'taking' || body.stage === 'sending')) {
      w.stage = body.stage;
      w.size = Number(body.size) || w.size;
      if (body.stage === 'sending' && w.until - Date.now() < w.ms / 2) w.wait(w.ms / 2); // on its way: give it time
    }
    return;
  }
  if (w) cancelScreenshot(id);
  const m = IMAGE_RE.exec(String(body.image ?? ''));
  const data = m ? Buffer.from(m[2], 'base64') : null;
  if (!data?.length || data.length > 9_500_000) {
    const fail = typeof body.fail === 'string' && Object.hasOwn(SHOT_FAILS, body.fail) ? SHOT_FAILS[body.fail] : null;
    const why = fail ?? (data?.length ? 'The image was too big to post.'
      : body.error ? `Their game couldn't take it: ${trunc(String(body.error), 200)}` : 'Their game sent no image.');
    w?.reject(new Error(why));
    return;
  }
  const ext = m[1] === 'png' ? 'png' : m[1] === 'webp' ? 'webp' : 'jpg';
  const name = `screenshot-${Number(body.p?.id) || 'player'}-${Date.now()}.${ext}`;
  keep(body.p, { kind: 'screenshot', data, name, why: body.reason });
  try {
    const card = logCard('fivem_screenshots', 'Screenshot', 'camera').text([
      `${e('camera')} ${pName(body.p)}${mention(body.p)}'s screen`,
      body.reason ? `${e('info')} **Why:** ${clean(trunc(String(body.reason), 300))}` : null,
    ]).gallery([`attachment://${name}`]);
    const signs = signLines(body.signs, body.game);
    if (signs.length) card.sep().text(signs);
    card.sep();
    await addPlayer(card, client, body.p, { history: false, buttons: true });
    await sendLog(client, 'fivem_screenshots', card, { files: [{ name, data }] });
  } finally {
    w?.resolve({ data, name, p: body.p, signs: body.signs ?? null, game: body.game ?? null });
  }
}

// ── Cheat signs (datrenches_bridge 3.6+) ──────────────────────
// What the FiveM server could see about a player when a screenshot or clip was taken (godmode, super jump, invisible,
// no collision, damage multipliers, health/armour, how far their camera was from them) and what their own game said
// (fps, paused, spectating, resources the server doesn't have or that are stopped in their game). Signs, not proof.
const num = (n) => Number(n);
const times = (n) => `×${Number(Number(n).toFixed(2))}`;
const names = (list) => (Array.isArray(list) ? list.slice(0, 10).map((x) => `\`${trunc(String(x), 40).replace(/`/g, '\'')}\``).join(', ') : '');
const unusual = (n) => n != null && Number.isFinite(num(n)) && Math.abs(num(n) - 1) > 0.01;
// The same rule as the bridge's check: more over the maximum than a heal script puts it (200 when a character's max is 175)
const healthTooHigh = (s) => s?.health != null && num(s.maxHealth) > 0 && num(s.health) > num(s.maxHealth) + 25 && num(s.health) > 200;

/** The "Cheat check" block for a screenshot or clip card (empty if the bridge sent nothing: older than 3.6) */
export function signLines(s, game) {
  if (!s && !game) return [];
  s ??= {};
  const warn = e('warning');
  const out = [`### ${e('shield')} Cheat check *(what the server saw at that moment)*`];
  if (s.staff) out.push(`${e('crown')} **Staff** (${clean(String(s.staff))}): godmode, noclip or super jump can be their admin menu.`);
  const body = [
    s.godmode != null ? (s.godmode ? `${warn} **Godmode ON**` : 'Godmode off') : null,
    s.superJump != null ? (s.superJump ? `${warn} **Super jump ON**` : 'Super jump off') : null,
    s.visible === false ? `${warn} **Invisible**` : s.visible ? 'Visible' : null,
    game?.alpha != null && num(game.alpha) < 255 && s.visible !== false ? `${warn} **See-through** (alpha ${num(game.alpha)})` : null,
    s.noCollision ? `${warn} **No collision** (noclip)` : s.noCollision === false ? 'Collision on' : null,
  ].filter(Boolean);
  const bad = s.godmode || s.superJump || s.visible === false || s.noCollision;
  if (body.length) out.push(`${bad ? '' : `${e('check')} `}${body.join(' • ')}`);
  const dmg = [
    s.weaponDamage != null ? `${num(s.weaponDamage) > 1.5 ? `${warn} **weapon ${times(s.weaponDamage)}**` : `weapon ${times(s.weaponDamage)}`}` : null,
    unusual(s.meleeDamage) ? `${num(s.meleeDamage) > 3 ? `${warn} **melee ${times(s.meleeDamage)}**` : `melee ${times(s.meleeDamage)}`}` : null,
    unusual(s.weaponDefense) ? `defence ${times(s.weaponDefense)}` : null,
    unusual(s.vehicleDamage) ? `vehicle ${times(s.vehicleDamage)}` : null,
  ].filter(Boolean);
  if (dmg.length) out.push(`${e('gun')} **Damage:** ${dmg.join(' • ')}${dmg.length === 1 && !unusual(s.weaponDamage) ? ' (normal)' : ''}`);
  const hpLine = [];
  if (s.health != null && s.maxHealth) {
    const hp = health({ health: s.health, maxHealth: s.maxHealth });
    hpLine.push(healthTooHigh(s) ? `${warn} **Health ${num(s.health)}/${num(s.maxHealth)}, above the maximum**`
      : num(s.health) > num(s.maxHealth) ? `${e('heart')} Health ${num(s.health)}/${num(s.maxHealth)} (a little over the maximum: some heal scripts do that)`
        : `${e('heart')} Health ${hp.now}/${hp.max}`);
  }
  if (s.armour != null) {
    const max = num(s.maxArmour) || 100;
    hpLine.push(num(s.armour) > max ? `${warn} **Armour ${num(s.armour)}/${max}, above the maximum**` : `${e('shield')} Armour ${num(s.armour)}/${max}`);
  }
  if (hpLine.length) out.push(hpLine.join(' • '));
  const cam = s.cameraDist ?? game?.camDist;
  const move = [
    cam != null ? (num(cam) > 80 ? `${warn} **Camera ${Math.round(num(cam))} m from their character** (freecam or spectating)` : `${e('pin')} Camera ${Math.round(num(cam))} m from them`) : null,
    s.speed != null ? (!s.inVehicle && num(s.speed) > 12 ? `${warn} **Moving ${num(s.speed)} m/s on foot**` : `${s.inVehicle ? 'in a vehicle at' : 'on foot,'} ${num(s.speed)} m/s`) : null,
    s.freemode === false ? 'not the normal player model' : null,
  ].filter(Boolean);
  if (move.length) out.push(move.join(' • '));
  if (game) {
    out.push([
      `${e('gamepad')} **Their game:**`,
      [
        game.fps ? `${num(game.fps)} fps` : null,
        game.screen ? clean(String(game.screen)) : null,
        game.paused ? 'paused or minimized' : null,
        game.nuiFocus ? 'a menu has the mouse' : null,
        game.spectating ? `${warn} **spectating someone**` : null,
        game.resources ? `${num(game.resources)} resources running` : null,
      ].filter(Boolean).join(' • ') || 'no details',
    ].join(' '));
    if (game.notOnServer?.length) out.push(`${warn} **Running ${game.notOnServer.length === 1 ? 'a resource' : `${game.notOnServer.length} resources`} your server doesn't have:** ${names(game.notOnServer)} — an injected mod menu looks like this`);
    if (game.stoppedInGame?.length) out.push(`${warn} **Your server's ${game.stoppedInGame.length === 1 ? 'resource is' : 'resources are'} stopped in their game:** ${names(game.stoppedInGame)} — cheats stop anticheat scripts like this`);
    if (game.resources && !game.notOnServer?.length && !game.stoppedInGame?.length) out.push(`-# ${e('check')} Every resource in their game is one of your server's, and none of yours is stopped.`);
  }
  out.push('-# Signs, not proof: staff tools and some scripts do the same things. Check the clip or screenshot.');
  return out.length > 2 ? out : [];
}

// A cheat check found something (datrenches_bridge 3.6+ checks everyone every 15 seconds, staff skipped) → anticheat log
const SIGN_TEXT = {
  superJump: ['levelup', () => 'Super jump is on', 'normal players can\'t jump like that; mod menus turn it on.'],
  weaponDamage: ['gun', (d) => `Weapon damage ${times(d.signs?.weaponDamage ?? 1)}`, 'normal is ×1, so their guns hit harder than everyone else\'s.'],
  meleeDamage: ['boom', (d) => `Melee damage ${times(d.signs?.meleeDamage ?? 1)}`, 'normal is ×1, so their punches hit far harder than anyone else\'s.'],
  health: ['heart', (d) => `Health ${d.signs?.health ?? '?'}/${d.signs?.maxHealth ?? '?'}, above the maximum`, 'nothing in the game goes past the maximum; godmode menus do.'],
  armour: ['shield', (d) => `Armour ${d.signs?.armour ?? '?'}/${d.signs?.maxArmour ?? 100}, above the maximum`, 'nothing in the game goes past the maximum.'],
  notOnServer: ['cube', (d) => `Running resources your server doesn't have: ${names(d.notOnServer)}`, 'that\'s what an injected mod menu (a Lua executor) looks like. Checked twice, 20 seconds apart.'],
  stoppedInGame: ['stop', (d) => `Your server's resources are stopped in their game: ${names(d.stoppedInGame)}`, 'cheats stop anticheat and logging scripts in their own game like this. Checked twice, 20 seconds apart.'],
};

async function cheatSignLog(client, d) {
  const found = (Array.isArray(d.found) ? d.found : []).filter((k) => Object.hasOwn(SIGN_TEXT, k));
  if (!found.length || !d.p) return null;
  const level = d.level === 'high' ? 'high' : 'medium';
  const [color, label] = SEVERITY[level];
  const title = found.length === 1 ? `Cheat Check • ${SIGN_TEXT[found[0]][1](d).split(':')[0]}` : `Cheat Check • ${found.length} signs`;
  if (d.p.identifiers) trackFlag(d.p.identifiers, { rule: 'cheat_check', title: trunc(title, 80), severity: level });
  const card = logCard('fivem_cheat_checks', trunc(title, 100), 'shield', color).text([
    `${e('warning')} **Severity: ${label}** • ${pName(d.p)}${mention(d.p)}`,
    ...found.map((k) => `${e(SIGN_TEXT[k][0])} **${SIGN_TEXT[k][1](d)}** — ${SIGN_TEXT[k][2]}`),
    shotNote(d),
  ]);
  const signs = signLines(d.signs, null);
  if (signs.length) card.sep().text(signs);
  card.sep();
  await addPlayer(card, client, d.p, { ids: 'full', session: true, buttons: true });
  return sendLog(client, 'fivem_cheat_checks', card, { files: mapOf(card, d.p) });
}

/** True when the server saw something a normal player can't do (the ⚠ lines in signLines) */
export function signsLookBad(s) {
  if (!s) return false;
  return Boolean(s.godmode || s.superJump || s.visible === false || s.noCollision
    || num(s.weaponDamage) > 1.5 || num(s.meleeDamage) > 3
    || healthTooHigh(s)
    || (s.armour != null && num(s.armour) > (num(s.maxArmour) || 100))
    || (s.cameraDist != null && num(s.cameraDist) > 80)
    || (s.speed != null && !s.inVehicle && num(s.speed) > 12));
}

/** /fivem check: what the server can see about a player right now ({ name, p, signs } from the bridge's "signs" command) */
export async function checkCard(client, res) {
  const s = res?.signs ?? null;
  const bad = signsLookBad(s);
  const card = new Card(bad ? SEVERITY.high[0] : Colors.light)
    .title(`Cheat check: ${clean(trunc(res?.name ?? res?.p?.name ?? '?', 40))}`, 'shield', `Right now • ${ts(Date.now())}`);
  const lines = signLines(s, null).slice(1); // the card's title already says "Cheat check"
  card.text(lines.length ? lines : `${e('info')} The server couldn't read anything about them. These checks need OneSync, which most servers have on.`);
  card.text(`-# ${bad ? `${e('warning')} Something above is off. ` : ''}What their own game runs (an injected menu, a stopped anticheat) comes with a **Screenshot** or **Clip**: use the buttons below.`);
  card.sep();
  await addPlayer(card, client, res?.p, { session: true, buttons: true });
  return card;
}

// ── Screen clips (datrenches_bridge 3.6+) ─────────────────────
// Their game records the clip (the resource's own clip.html: video of the game only, no sound), sends it to the FiveM
// server in pieces over the game connection, and the server posts it here in one go. Staff waiting for one hear how
// far it got (starting → recording → sending), so a clip that doesn't come says where it got stuck.
export const CLIPS_FROM = '3.6.0';
// Clips over 30 seconds (up to a minute: the "Clip 1 min" button, /fivem clip seconds:60) need 3.6.5; older bridges cut
// every clip to 30 seconds themselves
export const LONG_CLIPS_FROM = '3.6.5';
export const MAX_CLIP_SECONDS = 60;
const clipWaiting = new Map(); // requestId -> { resolve, reject, timer, started, stage, size, seconds }

/**
 * How long a clip asked for (wanted seconds) can be on the server's bridge: { seconds, note }. note says why it's
 * shorter than asked (the bridge is older than 3.6.5), else null.
 */
export function clipLength(wanted) {
  const asked = Math.min(Math.max(Math.round(Number(wanted) || 15), 5), MAX_CLIP_SECONDS);
  const old = asked > 30 ? bridgeOlderThan(LONG_CLIPS_FROM) : null;
  if (!old) return { seconds: asked, note: null };
  return {
    seconds: 30,
    note: `Your server runs datrenches_bridge v${clean(old)}, which records at most 30 seconds, so this clip is 30 seconds. Install v${LONG_CLIPS_FROM} on the server for a whole minute.`,
  };
}
/** How long to wait at each step (ms); the tests make them shorter */
export const clipTiming = { answer: 25_000, start: 20_000, extra: 30_000, minSend: 60_000, bytesPerMs: 150 };
const CLIP_FAILS = { // what the bridge reports when it gave up (fail)
  noAnswer: 'Their game didn\'t answer the clip request within 15 seconds. They may still be loading in. If it happens with everyone, the server isn\'t running all of datrenches_bridge 3.6 yet: upload the whole new bridge (with `clip.html` and `fxmanifest.lua`), then run `refresh` and `restart datrenches_bridge`.',
  left: 'They left the server before their game sent the clip.',
  tooBig: 'The clip came out too big to post on Discord (over 9.5 MB). Try a shorter one.',
};
const mb = (n) => `${(Number(n) / 1048576).toFixed(1)} MB`;

/** The bridge version on the server if it's known and older than `min` (else null) */
export function bridgeOlderThan(min) {
  const v = pullVersion();
  return v && olderThan(v, min) ? v : null;
}

function clipStuck(w, secs) {
  if (w?.stage === 'sending') return `Their game recorded the clip${w.size ? ` (${mb(w.size)})` : ''}, but it didn't arrive within ${secs} seconds. Clips take a while over the game connection; if it gets here later, it goes to ${LOG_TYPES.fivem_clips.channel}.`;
  if (w?.stage === 'recording') return `Their game was recording, but the clip didn't come back within ${secs} seconds. If it gets here later, it goes to ${LOG_TYPES.fivem_clips.channel}.`;
  if (w?.stage === 'starting') return `Their game got the request, but the recorder didn't start within ${secs} seconds. That can happen while their game is minimized or still loading.`;
  const v = bridgeOlderThan(CLIPS_FROM);
  if (v) return `No clip came back. Your server runs datrenches_bridge v${clean(v)}, and clips need v${CLIPS_FROM}: upload the new bridge, then run \`refresh\` and \`restart datrenches_bridge\`.`;
  return `No clip came back within ${secs} seconds. The player may have left, or their game didn't record it.`;
}

/** Resolves with { data, name, p, signs, game, ms } when the clip a /fivem clip command asked for arrives */
export function waitForClip(requestId, seconds = 15) {
  return new Promise((resolve, reject) => {
    const w = { resolve, reject, started: Date.now(), stage: null, size: null, seconds };
    w.wait = (ms) => {
      clearTimeout(w.timer);
      w.timer = setTimeout(() => {
        clipWaiting.delete(requestId);
        reject(new Error(clipStuck(w, Math.round((Date.now() - w.started) / 1000))));
      }, ms);
    };
    w.wait(clipTiming.answer);
    clipWaiting.set(requestId, w);
  });
}

export function cancelClip(requestId) {
  const w = clipWaiting.get(requestId);
  if (!w) return;
  clearTimeout(w.timer);
  clipWaiting.delete(requestId);
}

async function onClip(client, body) {
  const id = body.requestId ? String(body.requestId) : null;
  const w = id ? clipWaiting.get(id) : null;
  if (body.stage && !body.video && !body.error && !body.fail) { // how far it got, not the clip yet
    if (w && ['starting', 'recording', 'sending'].includes(body.stage)) {
      w.stage = body.stage;
      w.size = Number(body.size) || w.size;
      if (body.stage === 'starting') w.wait(clipTiming.start);
      else if (body.stage === 'recording') w.wait((Number(body.seconds) || w.seconds) * 1000 + clipTiming.extra);
      else w.wait(Math.max(clipTiming.minSend, (w.size ?? 0) / clipTiming.bytesPerMs + clipTiming.extra)); // on its way: give it time
    }
    return;
  }
  if (w) cancelClip(id);
  const video = typeof body.video === 'string' && body.video.length <= 13_500_000 && /^[A-Za-z0-9+/=\r\n]+$/.test(body.video) ? Buffer.from(body.video, 'base64') : null;
  if (!video?.length || video.length > 9_800_000 || !isWebm(video)) {
    const fail = typeof body.fail === 'string' && Object.hasOwn(CLIP_FAILS, body.fail) ? CLIP_FAILS[body.fail] : null;
    const why = fail ?? (video?.length > 9_800_000 ? CLIP_FAILS.tooBig
      : video?.length ? 'Their game sent something that isn\'t a video.'
        : body.error ? `Their game couldn't record it: ${trunc(String(body.error), 200)}` : 'Their game sent no video.');
    w?.reject(new Error(why));
    return;
  }
  const ms = Number(body.ms) > 0 ? Number(body.ms) : (Number(body.seconds) || 0) * 1000;
  const data = fixWebmDuration(video, ms);
  const name = `clip-${Number(body.p?.id) || 'player'}-${Date.now()}.webm`;
  keep(body.p, { kind: 'clip', data, name, why: body.reason });
  try {
    const card = logCard('fivem_clips', 'Screen Clip', 'camera').text([
      `${e('camera')} ${pName(body.p)}${mention(body.p)}'s screen${ms ? ` • **${Math.round(ms / 1000)} seconds**` : ''} • ${mb(data.length)}`,
      body.reason ? `${e('info')} **Why:** ${clean(trunc(String(body.reason), 300))}` : null,
      Number(body.frames) && ms && Number(body.frames) / (ms / 1000) < 8 ? `-# ${e('warning')} Only ${Math.round(Number(body.frames) / (ms / 1000))} frames a second came through: their game may have been minimized or lagging.` : null,
    ]).gallery([`attachment://${name}`]);
    const signs = signLines(body.signs, body.game);
    if (signs.length) card.sep().text(signs);
    card.sep();
    await addPlayer(card, client, body.p, { history: false, buttons: true });
    await sendLog(client, 'fivem_clips', card, { files: [{ name, data }] });
  } finally {
    w?.resolve({ data, name, p: body.p, signs: body.signs ?? null, game: body.game ?? null, ms });
  }
}
