// What every FiveM player did this session, kept in memory: kills, deaths, the damage between players, shots, the guns
// they had and the money they got. The logs use it to say who started a fight, how many kills someone has and
// whether a player left in the middle of one. It also raises the unusual-activity flags (🚩》unusual-activity):
//   • gun_new      a player with little playtime has a gun (got one, pulled one out, shot or hurt someone with one)
//   • gun_burst    anyone got lots of guns within 10 minutes
//   • money_new    a player with little playtime gained a lot of money within 30 minutes
//   • money_huge   anyone gained a huge amount of money within 30 minutes
//   • rich_new     a player with little playtime loaded a character with a lot of money
//   • kill_streak  lots of kills within 10 minutes, or the same player killed again and again
//   • combat_log   left the game in the middle of a fight
//   • ban_evasion  joined with an account that shares a Discord / Steam / licence with a banned player
// What counts as "little playtime" and "a lot of money" is set with /logs flags (db.flags).
// The gun and money flags say where it came from (bought at a shop, given by a player, out of a stash, added by a
// script or an admin, a payment's reason…). Guns and gains of $10,000+ are also kept in the player's history
// (record.got), so a gun pulled out days later, or the money of someone who logs in rich, can still be traced.
import { db, FLAG_DEFAULTS, save } from './store.js';
import { e } from './emojis.js';
import {
  linkedRecords, recordKeyOf, trackFlag, trackGot,
} from './staff.js';
import {
  clean, dur, money, parseIds, trunc, ts,
} from './util.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

export { FLAG_DEFAULTS };
export const flagSettings = () => ({ ...FLAG_DEFAULTS, ...(db.flags ?? {}) });

/**
 * Waits (ms). The bridge sends a burst of damage 3 seconds after its last hit, so a kill or a player leaving is looked
 * at a few seconds later, once the hits that led up to it are in. Money is checked a moment after it changes, so a
 * transfer (bank → cash) arrives in full and doesn't look like a gain. The tests make them shorter.
 */
export const timing = { combatDelay: 5000, moneyDelay: 3000 };

// ── Players ───────────────────────────────────────────────────
const sessions = new Map(); // player key -> this session
const byServerId = new Map(); // server ID -> { key, at }: events about a player who just left only carry their ID

/** The key a player is known by: their licence (like their history), else their server ID */
export function keyOf(p) {
  if (!p) return null;
  const key = p.identifiers ? recordKeyOf(p.identifiers) : null;
  if (key) {
    if (p.id != null) byServerId.set(Number(p.id), { key, at: Date.now() });
    return key;
  }
  if (p.id != null) return byServerId.get(Number(p.id))?.key ?? `id:${p.id}`;
  return p.name ? `name:${String(p.name).toLowerCase()}` : null;
}

const fresh = (key) => ({
  key, name: null, id: null, p: null, since: Date.now(), seen: Date.now(), kills: [], deaths: [], shots: 0, guns: new Map(),
  gunGets: [], money: [], moneyIn: 0, moneyOut: 0, recentChanges: [], balances: {}, combat: null, flagged: {},
});

function session(p) {
  const key = keyOf(p);
  if (!key) return null;
  let s = sessions.get(key);
  if (!s) sessions.set(key, (s = fresh(key)));
  s.seen = Date.now();
  if (p.name) s.name = p.name;
  if (p.id != null) s.id = p.id;
  if (p.identifiers || !s.p) s.p = p; // the fullest info we have about them
  return s;
}

/** A player joined: their session starts over */
export function noteJoin(p) {
  const key = keyOf(p);
  if (!key) return;
  sessions.set(key, fresh(key));
  session(p);
}

// sessions nobody heard from in 3 hours, hits older than 10 minutes and old server IDs are forgotten
setInterval(() => {
  const now = Date.now();
  for (const [key, s] of sessions) if (now - s.seen > 3 * HOUR) sessions.delete(key);
  for (const [id, x] of byServerId) if (now - x.at > 3 * HOUR) byServerId.delete(id);
  pruneHits(now);
}, 10 * MIN).unref?.();

// ── Playtime ──────────────────────────────────────────────────
const recordOf = (p) => {
  const key = keyOf(p);
  return key ? db.fivem?.players?.[key] ?? null : null;
};

/** The playtime in a player's history, including the session they're in now (null without a history) */
const playedMs = (r) => (r ? (r.playtimeMs ?? 0) + (r.online && r.sessionStart ? Date.now() - r.sessionStart : 0) : null);

/** Total playtime the logs have seen (including the session they're in now), or null for a player with no history */
export const playtimeMs = (p) => playedMs(recordOf(p));

/** 3h 5m, or 230h once it's more than two days (days of playtime read oddly) */
export const playtime = (ms) => (ms >= 48 * HOUR ? `${Math.round(ms / HOUR)}h` : dur(ms));

const isNew = (ms, s = flagSettings()) => ms != null && s.newPlayerHours > 0 && ms < s.newPlayerHours * HOUR;
const VETERAN_HOURS = 100;

/** New player / regular / veteran, from their playtime: { key, ms, line } (null without history) */
export function tierOf(p) {
  const ms = playtimeMs(p);
  if (ms == null) return null;
  const s = flagSettings();
  if (isNew(ms, s)) return { key: 'new', ms, line: `${e('sparkle')} **New player** — only **${playtime(ms)}** played *(new = under ${s.newPlayerHours}h)*` };
  if (ms >= VETERAN_HOURS * HOUR) return { key: 'veteran', ms, line: `${e('trophy')} **Veteran** — ${playtime(ms)} played` };
  return { key: 'regular', ms, line: `${e('staff')} **Regular** — ${playtime(ms)} played` };
}

