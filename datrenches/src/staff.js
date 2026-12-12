// Staff bot extras: /lookup (FiveM player history) and /help.
// The FiveM bridge feeds the history: every join, leave and txAdmin action is remembered per license,
// so staff can see name changes, playtime, join counts and past punishments.
import { InteractionContextType, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { config } from './config.js';
import { db, save } from './store.js';
import { e } from './emojis.js';
import { helpCard } from './help.js';
import { Card, Colors, reply, v2 } from './ui.js';
import { avatar, clean, dur, parseIds, trunc, ts } from './util.js';

const MAX_PLAYERS = 25_000;
const players = () => (db.fivem ??= { players: {} }).players;
const keyOf = (ids) => ids.license ?? ids.license2 ?? ids.fivem ?? ids.steam ?? ids.discord ?? null;

/** The key a player's history is kept under (their license, or the best other identifier) */
export const recordKeyOf = (identifiers) => keyOf(parseIds(identifiers));

/** A player's history by its key (the value the log buttons carry) */
export const recordByKey = (key) => (key ? players()[key] ?? null : null);

/** FiveM players that joined with this Discord account linked (most recently seen first) */
export function recordsForDiscord(discordId) {
  return Object.values(players()).filter((r) => r.discord === discordId).sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0));
}

export function recordFor(identifiers) {
  const k = keyOf(parseIds(identifiers));
  return k ? players()[k] ?? null : null;
}

// Identifiers that belong to a person rather than to one game licence: another record with one of them is
// most likely the same person on a second account
const SHARED = ['discord', 'steam', 'xbl', 'live', 'fivem', 'license2'];

/**
 * Other players (other licences) that share a Discord, Steam, Xbox, Microsoft, FiveM or second licence with these
 * identifiers: alt accounts. Each: { record, via: ['discord', …] }, most recently seen first.
 */
export function linkedRecords(identifiers) {
  const ids = parseIds(identifiers);
  const own = keyOf(ids);
  const wanted = SHARED.filter((t) => ids[t]);
  if (!wanted.length) return [];
  const out = [];
  for (const r of Object.values(players())) {
    if (r.key === own) continue;
    const via = wanted.filter((t) => r[t] && r[t] === ids[t]);
    if (via.length) out.push({ record: r, via });
  }
  return out.sort((a, b) => (b.record.lastSeen ?? 0) - (a.record.lastSeen ?? 0));
}

/** Remember an unusual-activity flag against a player (the last 20), so their history shows it */
export function trackFlag(identifiers, flag) {
  const r = recordFor(identifiers);
  if (!r) return;
  r.flags = [{ at: Date.now(), rule: flag.rule, title: flag.title, severity: flag.severity }, ...(r.flags ?? [])].slice(0, 20);
  save();
}

/**
 * Remember a gun a player got or a big amount of money, and where it came from (the last 30), so a flag can say where
 * a gun came from sessions later, and where the money of someone who logs in rich came from. Returns what was kept.
 */
export function trackGot(identifiers, entry) {
  const r = recordFor(identifiers);
  if (!r) return null;
  const kept = { at: Date.now(), ...entry };
  r.got = [kept, ...(r.got ?? [])].slice(0, 30);
  save();
  return kept;
}

/** Remember a join. Returns { record, firstTime }. */
export function trackJoin(p) {
  const ids = parseIds(p?.identifiers);
  const k = keyOf(ids);
  if (!k) return { record: null, firstTime: false };
  const all = players();
  const firstTime = !all[k];
  const now = Date.now();
  const r = (all[k] ??= { key: k, names: [], firstSeen: now, joins: 0, playtimeMs: 0, actions: [] });
  r.joins += 1;
  r.lastSeen = now;
  r.online = true;
  r.sessionStart = now;
  r.lastServerId = p.id ?? null;
  for (const t of ['license', 'license2', 'discord', 'steam', 'fivem', 'xbl', 'live']) if (ids[t]) r[t] = ids[t];
  if (p.name) r.names = [p.name, ...r.names.filter((n) => n !== p.name)].slice(0, 10);
  prune();
  save();
  return { record: r, firstTime };
}

/** Remember a leave and add the session to the total playtime. */
export function trackDrop(p, sessionMs) {
  const r = recordFor(p?.identifiers);
  if (!r) return null;
  r.playtimeMs += Number(sessionMs) || (r.sessionStart ? Date.now() - r.sessionStart : 0);
  r.lastSeen = Date.now();
  r.online = false;
  r.sessionStart = null;
  save();
  return r;
}

/** Remember a ban / warn / kick against a player (from txAdmin, or source: 'luxu' for Luxu Admin). */
export function trackAction(identifiers, action) {
  const r = recordFor(identifiers);
  if (!r) return;
  r.actions = [{ at: Date.now(), ...action }, ...(r.actions ?? [])].slice(0, 25);
  save();
}

