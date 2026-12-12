// Custom emojis. The PNGs in assets/emojis (purple) and assets/emojis-red (red, for the faction bot) are uploaded as
// *application emojis* the first time each bot starts. Application emojis belong to one bot, so every bot gets its own
// copy of the same images, with different IDs:
//   - main bot: the purple set (p_…) • faction bot: the red set (r_…)
//   - staff bot: the purple set, plus the red set when the faction bot is on (so faction logs keep their red icons)
//   - e()/eObj() use the copy of the bot whose interaction (or event) is being handled
//   - retarget() swaps the IDs inside a finished message so the staff bot can post it
// Your server's logo is uploaded the same way (data/brand-logo.png, made from your server icon or /setup branding logo),
// so it can sit in the brand line under every message. The faction bot's logo is assets/faction-logo-emoji.png (red).
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db, save } from './store.js';

const LOGO_FILE = path.resolve('data', 'brand-logo.png');
const RED_LOGO_FILE = path.resolve('assets', 'faction-logo-emoji.png');

const fileHash = (file) => {
  try {
    return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
};

// The two looks. logoKey: where db.emojiUploaded remembers which logo a bot has (so a new logo replaces the old one).
const PALETTES = {
  purple: {
    dir: path.resolve('assets', 'emojis'), prefix: 'p_', logoKey: 'logo',
    logoFile: () => (fs.existsSync(LOGO_FILE) ? LOGO_FILE : null), logoHash: () => db.branding?.logoHash ?? null,
  },
  red: {
    dir: path.resolve('assets', 'emojis-red'), prefix: 'r_', logoKey: 'redLogo',
    logoFile: () => (fs.existsSync(RED_LOGO_FILE) ? RED_LOGO_FILE : null), logoHash: () => fileHash(RED_LOGO_FILE),
  },
};
// The palettes each bot can have; the first is the one its own messages use
const BOTS = { main: ['purple'], logs: ['purple', 'red'], faction: ['red'] };
const primary = (set) => (BOTS[set] ?? BOTS.main)[0];

// Used until the custom emojis are uploaded (or if an upload fails)
const FALLBACK = {
  warning: '⚠️', shield: '🛡️', shieldcheck: '✅', noentry: '🚫', staff: '👤', users: '👥', check: '✅', cross: '❌',
  online: '🟣', offline: '⚫', server: '🖥️', clock: '🕒', hammer: '🔨', kick: '👢', timeout: '⏳', trash: '🗑️',
  pencil: '✏️', join: '📥', leave: '📤', tag: '🏷️', voice: '🔊', file: '📄', link: '🔗', megaphone: '📢',
  restart: '🔄', ping: '📶', crown: '👑', tx: '🖥️', bolt: '⚡', trap: '🎯', hash: '#️⃣', info: 'ℹ️', id: '🪪',
  gamepad: '🎮', chat: '💬', skull: '💀', arrow: '➡️', sparkle: '✨', sliders: '🎛️', plus: '➕', minus: '➖',
  lock: '🔒', unlock: '🔓', heart: '💜', mail: '✉️', list: '📋', cube: '📦', calendar: '📅', key: '🔑', terminal: '⌨️',
  car: '🚗', money: '💵', briefcase: '💼', ticket: '🎫', report: '🚨', flower: '🌸', coins: '💸', stop: '🛑', cart: '🛒',
  bookmark: '🔖', blood: '🩸', gun: '🔫', boom: '💥', camera: '📸', pin: '📍', globe: '🌐',
  gift: '🎁', party: '🎉', trophy: '🏆', pushpin: '📌', smile: '😀', invite: '📨', logo: '💜', star: '⭐', starempty: '☆',
  flag: '🏴', levelup: '⏫', leveldown: '⏬', scale: '⚖️',
  shirt: '👕', robot: '🤖', map: '🗺️', wrench: '🛠️',
};
const RED_FALLBACK = { online: '🔴', heart: '❤️', logo: '❤️' };
const fallback = (name, palette) => (palette === 'red' ? RED_FALLBACK[name] ?? FALLBACK[name] ?? '🔴' : FALLBACK[name] ?? '🟣');

// set -> palette -> short name -> { id, name }
const sets = Object.fromEntries(Object.entries(BOTS).map(([set, pals]) => [set, Object.fromEntries(pals.map((p) => [p, new Map()]))]));
const context = new AsyncLocalStorage();

/** Which bot's emojis are in use right now: 'main', 'logs' or 'faction' */
export const activeSet = () => context.getStore() ?? 'main';

/** Run fn so every e()/eObj() inside it uses that bot's emoji IDs ('main', 'logs' or 'faction'). */
export const withEmojiSet = (set, fn) => context.run(set, fn);

const namesIn = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.png')).map((f) => f.slice(0, -4)).sort() : []);

/** The emoji names of a palette (every PNG in its folder) */
export const emojiNames = (palette = 'purple') => namesIn(PALETTES[palette].dir);

const own = (set, name) => sets[set]?.[primary(set)]?.get(name) ?? null;

/** Emoji as message text, e.g. <:p_warning:123> */
export function e(name) {
  const set = activeSet();
  const x = own(set, name);
  return x ? `<:${x.name}:${x.id}>` : fallback(name, primary(set));
}

/** Emoji object for buttons / select menus */
export function eObj(name) {
  const set = activeSet();
  const x = own(set, name);
  return x ? { id: x.id, name: x.name } : { name: fallback(name, primary(set)) };
}

/** Public image URL of an emoji (thumbnails, webhook avatars). Emoji images are public, so any copy works. */
export function eUrl(name) {
  const set = activeSet();
  const x = own(set, name) ?? Object.values(sets).flatMap((pals) => Object.values(pals)).map((m) => m.get(name)).find(Boolean);
  return x ? `https://cdn.discordapp.com/emojis/${x.id}.png?size=128` : null;
}

const known = new Map(); // prefix -> Set of names (so emojis that aren't ours are left alone)
const isOurs = (prefix, name) => {
  if (!known.has(prefix)) {
    const pal = prefix === 'r' ? PALETTES.red : PALETTES.purple;
    known.set(prefix, new Set([...namesIn(pal.dir), 'logo']));
  }
  return known.get(prefix).has(name);
};

/** Swap every custom emoji in an API payload to the given bot's copy (same name; the same colour when it has it). */
export function retarget(json, set) {
  const pick = (prefix, name) => {
    const pal = prefix === 'r' ? 'red' : 'purple';
    return sets[set]?.[pal]?.get(name) ?? own(set, name);
  };
  const text = JSON.stringify(json)
    .replace(/<a?:(p|r)_(\w+):\d+>/g, (m, prefix, name) => {
      if (!isOurs(prefix, name)) return m;
      const x = pick(prefix, name);
      return x ? `<:${x.name}:${x.id}>` : fallback(name, prefix === 'r' ? 'red' : 'purple');
    })
    .replace(/\{"id":"\d+","name":"(p|r)_(\w+)"(?:,"animated":(?:true|false))?\}/g, (m, prefix, name) => {
      if (!isOurs(prefix, name)) return m;
      const x = pick(prefix, name);
      return JSON.stringify(x ? { id: x.id, name: x.name } : { name: fallback(name, prefix === 'r' ? 'red' : 'purple') });
    });
  return JSON.parse(text);
}

const clients = {}; // set -> that bot's client (so a new logo can be uploaded for every bot that shows it)
export const hasLogo = () => fs.existsSync(LOGO_FILE);
const uploaded = (set) => ((db.emojiUploaded ??= {})[set] ??= {});

/**
 * Uploads the emojis a bot doesn't have yet. palettes: which looks to sync (default: the bot's own one; the staff
 * bot gets the red set too when the faction bot is on).
 */
export async function syncEmojis(client, { set = 'main', force = false, palettes = [primary(set)] } = {}) {
  clients[set] = client;
  const app = await client.application.fetch();
  const existing = await app.emojis.fetch();
  let created = 0;
  let failed = 0;
  let total = 0;
  for (const pal of palettes) {
    const P = PALETTES[pal];
    const ids = sets[set]?.[pal];
    if (!P || !ids) continue;
    const keys = namesIn(P.dir);
    const logoFile = P.logoFile();
    if (logoFile) keys.push('logo');
    for (const key of keys) {
      const name = P.prefix + key;
      const file = key === 'logo' ? logoFile : path.join(P.dir, `${key}.png`);
      let emoji = existing.find((x) => x.name === name);
      // the logo changed since this bot uploaded it: replace it
      const stale = key === 'logo' && emoji && uploaded(set)[P.logoKey] !== P.logoHash();
      if (emoji && (force || stale)) {
        await emoji.delete().catch(() => null);
        ids.delete(key); // never hand out the old (deleted) ID if the re-upload fails
        emoji = null;
      }
      if (!emoji) {
        try {
          emoji = await app.emojis.create({ attachment: file, name });
          created++;
        } catch (err) {
          failed++;
          console.warn(`[emojis:${set}] Could not upload ${name}: ${err.message}`);
          continue;
        }
      }
      ids.set(key, { id: emoji.id, name: emoji.name });
      if (key === 'logo' && uploaded(set)[P.logoKey] !== P.logoHash()) {
        uploaded(set)[P.logoKey] = P.logoHash();
        save();
      }
    }
    total += ids.size;
  }
  return { total, created, failed };
}

/** Is this image small enough and in a format Discord takes for an emoji? Returns its type or null. */
export function emojiImageType(data) {
  if (!Buffer.isBuffer(data) || data.length < 16 || data.length > 256 * 1024) return null;
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpg';
  if (data.subarray(0, 4).toString('latin1') === 'GIF8') return 'gif';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

/** Your server's logo changed: save it and upload it as the "logo" emoji for the bots with the purple look. */
export async function setLogo(data) {
  if (!emojiImageType(data)) throw new Error('The logo must be a PNG, JPG, GIF or WebP image under 256 KB');
  fs.mkdirSync(path.dirname(LOGO_FILE), { recursive: true });
  fs.writeFileSync(LOGO_FILE, data);
  db.branding.logoHash = crypto.createHash('sha1').update(data).digest('hex');
  save();
  // bots that haven't started yet pick it up in syncEmojis
  for (const [set, client] of Object.entries(clients)) {
    if (!BOTS[set]?.includes('purple')) continue; // the faction bot keeps its own red logo
    try {
      const app = await client.application.fetch();
      const old = (await app.emojis.fetch()).find((x) => x.name === `${PALETTES.purple.prefix}logo`);
      if (old) await old.delete().catch(() => null);
      sets[set].purple.delete('logo');
      const emoji = await app.emojis.create({ attachment: LOGO_FILE, name: `${PALETTES.purple.prefix}logo` });
      sets[set].purple.set('logo', { id: emoji.id, name: emoji.name });
      uploaded(set).logo = db.branding.logoHash;
      save();
    } catch (err) {
      console.warn(`[emojis:${set}] Could not upload the logo: ${err.message}`);
    }
  }
}