/** " `new · 42m`" after a name in the busy logs (chat, commands, money…) when the player is new, else "" */
export function newBadge(p) {
  const ms = playtimeMs(p);
  return isNew(ms) ? ` \`new · ${playtime(ms)}\`` : '';
}

/**
 * Playtime is only counted since the logs started. For a player first seen in those first days that's said in the
 * flag, so nobody takes a long-time player for a new one.
 */
export function trackingNote(p) {
  const r = recordOf(p);
  if (!r?.firstSeen) return null;
  const firsts = Object.values(db.fivem?.players ?? {}).map((x) => x.firstSeen).filter(Boolean);
  const start = firsts.length ? Math.min(...firsts) : r.firstSeen;
  if (r.firstSeen - start > 2 * 864e5) return null;
  return `Playtime only counts from ${ts(start, 'D')}, when the logs started. Someone who played before that can look newer than they are.`;
}

// ── Weapons ───────────────────────────────────────────────────
// Weapons that aren't guns: fists, melee weapons, tasers, cans, balls, flares and the "weapons" GTA uses for falls,
// fire, drowning and cars. Everything else counts as a gun (also add-on weapons the server didn't name).
const NOT_GUNS = new Set([
  'UNARMED', 'KNIFE', 'NIGHTSTICK', 'HAMMER', 'BAT', 'GOLFCLUB', 'CROWBAR', 'BOTTLE', 'DAGGER', 'HATCHET', 'KNUCKLE', 'MACHETE',
  'SWITCHBLADE', 'WRENCH', 'BATTLEAXE', 'POOLCUE', 'STONE_HATCHET', 'FLASHLIGHT', 'CANDYCANE', 'STUNROD', 'STUNGUN', 'STUNGUN_MP',
  'PETROLCAN', 'FIREEXTINGUISHER', 'HAZARDCAN', 'FERTILIZERCAN', 'BALL', 'SNOWBALL', 'FLARE', 'PARACHUTE', 'DIGISCANNER',
  'METALDETECTOR', 'FALL', 'DROWNING', 'DROWNING_IN_VEHICLE', 'EXPLOSION', 'FIRE', 'BLEEDING', 'BARBED_WIRE', 'EXHAUSTION',
  'ELECTRIC_FENCE', 'HIT_BY_WATER_CANNON', 'ANIMAL', 'COUGAR', 'RUN_OVER_BY_CAR', 'RAMMED_BY_CAR', 'VEHICLE_ROCKET',
]);
const MELEE_RE = /KNIFE|DAGGER|MACHETE|HATCHET|AXE|HAMMER|WRENCH|CROWBAR|KNUCKLE|(^|_)BAT$|CLUB|CUE|BOTTLE|FLASHLIGHT|STUN|TASER|PETROL|EXTINGUISHER|HAZARD|FERTILIZER|PARACHUTE|SNOWBALL|^BALL$|CANDYCANE|FISTS?$|UNKNOWN$/;

/** Is this weapon (WEAPON_PISTOL, a label like "Glock 17", or a bare hash) a gun? */
export function isGun(name) {
  if (name == null || name === '') return false;
  const key = String(name).trim().toUpperCase().replace(/^WEAPON_/, '').replace(/[\s-]+/g, '_');
  if (!key || NOT_GUNS.has(key)) return false;
  if (/^-?\d+$/.test(key)) return true; // an add-on weapon the server has no name for: almost always a gun
  return !MELEE_RE.test(key);
}

/** An inventory item that is a gun (weapon items are called WEAPON_… / weapon_…; other items never count) */
export const isGunItem = (item) => /^weapon_/i.test(String(item ?? '')) && isGun(item);

// Inventory items that are money, counted in dollars (ESX + ox_inventory keeps cash as the "money" item). QBCore's
// markedbills aren't here: their count is bags, the worth is in the item's info.
const MONEY_ITEMS = { money: 'cash', cash: 'cash', black_money: 'dirty money', dirty_money: 'dirty money' };
export const moneyItem = (item) => MONEY_ITEMS[String(item ?? '').toLowerCase()] ?? null;

// How a player got a gun (inventory events) or how it was seen (everything else)
// (received: the framework said they got it, not how)
const INVENTORY = new Set(['created', 'bought', 'crafted', 'given', 'taken', 'pickup', 'container', 'received']);
const VERB = {
  created: 'got', bought: 'bought', crafted: 'crafted', given: 'was given', taken: 'took', pickup: 'picked up', container: 'took', received: 'got',
  holding: 'pulled out', shooting: 'is shooting with', kill: 'killed someone with', damage: 'hurt someone with',
};
const SHORT = {
  created: 'added by a script', bought: 'bought', crafted: 'crafted', given: 'given', taken: 'taken from a player', pickup: 'picked up',
  container: 'from storage', received: 'got', holding: 'pulled out', shooting: 'shot', kill: 'killed with', damage: 'used',
};