/** Remember a Reaper AntiCheat detection against a player. Returns their Reaper record: { count, last, reasons }. */
export function trackReaper(identifiers, reason) {
  const r = recordFor(identifiers);
  if (!r) return null;
  const rp = (r.reaper ??= { count: 0, reasons: {} });
  rp.count += 1;
  rp.last = { reason: trunc(String(reason ?? '?'), 200), at: Date.now() };
  // "Distance: 254.3" and "Distance: 812" are the same kind of detection
  const key = trunc(String(reason ?? '?').replace(/\d+(\.\d+)?/g, '#'), 80);
  rp.reasons[key] = (rp.reasons[key] ?? 0) + 1;
  save();
  return rp;
}

/** A txAdmin ban or warn the logs saw, by its ID (like B4TX-9KQ2), any capitalisation: { record, action } or null */
export function findAction(actionId, type = null) {
  const id = String(actionId ?? '').trim().toUpperCase();
  if (!id) return null;
  for (const record of Object.values(players())) {
    const action = (record.actions ?? []).find((a) => (!type || a.type === type) && String(a.ref ?? '').toUpperCase() === id);
    if (action) return { record, action };
  }
  return null;
}

export const findBan = (banId) => findAction(banId, 'ban');

/** txAdmin revoked a ban or warn: remember that in the player's history */
export function markRevoked(actionId, by) {
  const hit = findAction(actionId);
  if (!hit) return;
  hit.action.revoked = { by: by ?? null, at: Date.now() };
  save();
}

function prune() {
  const all = players();
  const keys = Object.keys(all);
  if (keys.length <= MAX_PLAYERS) return;
  keys.sort((a, b) => (all[a].lastSeen ?? 0) - (all[b].lastSeen ?? 0))
    .slice(0, keys.length - MAX_PLAYERS)
    .forEach((k) => delete all[k]);
}

function actionSummary(acts) {
  const count = (t) => acts.filter((a) => a.type === t).length;
  return ['ban', 'warn', 'kick'].map((t) => (count(t) ? `${count(t)} ${t}${count(t) > 1 ? 's' : ''}` : null)).filter(Boolean).join(', ');
}

/** One line for the player block in every FiveM log: playtime, joins, first seen, txAdmin history, other names */
export function historySummary(r) {
  if (!r) return null;
  const acts = r.actions ?? [];
  const played = (r.playtimeMs ?? 0) + (r.online && r.sessionStart ? Date.now() - r.sessionStart : 0);
  return [ // one small line under a card, so no icons in it
    `${dur(played)} played`,
    `${r.joins} join${r.joins === 1 ? '' : 's'}`,
    `first seen ${ts(r.firstSeen, 'D')}`,
    acts.length ? actionSummary(acts) : null,
    r.reaper?.count ? `${r.reaper.count} Reaper flag${r.reaper.count === 1 ? '' : 's'}` : null,
    r.flags?.length ? `${r.flags.length} unusual-activity flag${r.flags.length === 1 ? '' : 's'}` : null,
    r.names.length > 1 ? `aka ${r.names.slice(1, 4).map((n) => clean(trunc(n, 20))).join(', ')}` : null,
  ].filter(Boolean).join(' • ');
}