const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null && v !== ''));
const discordOf = (p) => p?.discord ?? parseIds(p?.identifiers).discord;
/** **Name** `[7]` <@discord> */
export const who = (p) => `**${clean(trunc(p?.name ?? 'Unknown', 40))}**${p?.id != null ? ` \`[${p.id}]\`` : ''}${discordOf(p) ? ` <@${discordOf(p)}>` : ''}`;

/** What's kept about the player something came from: { name, id, key (their history), discord } */
const fromOf = (p) => (p ? compact({
  name: p.name != null ? String(p.name) : null, id: p.id ?? null, key: p.key ?? (p.identifiers ? recordKeyOf(p.identifiers) : null), discord: discordOf(p) ?? null,
}) : null);

/** " *(20m played)*" after the player something came from ("new player" when they're new too) */
function playedNote(from) {
  const ms = playedMs(from?.key ? db.fivem?.players?.[from.key] : null);
  return ms == null ? '' : ` *(${isNew(ms) ? 'new player, ' : ''}${playtime(ms)} played)*`;
}

/**
 * Where a gun (or another item) came from, in words: "given by **X** `[5]`", "bought at **Ammunation** for $2,500"…
 * short: for lists (no mentions or explanations).
 */
function origin({ how, from, shop, price, container } = {}, { short = false } = {}) {
  const person = (f) => (short ? `**${clean(trunc(f?.name ?? 'another player', 30))}**${f?.id != null ? ` \`[${f.id}]\`` : ''}` : `${who(f)}${playedNote(f)}`);
  switch (how) {
    case 'bought': return `bought${shop ? ` at **${clean(trunc(String(shop), 40))}**` : ' in a shop'}${price != null ? ` for ${money(price)}` : ''}`;
    case 'given': return from ? `given by ${person(from)}` : 'given by another player';
    case 'taken': return `taken from ${from ? person(from) : 'another player'}${short ? '' : ' (out of their inventory: searching or robbing them)'}`;
    case 'pickup': return 'picked up off the ground';
    case 'container': return `taken out of a ${clean(trunc(String(container ?? 'stash'), 30))}`;
    case 'crafted': return 'crafted';
    case 'created': return short ? 'added by a script or an admin' : '**added by a script or an admin** (not bought, crafted or from another player)';
    case 'received': return short ? 'got it (no details)' : 'the framework only said they got it, not how (datrenches_bridge v3.5 with ox_inventory says how)';
    default: return how ? String(how) : 'unknown';
  }
}

/** Groups things by where they came from, biggest first: [{ label, sample (one of them), n, total, last }] */
function bySource(list, label, amount = () => 1) {
  const groups = new Map();
  for (const x of list) {
    const k = label(x);
    const g = groups.get(k) ?? { label: k, sample: x, n: 0, total: 0, last: 0 };
    g.n += 1;
    g.total += amount(x);
    g.last = Math.max(g.last, x.at ?? 0);
    groups.set(k, g);
  }
  return [...groups.values()].sort((a, b) => b.total - a.total || b.n - a.n);
}

/** The players things came from (for their Player history buttons), at most 3 */
const sources = (list) => [...new Map(list.filter((x) => x.from?.key).map((x) => [x.from.key, x.from])).values()].slice(0, 3);

/** The first time the bot heard about items (itemGot) or money (ESX/QBCore money) from the server: how far back the logs go */
function markSeen(kind) {
  const seen = ((db.fivem ??= { players: {} }).seen ??= {});
  if (seen[kind]) return;
  seen[kind] = Date.now();
  save();
}

// WEAPON_CARBINERIFLE, "Carbine Rifle" and "carbine_rifle" are the same gun: CARBINERIFLE
const gunId = (x) => String(x ?? '').trim().toUpperCase().replace(/^WEAPON_/, '').replace(/[^A-Z0-9]/g, '');
const sameGun = (g, ids) => [g?.item, g?.label].some((x) => x != null && ids.includes(gunId(x)));

/** How a gun went into their inventory: this session, else in an earlier one (their history). null if it never did. */
function gunOrigin(s, p, ids) {
  const g = [...s.guns.values()].find((x) => x.src && sameGun(x, ids));
  if (g) return g.src;
  return (recordOf(p)?.got ?? []).find((x) => x.kind === 'gun' && sameGun(x, ids)) ?? null;
}

/** Why a flag can't say where a gun came from */
function gunNotLogged() {
  const since = db.fivem?.seen?.items;
  if (!since) return 'unknown. No item logs have reached the bot yet: datrenches_bridge v3.5 with ox_inventory sends them (bought, given, picked up, out of a stash, spawned in).';
  return `never seen going into their inventory (item logs started ${ts(since, 'D')}). Either they had it before that, or it never went through the inventory, which is what a gun spawned in with a mod menu looks like: check the anticheat logs.`;
}

/**
 * A gun was seen on a player. name: WEAPON_… (or the hash), label: what to call it, how: created / bought / crafted /
 * given / taken / pickup / container / received (it entered their inventory) or holding / shooting / kill / damage.
 */
export function noteGun(p, { name = null, label = null, how = 'holding', from = null, shop = null, price = null, container = null, count = 1 } = {}) {
  const shown = label ?? name;
  if (!shown || !isGun(name ?? label)) return;
  const s = session(p);
  if (!s) return;
  const now = Date.now();
  const ids = [name, label].map(gunId).filter(Boolean);
  let gun = [...s.guns.values()].find((g) => sameGun(g, ids));
  if (!gun) s.guns.set(String(shown).toLowerCase(), (gun = { first: now, label: String(shown), item: name != null ? String(name) : null, how }));
  else if (label && /^(WEAPON_|-?\d+$)/i.test(gun.label)) gun.label = String(label); // its name instead of WEAPON_… or a number
  const got = INVENTORY.has(how);
  let src = null;
  if (got) {
    src = compact({
      at: now, item: name != null ? String(name) : null, label: String(shown), how, from: fromOf(from), shop: shop != null ? String(shop) : null,
      price: price != null && Number.isFinite(Number(price)) ? Number(price) : null, container: container != null ? String(container) : null,
    });
    gun.src = src;
    for (let i = 0; i < Math.min(Number(count) || 1, 20); i += 1) s.gunGets.push(src);
    if (p?.identifiers) trackGot(p.identifiers, { kind: 'gun', ...src });
  }
  const settings = flagSettings();
  const ms = playtimeMs(p);
  if (isNew(ms, settings)) {
    const o = src ?? gunOrigin(s, p, ids);
    raise({
      rule: 'gun_new', severity: ms < HOUR ? 'high' : 'medium', p, title: 'New Player With a Gun', related: o ? sources([o]) : [],
      lines: [
        `${who(p)} ${VERB[how] ?? 'has'} **${clean(trunc(shown, 60))}**`,
        `${e('arrow')} **Where they got it:** ${o ? `${origin(o)}${got ? '' : ` • ${ts(o.at)}`}` : gunNotLogged()}`,
      ],
      why: `They have only played ${playtime(ms)}. New players rarely have guns this early, so check how they got it.`,
    });
  }
  if (got && settings.gunBurst > 0) {
    s.gunGets = s.gunGets.filter((g) => now - g.at <= 10 * MIN);
    if (s.gunGets.length >= settings.gunBurst) {
      const groups = bySource(s.gunGets, (g) => origin({ ...g, price: null }, { short: true }));
      raise({
        rule: 'gun_burst', severity: s.gunGets.length >= settings.gunBurst * 2 ? 'high' : 'medium', p, title: 'Lots of Guns at Once', amount: s.gunGets.length,
        related: sources(s.gunGets),
        lines: [
          `${who(p)} got **${s.gunGets.length} guns** in 10 minutes`,
          `${e('arrow')} **Where they came from:** ${groups.slice(0, 4).map((g) => `${g.n}× ${g.label}`).join(' • ')}${groups.length > 4 ? ` • +${groups.length - 4} more` : ''}`,
          ...s.gunGets.slice(-8).map((g) => `-# ${e('gun')} ${clean(trunc(g.label, 40))} — ${origin(g, { short: true })} ${ts(g.at)}`),
        ],
        why: `More than ${settings.gunBurst - 1} guns in 10 minutes can be a dupe, an exploit or guns being handed out. Check where they came from.`,
      });
    }
  }
}

// ── Money ─────────────────────────────────────────────────────
const ACCOUNTS = { money: 'cash', cash: 'cash', bank: 'bank', black_money: 'dirty money', dirty: 'dirty money', markedbills: 'dirty money', crypto: 'crypto' };
export const accountName = (account) => ACCOUNTS[String(account ?? '').toLowerCase()] ?? String(account ?? 'money');
const MONEY_HOW = {
  created: 'added by a script or an admin', bought: 'from a shop', crafted: 'crafted', given: 'given by another player',
  taken: 'taken from another player', pickup: 'picked up off the ground', container: 'taken out of storage', received: 'received',
};
const BIG_GAIN = 10_000; // gains this big are kept in the player's history, so a later flag can say where their money came from
const SYNC_REASON = /^sync account with item$/i; // ox_inventory's money item changed (it doesn't say why)
// Reasons that say more than they seem to
const KNOWN_REASONS = [
  [/^government grant$/i, 'ESX gives this reason for its admin commands /giveaccountmoney and /setaccountmoney'],
];

/** Where money came from, in words: given by a player, the reason the paying script gave, how it went into their inventory… */
function moneyOrigin({ how, from, reason, container } = {}) {
  if (from && how === 'taken') return `taken from ${who(from)}`;
  if (from) return `given by ${who(from)}${playedNote(from)}`;
  if (reason && !SYNC_REASON.test(reason)) {
    const known = KNOWN_REASONS.find(([re]) => re.test(reason.trim()));
    return `"${clean(trunc(reason, 60))}"${known ? ` *(${known[1]})*` : ''}`;
  }
  if (how === 'container' && container) return `taken out of a ${clean(trunc(String(container), 30))}`;
  if (how) return MONEY_HOW[how] ?? String(how);
  if (reason) return 'through the inventory (ox_inventory didn\'t say how)';
  return 'no reason given (the script that paid it didn\'t say)';
}

/** One line per place money came from, biggest first: "**$1,000,000** bank — given by **X** (2 payments, last …)" */
function moneyLines(gains, { max = 5 } = {}) {
  const groups = bySource(gains, (m) => `${m.acc}|${moneyOrigin(m)}`, (m) => m.change ?? 0);
  const lines = groups.slice(0, max).map((g) => `-# ${e('money')} **${money(g.total)}** ${g.sample.acc ?? 'money'} — ${moneyOrigin(g.sample)}${g.n > 1 ? ` *(${g.n} payments, last ${ts(g.last)})*` : ` ${ts(g.last)}`}`);
  if (groups.length > max) lines.push(`-# …and ${groups.length - max} more`);
  return lines;
}

/** A payment we heard about twice (framework + inventory): the second may say more (a reason, or who gave it) */
function fillIn(entry, { how, reason, from }) {
  for (const target of [entry, entry?.kept].filter(Boolean)) {
    if (!target.how && how) target.how = how;
    if (!target.reason && reason) target.reason = String(reason);
    if (!target.from && from) target.from = fromOf(from);
  }
  if (entry?.kept) save();
}
const moneyTimers = new Map();

/**
 * Money changed. action: add / remove / set (set needs the balance before to know the change). via: 'framework' (the
 * framework's money event) or 'item' (the money item in ox_inventory). ESX + ox_inventory report the same change
 * both ways a moment apart: the second of such a pair is counted once and { duplicate: true } comes back. Two changes
 * of the same size from the same place are both counted. Otherwise { change, account }.
 */