/** Short history lines used in the connection logs */
export function historyLines(r, { firstTime = false } = {}) {
  if (!r) return [];
  if (firstTime) return [`${e('sparkle')} **First visit** — never seen before (since these logs started)`];
  const lines = [`${e('calendar')} **First seen** ${ts(r.firstSeen, 'D')} • **${r.joins}** joins • **${dur(r.playtimeMs)}** played`];
  if (r.names.length > 1) lines.push(`${e('list')} **Also known as:** ${r.names.slice(1, 6).map((n) => `\`${clean(trunc(n, 24))}\``).join(', ')}`);
  const acts = r.actions ?? [];
  if (acts.length) {
    lines.push(`${e('hammer')} **Punishments:** ${actionSummary(acts)} — latest ${acts[0].type} ${ts(acts[0].at)}${acts[0].source === 'luxu' ? ' (Luxu Admin)' : ''}: "${clean(trunc(acts[0].reason ?? 'no reason', 60))}"`);
  }
  return lines;
}

// ── /lookup ───────────────────────────────────────────────────
function search(query) {
  const q = query.trim();
  const all = Object.values(players());
  const discordId = /^<@!?(\d+)>$/.exec(q)?.[1] ?? (/^\d{15,21}$/.test(q) ? q : null);
  const bare = q.replace(/^(license2?|steam|discord|fivem):/i, '').toLowerCase();
  const exact = all.filter((r) => [r.key, r.license, r.license2, r.steam, r.fivem].some((v) => v && v.toLowerCase() === bare) || (discordId && r.discord === discordId));
  if (exact.length) return exact;
  const needle = q.toLowerCase();
  return all.filter((r) => r.names.some((n) => n.toLowerCase().includes(needle))).sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0));
}

export function lookupCard(r, user, others = []) {
  const card = new Card(Colors.primary).title(clean(r.names[0] ?? 'Unknown player'), 'id',
    r.online ? `Online now • server ID ${r.lastServerId}` : `Last seen ${ts(r.lastSeen)}`);
  card.section([
    `${e('staff')} **Discord:** ${r.discord ? `<@${r.discord}>${user ? ` \`${user.username}\`` : ''}` : '*not linked*'}`,
    `${r.online ? e('online') : e('offline')} **${r.online ? 'Online' : 'Offline'}** • last seen ${ts(r.lastSeen, 'f')}`,
    `${e('calendar')} **First seen** ${ts(r.firstSeen, 'D')} • **${r.joins}** joins • **${dur(r.playtimeMs)}** played`,
  ], { thumbnail: user ? avatar(user) : null });
  card.sep().text([
    '**Identifiers**',
    r.license ? `${e('key')} License: \`${r.license}\`` : null,
    r.license2 ? `${e('key')} License 2: \`${r.license2}\`` : null,
    r.steam ? `${e('link')} Steam: ${(() => { try { return `[${r.steam}](https://steamcommunity.com/profiles/${BigInt(`0x${r.steam}`)})`; } catch { return `\`${r.steam}\``; } })()}` : null,
    r.fivem ? `${e('id')} FiveM: \`${r.fivem}\`` : null,
    r.discord ? `${e('staff')} Discord ID: \`${r.discord}\`` : null,
  ]);
  card.sep().text(`**Names used (${r.names.length})**\n${r.names.map((n, i) => `${i === 0 ? e('arrow') : '・'} \`${clean(trunc(n, 32))}\``).join('\n')}`);
  const acts = r.actions ?? [];
  card.sep().text(acts.length
    ? `**Punishment history** (txAdmin + Luxu Admin) — ${actionSummary(acts)}\n${acts.slice(0, 8).map((a) => `${e(a.type === 'ban' ? 'hammer' : a.type === 'kick' ? 'kick' : 'warning')} **${a.type}**${a.source === 'luxu' ? ' `Luxu`' : ''} ${ts(a.at)} by ${clean(a.by ?? '?')} — ${clean(trunc(a.reason ?? 'no reason', 80))}${a.revoked ? ' *(lifted)*' : ''}`).join('\n')}`
    : `${e('check')} **No bans, warns or kicks recorded.**`);
  const rp = r.reaper;
  if (rp?.count) {
    const top = Object.entries(rp.reasons ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 4);
    card.sep().text([
      `${e('shield')} **Reaper AntiCheat** — ${rp.count} detection${rp.count === 1 ? '' : 's'} • last ${ts(rp.last?.at ?? Date.now())}: ${clean(trunc(rp.last?.reason ?? '?', 80))}`,
      ...top.map(([reason, n]) => `-# ${n}× ${clean(reason)}`),
    ]);
  }
  if (r.flags?.length) {
    card.sep().text([
      `${e('flag')} **Unusual-activity flags** — ${r.flags.length}`,
      ...r.flags.slice(0, 6).map((f) => `-# \`${String(f.severity ?? '?').toUpperCase()}\` ${clean(f.title ?? f.rule ?? '?')} ${ts(f.at)}`),
    ]);
  }
  const alts = linkedRecords(identifiersOf(r));
  if (alts.length) {
    card.sep().text([
      `${e('users')} **Other accounts of the same person** — ${alts.length}`,
      ...alts.slice(0, 5).map(({ record, via }) => `-# \`${clean(trunc(record.names[0] ?? record.key, 24))}\` (same ${via.join(' + ')}) • ${dur(record.playtimeMs ?? 0)} played • seen ${ts(record.lastSeen ?? record.firstSeen)}${(record.actions ?? []).some((a) => a.type === 'ban' && !a.revoked) ? ` • ${e('hammer')} **banned**` : ''}`),
    ]);
  }
  if (others.length) card.text(`-# Other matches: ${others.slice(0, 8).map((o) => `\`${clean(trunc(o.names[0] ?? o.key, 20))}\``).join(', ')}`);
  return card;
}

/** A player record's identifiers again, in the "type:value" form the logs use */
export const identifiersOf = (r) => ['license', 'license2', 'discord', 'steam', 'fivem', 'xbl', 'live']
  .filter((t) => r?.[t]).map((t) => `${t}:${r[t]}`);

export const commands = [
  new SlashCommandBuilder()
    .setName('lookup')
    .setDescription('Everything about a FiveM player: names, playtime, identifiers, punishments')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .setContexts(InteractionContextType.Guild)
    .addStringOption((o) => o.setName('player').setDescription('Start typing a name, or paste a license, Discord @mention / ID or Steam hex')
      .setRequired(true).setMaxLength(100).setAutocomplete(true)),
  new SlashCommandBuilder().setName('help').setDescription('Every command you can use, and what it does').setContexts(InteractionContextType.Guild),
];

// The categories /help shows (only the commands someone can use appear)
const SECTIONS = [
  {
    key: 'fivem', title: 'FiveM server', icon: 'gamepad', about: 'Talk to players, kick them, see their screen, run the console', commands: ['fivem'],
    tip: 'In the id box, start typing a player\'s name: everyone online pops up. Each use is logged in 👮》staff-actions.',
  },
  { key: 'players', title: 'Players', icon: 'id', about: 'Names, playtime, identifiers and punishments of any player', commands: ['lookup'] },
  { key: 'logs', title: 'Logs', icon: 'sliders', about: 'Where every log goes, and who can read them', commands: ['logs'] },
  {
    key: 'changelog', title: 'Changelogs', icon: 'megaphone', about: 'Write an update here: the main bot posts it in your community server', commands: ['changelog'],
    tip: 'Management or higher can post (pick another rank with /changelog setup poster_role:). You see a preview first and pick who gets pinged; nothing is posted until you press Post.',
  },
  {
    key: 'setup', title: 'Verification', icon: 'shieldcheck', about: 'The staff verification panel, and where staff applications go', commands: ['setup'],
    tip: 'Accepting gives the role called "staff" (or the one you pick). Management or higher accept the requests; they get in right away themselves. The log channels stay with the roles picked in /logs setup. Staff applications from your community server land in 📝》staff-applications: the card at its bottom opens and closes them.',
  },
];

async function staffHelp(interaction, pick = null) {
  const { staffModules } = await import('./modules.js'); // loaded here: modules.js imports this file
  const data = staffModules.flatMap((m) => m.commands ?? []).map((c) => c.toJSON());
  return helpCard({
    data, perms: interaction.memberPermissions, guild: interaction.guild, sections: SECTIONS, pick,
    title: `${config.brand} Staff Bot`, about: 'Every log from Discord and FiveM lands here • FiveM server control • staff verification',
    footer: `${Object.keys(db.logs).length} log destination(s) • ${Object.keys(players()).length} FiveM players remembered`,
  });
}

export const onCommand = {
  lookup: async (interaction) => {
    const q = interaction.options.getString('player', true);
    const found = search(q);
    if (!found.length) return reply(interaction, 'warn', 'No player found', `Nobody matching \`${clean(trunc(q, 60))}\` has joined since the logs started.`);
    const user = found[0].discord ? await interaction.client.users.fetch(found[0].discord).catch(() => null) : null;
    return interaction.reply(v2(lookupCard(found[0], user, found.slice(1)), { ephemeral: true }));
  },
  help: async (interaction) => interaction.reply(v2(await staffHelp(interaction), { ephemeral: true })),
};