export function noteMoney(p, { account, amount, action = 'add', balance = null, how = null, reason = null, from = null, via = 'framework' } = {}) {
  const s = session(p);
  if (!s) return null;
  if (via === 'framework') markSeen('money');
  const acc = accountName(account);
  const n = Math.round(Number(amount));
  if (!Number.isFinite(n)) return null;
  const now = Date.now();
  const sig = `${acc}|${action === 'remove' ? '-' : action === 'set' ? '=' : '+'}|${Math.abs(n)}`;
  s.recentChanges = s.recentChanges.filter((x) => now - x.at < 10_000);
  const twin = s.recentChanges.find((x) => x.sig === sig && x.via !== via && !x.paired);
  if (twin) {
    twin.paired = true;
    fillIn(twin.entry, { how, reason, from });
    return { duplicate: true };
  }
  const recent = { sig, at: now, via };
  s.recentChanges.push(recent);
  let change = null;
  if (action === 'remove') change = -Math.abs(n);
  else if (action === 'set') change = s.balances[acc] != null ? n - s.balances[acc] : null;
  else change = Math.abs(n);
  if (balance != null && Number.isFinite(Number(balance))) s.balances[acc] = Number(balance);
  else if (action === 'set') s.balances[acc] = n;
  else if (s.balances[acc] != null && change != null) s.balances[acc] += change;
  const why = compact({ how, reason: reason ? String(reason) : null, from: fromOf(from) });
  if (change) {
    const entry = { at: now, acc, change, ...why };
    s.money.push(entry);
    recent.entry = entry;
    if (change > 0) s.moneyIn += change;
    else s.moneyOut -= change;
    if (change >= BIG_GAIN && p?.identifiers) entry.kept = trackGot(p.identifiers, { kind: 'money', acc, change, ...why });
  } else if (action === 'set' && change == null && n >= BIG_GAIN && p?.identifiers && !SYNC_REASON.test(String(reason ?? ''))) {
    // set to a big amount when we didn't know what they had before: kept, so a later flag can say the balance was set
    trackGot(p.identifiers, { kind: 'money', acc, setTo: n, ...why });
  }
  if (change > 0) {
    clearTimeout(moneyTimers.get(s.key));
    const timer = setTimeout(() => {
      moneyTimers.delete(s.key);
      checkMoney(s);
    }, timing.moneyDelay);
    timer.unref?.();
    moneyTimers.set(s.key, timer);
  }
  return { change, account: acc };
}

function checkMoney(s) {
  const settings = flagSettings();
  const now = Date.now();
  s.money = s.money.filter((m) => now - m.at <= 30 * MIN);
  const net = s.money.reduce((a, m) => a + m.change, 0);
  const gained = s.money.filter((m) => m.change > 0).reduce((a, m) => a + m.change, 0);
  const p = s.p;
  const ms = playtimeMs(p);
  const gains = s.money.filter((m) => m.change > 0);
  const lines = () => [
    `${who(p)} gained **${money(net)}** in the last 30 minutes${gained !== net ? ` *(${money(gained)} came in, ${money(gained - net)} went out)*` : ''}`,
    `${e('arrow')} **Where it came from:**`,
    ...moneyLines(gains),
  ];
  if (isNew(ms, settings) && settings.bigMoney > 0 && net >= settings.bigMoney) {
    raise({
      rule: 'money_new', severity: net >= settings.bigMoney * 5 || ms < HOUR ? 'high' : 'medium', p, title: 'New Player With Big Money', amount: net,
      lines: lines(), related: sources(gains),
      why: `They have only played ${playtime(ms)} and got more than ${money(settings.bigMoney)}. Check where it came from (a dupe, an exploit or someone handing out money).`,
    });
  } else if (settings.hugeMoney > 0 && net >= settings.hugeMoney) {
    raise({
      rule: 'money_huge', severity: net >= settings.hugeMoney * 4 ? 'high' : 'medium', p, title: 'Huge Amount of Money', amount: net,
      lines: lines(), related: sources(gains),
      why: `More than ${money(settings.hugeMoney)} within 30 minutes is a lot for anyone. Check where it came from.`,
    });
  }
}

/**
 * An item entered a player's inventory (how: created / bought / crafted / given / pickup / container). Guns and money
 * go to noteGun / noteMoney. Returns 'gun', 'money', 'duplicate' (money already counted from the framework's own
 * event) or 'item'.
 */
export function noteItem(p, { item, label = null, count = 1, how = 'created', from = null, shop = null, price = null, container = null } = {}) {
  if (how !== 'received') markSeen('items'); // (received: the framework's own item event, which doesn't say how)
  if (isGunItem(item)) {
    noteGun(p, { name: item, label, how, from, shop, price, container, count });
    return 'gun';
  }
  const account = moneyItem(item);
  if (account) {
    const res = noteMoney(p, { account, amount: count, action: 'add', how, from, via: 'item' });
    return res?.duplicate ? 'duplicate' : 'money';
  }
  return 'item';
}

/** A character loaded: remembers the balances, and flags a new player who logs in with a lot of money. Returns the total. */
export function noteCharacter(p, { cash = null, bank = null, dirty = null, char = null } = {}) {
  const s = session(p);
  if (!s) return null;
  const parts = [['cash', cash], ['bank', bank], ['dirty money', dirty]].filter(([, v]) => v != null && Number.isFinite(Number(v)));
  for (const [acc, v] of parts) s.balances[acc] = Number(v);
  if (!parts.length) return null;
  const total = parts.reduce((a, [, v]) => a + Number(v), 0);
  const settings = flagSettings();
  const ms = playtimeMs(p);
  if (isNew(ms, settings) && settings.richBalance > 0 && total >= settings.richBalance) {
    const past = (recordOf(p)?.got ?? []).filter((x) => x.kind === 'money');
    const gains = past.filter((x) => x.change > 0);
    const sets = past.filter((x) => x.setTo != null).slice(0, 2);
    raise({
      rule: 'rich_new', severity: total >= settings.richBalance * 4 || ms < HOUR ? 'high' : 'medium', p, title: 'New Player Logged In Rich', amount: total,
      related: sources(past),
      lines: [
        `${who(p)} loaded ${char ? `**${clean(trunc(char, 40))}**` : 'their character'} with **${money(total)}** (${parts.map(([acc, v]) => `${money(v)} ${acc}`).join(', ')})`,
        `${e('arrow')} **Where it came from:**${gains.length ? '' : sets.length ? ' no payment was logged, but their balance was set:' : ` ${moneyNotLogged(p)}`}`,
        ...moneyLines(gains, { max: 4 }),
        ...sets.map((x) => `-# ${e('money')} ${x.acc} balance set to **${money(x.setTo)}** — ${moneyOrigin(x)} ${ts(x.at)}`),
      ],
      why: `They have only played ${playtime(ms)} but have more than ${money(settings.richBalance)}. Check where it came from (a dupe, an exploit, an admin or another player handing it out).`,
    });
  }
  return total;
}

/** Why a flag can't say where someone's money came from */
function moneyNotLogged(p) {
  const since = db.fivem?.seen?.money;
  if (!since) return 'unknown. No money logs have reached the bot yet (datrenches_bridge v3.5 sends every ESX money change, with the reason the paying script gave).';
  const first = recordOf(p)?.firstSeen;
  return `no gain of ${money(BIG_GAIN)} or more was logged for them since ${ts(Math.max(since, first ?? 0), 'D')}. It was there before that, or it came from something that skips the framework, like a change made straight in the database.`;
}

// ── Fights ────────────────────────────────────────────────────
const hits = []; // { at, start, a, aName, aId, v, vName, vId, n, hp, armor, weapons, killed }
const HIT_WINDOW = 10 * MIN;
function pruneHits(now = Date.now()) {
  while (hits.length && now - hits[0].at > HIT_WINDOW) hits.shift();
}

/**
 * A burst of damage from one player to another (what the damage log shows). Returns the fight between them
 * before this burst (see fight()), or null when this is the first damage between them in 10 minutes.
 */
export function noteHit(attacker, victim, { hits: n = 1, hp = 0, armor = 0, weapons = [], killed = false, seconds = 1, at = Date.now() } = {}) {
  const a = session(attacker);
  const v = session(victim);
  if (!a || !v || a.key === v.key) return null;
  pruneHits(at);
  const before = fight(a.key, v.key);
  // the bridge sends a burst 3 seconds after its last hit, and the burst lasted `seconds`
  const start = at - 3000 - Math.max(1, Number(seconds) || 1) * 1000;
  hits.push({ at, start, a: a.key, aName: a.name, aId: a.id, v: v.key, vName: v.name, vId: v.id, n: Number(n) || 1, hp: Number(hp) || 0, armor: Number(armor) || 0, weapons, killed: !!killed });
  a.combat = { at, other: v.key, otherName: v.name, otherId: v.id, took: false };
  v.combat = { at, other: a.key, otherName: a.name, otherId: a.id, took: true };
  return before;
}

/** The damage between two players in the last 10 minutes: { first (the earliest burst), ab: A → B, ba: B → A } */
export function fight(aKey, bKey) {
  const now = Date.now();
  const between = hits.filter((h) => now - h.at <= HIT_WINDOW && ((h.a === aKey && h.v === bKey) || (h.a === bKey && h.v === aKey)));
  if (!between.length) return null;
  const first = between.reduce((x, y) => (y.start < x.start ? y : x));
  const sum = (from) => between.filter((h) => h.a === from).reduce((t, h) => ({ hits: t.hits + h.n, hp: t.hp + h.hp, armor: t.armor + h.armor }), { hits: 0, hp: 0, armor: 0 });
  return { first, ab: sum(aKey), ba: sum(bKey) };
}

const plural = (n, word) => `${n} ${word}${Number(n) === 1 ? '' : 's'}`;
const name = (s, p) => clean(trunc(s?.name ?? p?.name ?? 'Unknown', 30));
const lost = (x) => `${plural(x.hits, 'hit')}${x.hp || x.armor ? ` (−${x.hp} health${x.armor ? `, −${x.armor} armour` : ''})` : ''}`;

/** Lines about the fight between two players: who hit first, and the hits each way. at: when it ended (a kill). */
export function fightLines(aP, bP, { at = Date.now(), ended = 'the kill' } = {}) {
  const a = sessions.get(keyOf(aP));
  const b = sessions.get(keyOf(bP));
  const f = a && b ? fight(a.key, b.key) : null;
  if (!f) return [`${e('info')} **Who started it:** no damage between them was logged before ${ended}.`];
  const starter = f.first.a === a.key ? a : b;
  const other = starter === a ? b : a;
  const ago = Math.max(0, at - f.first.start);
  const weapon = f.first.weapons?.length ? ` with ${clean(trunc(f.first.weapons.join(', '), 60))}` : '';
  return [
    `${e('bolt')} **Who started it:** **${name(starter)}** hit **${name(other)}** first${weapon}, ${ago >= 1000 ? `${dur(ago)} before ${ended}` : `right before ${ended}`}`,
    `${e('blood')} **The fight:** ${name(a)} → ${name(b)}: ${lost(f.ab)} • ${name(b)} → ${name(a)}: ${f.ba.hits ? lost(f.ba) : '**no hits back**'}`,
  ];
}