/** /lookup suggests players while you type: online first, then the most recently seen */
export const onAutocomplete = {
  lookup: (interaction) => {
    const q = String(interaction.options.getFocused() ?? '').toLowerCase().trim();
    const list = Object.values(players())
      .filter((r) => !q || r.names.some((n) => n.toLowerCase().includes(q)) || [r.key, r.license, r.steam, r.discord].some((v) => v?.toLowerCase().includes(q)))
      .sort((a, b) => Number(!!b.online) - Number(!!a.online) || (b.lastSeen ?? 0) - (a.lastSeen ?? 0))
      .slice(0, 25);
    const ago = (t) => (t ? `${dur(Date.now() - t, 1)} ago` : 'never');
    return interaction.respond(list.filter((r) => r.key).map((r) => ({
      name: trunc(`${r.names[0] ?? '?'} — ${r.online ? `online (ID ${r.lastServerId})` : `seen ${ago(r.lastSeen)}`}${r.names.length > 1 ? ` • aka ${r.names.slice(1, 3).join(', ')}` : ''}`, 100),
      value: String(r.key).slice(0, 100),
    })));
  },
};

export const onComponent = {
  help: async (i, _client, [what]) => {
    if (what !== 'pick') return null;
    const pick = i.values?.[0];
    return i.update(v2(await staffHelp(i, pick === 'home' ? null : pick)));
  },
};