/** One line for the damage log: is this the start of a fight, or part of one? (before = what noteHit returned) */
export function damageContext(attacker, victim, before) {
  if (!before) return `${e('bolt')} **First damage between them** in the last 10 minutes`;
  const a = sessions.get(keyOf(attacker));
  const v = sessions.get(keyOf(victim));
  const starter = before.first.a === a?.key ? a : v;
  return `${e('bolt')} **Ongoing fight** — **${name(starter)}** hit first ${ts(before.first.start)} • so far ${name(a, attacker)} → ${name(v, victim)}: ${plural(before.ab.hits, 'hit')}, back: ${plural(before.ba.hits, 'hit')}`;
}

/** A kill: counts it, and flags kill streaks. Returns { session, recent, same, victimDeaths } for the kill log. */
export function noteKill(killer, victim, { weapon = null } = {}) {
  const k = session(killer);
  const v = session(victim);
  const now = Date.now();
  if (k) k.kills.push({ at: now, victim: v?.key ?? null, victimName: v?.name ?? victim?.name ?? 'Unknown', weapon });
  if (v) v.deaths.push({ at: now, by: k?.key ?? null, byName: k?.name ?? null });
  if (!k) return null;
  const recent = k.kills.filter((x) => now - x.at <= 10 * MIN);
  const same = v ? k.kills.filter((x) => x.victim === v.key && now - x.at <= 30 * MIN).length : 0;
  const settings = flagSettings();
  const victims = () => {
    const counts = new Map();
    for (const x of recent) counts.set(x.victimName, (counts.get(x.victimName) ?? 0) + 1);
    return [...counts].map(([n, c]) => `${clean(trunc(n, 24))}${c > 1 ? ` ×${c}` : ''}`).join(', ');
  };
  if (settings.killStreak > 0 && recent.length >= settings.killStreak) {
    raise({
      rule: 'kill_streak', severity: same >= 3 || recent.length >= settings.killStreak * 2 ? 'high' : 'medium', p: killer, title: 'Kill Streak', amount: recent.length,
      lines: [`${who(killer)} killed **${recent.length} players** in 10 minutes: ${victims()}`],
      why: 'Lots of kills in a short time can be RDM (killing without a roleplay reason). Check the deaths and damage logs for what led up to them.',
    });
  } else if (same >= 3) {
    raise({
      rule: 'kill_streak', severity: 'medium', p: killer, title: 'Same Player Killed Again and Again', amount: same,
      lines: [`${who(killer)} killed ${who(victim)} **${same} times** in 30 minutes`],
      why: 'Killing the same person over and over is often RDM or someone being targeted. Check what happened between them.',
    });
  }
  return { session: k.kills.length, recent: recent.length, same, victimDeaths: v?.deaths.length ?? 0 };
}

/** Shots fired (the shooting log) */
export function noteShots(p, { shots = 1, name = null, label = null } = {}) {
  const s = session(p);
  if (!s) return;
  s.shots += Number(shots) || 0;
  noteGun(p, { name, label, how: 'shooting' });
}

const ROUTINE_LEAVE = /restart|shutting down|shut down|kicked|banned|\bban\b|server clos|txadmin|reaper/i;

/**
 * A player left. If that was right after they hurt someone or got hurt (and not a restart, kick or ban), it's
 * flagged as combat logging. Returns { combatLog, summary } for the leave log, and forgets their session.
 */
export function noteDrop(p, { reason = '', at = Date.now() } = {}) {
  const key = keyOf(p);
  const s = key ? sessions.get(key) : null;
  const settings = flagSettings();
  let combatLog = null;
  const c = s?.combat;
  if (c && settings.combatLogSeconds > 0 && !ROUTINE_LEAVE.test(String(reason)) && at - c.at <= settings.combatLogSeconds * 1000) {
    const seconds = Math.max(0, Math.round((at - c.at) / 1000));
    const f = fight(s.key, c.other);
    const crashed = /crash|timed? ?out|connection|lost/i.test(String(reason));
    combatLog = { seconds, took: c.took, otherName: c.otherName, otherId: c.otherId, crashed };
    raise({
      rule: 'combat_log', severity: !crashed && seconds <= 30 ? 'medium' : 'low', p, title: 'Left Mid-Fight (Combat Logging?)',
      lines: [
        `${who(p)} left **${seconds}s** after they ${c.took ? 'took damage from' : 'hurt'} **${clean(trunc(c.otherName ?? 'another player', 30))}**${c.otherId != null ? ` \`[${c.otherId}]\`` : ''}`,
        `${e('file')} **Leave reason:** ${clean(trunc(String(reason || 'unknown'), 200))}`,
        f ? `-# In that fight: ${name(s, p)} → ${clean(trunc(c.otherName ?? '?', 30))}: ${lost(f.ab)} • back: ${f.ba.hits ? lost(f.ba) : 'no hits'}` : null,
      ].filter(Boolean),
      why: crashed
        ? 'Their game crashed or lost connection right after a fight. That can be real, or someone pulling the plug: check how often it happens to them.'
        : 'Leaving the game during a fight (combat logging) is usually against the rules. Check the damage log around this time.',
    });
  }
  const summary = sessionLine(p);
  if (s) sessions.delete(s.key);
  return { combatLog, summary };
}

// ── What they did this session ────────────────────────────────
/** "This session: 2 kills • 1 death • 34 shots fired • guns: … • money +$12,000 / −$500" (null when nothing happened) */
export function sessionLine(p) {
  const s = sessions.get(keyOf(p));
  if (!s) return null;
  const parts = [];
  if (s.kills.length) parts.push(plural(s.kills.length, 'kill'));
  if (s.deaths.length) parts.push(plural(s.deaths.length, 'death'));
  if (s.shots) parts.push(`${s.shots} shot${s.shots === 1 ? '' : 's'} fired`);
  const guns = [...s.guns.values()].map((g) => clean(trunc(g.label, 30)));
  if (guns.length) parts.push(`guns: ${guns.slice(0, 4).join(', ')}${guns.length > 4 ? ` +${guns.length - 4} more` : ''}`);
  if (s.moneyIn || s.moneyOut) parts.push(`money +${money(s.moneyIn)} / −${money(s.moneyOut)}`);
  const flagged = Object.keys(s.flagged).length;
  if (flagged) parts.push(`${e('flag')} ${plural(flagged, 'flag')}`);
  return parts.length ? `${e('list')} **This session:** ${parts.join(' • ')}` : null;
}

/** The lines for a flag card: the guns, money, kills and shots of their session so far */
export function sessionDetails(p) {
  const s = sessions.get(keyOf(p));
  if (!s) return [];
  const out = [];
  if (s.guns.size) {
    out.push(`${e('gun')} **Guns:** ${[...s.guns.values()].slice(0, 6).map((g) => {
      const o = gunOrigin(s, p, [g.item, g.label].map(gunId).filter(Boolean)); // how it went into their inventory, if it did
      return `${clean(trunc(g.label, 30))} *(${o ? origin(o, { short: true }) : SHORT[g.how] ?? g.how} ${ts(o?.at ?? g.first)})*`;
    }).join(', ')}`);
  }
  if (s.moneyIn || s.moneyOut) out.push(`${e('money')} **Money:** +${money(s.moneyIn)} in • −${money(s.moneyOut)} out`);
  if (s.kills.length || s.deaths.length) out.push(`${e('skull')} **Kills:** ${s.kills.length} • **Deaths:** ${s.deaths.length}`);
  if (s.shots) out.push(`${e('gun')} **Shots fired:** ${s.shots}`);
  out.push(`${e('clock')} **Session started:** ${ts(s.since)}`);
  return out;
}

// ── Alt accounts ──────────────────────────────────────────────
const activeBan = (r) => (r.actions ?? []).find((a) => a.type === 'ban' && !a.revoked) ?? null;

/** Lines for the join log about other accounts of the same person; flags one with an unlifted ban (flag: false = only the lines) */
export function noteAlts(p, { flag = true } = {}) {
  const linked = p?.identifiers ? linkedRecords(p.identifiers) : [];
  if (!linked.length) return [];
  const lines = linked.slice(0, 3).map(({ record, via }) => {
    const ban = activeBan(record);
    return `${e('users')} **Other account:** \`${clean(trunc(record.names?.[0] ?? record.key, 30))}\` (same ${via.join(' + ')}) • ${playtime(record.playtimeMs ?? 0)} played • seen ${ts(record.lastSeen ?? record.firstSeen)}${ban ? ` • ${e('hammer')} **banned** ${ts(ban.at)}: ${clean(trunc(ban.reason ?? 'no reason', 60))}` : ''}`;
  });
  if (linked.length > 3) lines.push(`-# …and ${linked.length - 3} more accounts`);
  const banned = linked.find(({ record }) => activeBan(record));
  if (banned && flag) {
    const ban = activeBan(banned.record);
    raise({
      rule: 'ban_evasion', severity: 'high', p, title: 'Possible Ban Evasion',
      lines: [
        `${who(p)} joined, and shares a **${banned.via.join(' + ')}** with **${clean(trunc(banned.record.names?.[0] ?? banned.record.key, 30))}**, who is banned:`,
        `-# ${e('hammer')} Banned ${ts(ban.at)} by ${clean(ban.by ?? '?')}${ban.source === 'luxu' ? ' (Luxu Admin)' : ban.source === 'reaper' ? ' (Reaper AntiCheat)' : ''}: ${clean(trunc(ban.reason ?? 'no reason', 120))}`,
      ],
      why: 'Same Discord, Steam or Rockstar account as a banned player usually means the same person on a new licence.',
    });
  }
  return lines;
}

// ── Flags ─────────────────────────────────────────────────────
// After a flag, the same rule stays quiet for a while for that player, unless it gets worse (a higher severity,
// or twice the money / guns / kills)
const COOLDOWN = {
  gun_new: 30 * MIN, gun_burst: 20 * MIN, money_new: 15 * MIN, money_huge: 30 * MIN, rich_new: 6 * HOUR, kill_streak: 10 * MIN,
  combat_log: 0, ban_evasion: 6 * HOUR,
};
const RANK = { low: 1, medium: 2, high: 3 };
let sink = null;

/** Where flags go (the bridge posts them in 🚩》unusual-activity) */
export const onFlag = (fn) => { sink = fn; };

function raise(flag) {
  if (!flagSettings().enabled) return;
  const s = session(flag.p);
  if (!s) return;
  const now = Date.now();
  const last = s.flagged[flag.rule];
  if (last && now - last.at < (COOLDOWN[flag.rule] ?? 15 * MIN)) {
    const worse = RANK[flag.severity] > RANK[last.severity] || (flag.amount != null && last.amount != null && flag.amount >= last.amount * 2);
    if (!worse) {
      last.quiet = (last.quiet ?? 0) + 1;
      return;
    }
  }
  flag.before = last ? { at: last.at, quiet: last.quiet ?? 0 } : null;
  s.flagged[flag.rule] = { at: now, severity: flag.severity, amount: flag.amount ?? null, quiet: 0 };
  flag.p = s.p ?? flag.p;
  if (flag.p?.identifiers) trackFlag(flag.p.identifiers, flag); // /lookup shows it in their history
  try {
    sink?.(flag);
  } catch (err) {
    console.warn(`[flags] ${err.message}`);
  }
}

/** Forget every session (tests) */
export function resetActivity() {
  sessions.clear();
  byServerId.clear();
  hits.length = 0;
  for (const t of moneyTimers.values()) clearTimeout(t);
  moneyTimers.clear();
}
