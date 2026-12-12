// Shared parts of the faction bot (Da Trenches Factions, the red bot): its settings, who counts as faction staff,
// gang lookups, tiers (how many members a gang may have), strikes, posting in a gang's channels, and running code with
// the bot's red emojis and colours.
import { GatewayIntentBits, PermissionFlagsBits } from 'discord.js';
import { db } from '../store.js';
import { withEmojiSet } from '../emojis.js';
import { sendLog } from '../logs.js';

export const F = () => db.faction;
export const pad = (n) => String(n).padStart(4, '0');

/**
 * Does the bot run with "Server Members Intent"? Without it (switched off in the developer portal) everything still works,
 * but Discord doesn't tell the bot when members leave or their roles change. Unknown counts as yes.
 */
export const hasMembersIntent = (client) => client?.options?.intents?.has?.(GatewayIntentBits.GuildMembers) ?? true;

/** Run fn with the faction bot's look (red emojis + colours). Interactions already are; events and timers need this. */
export const inFaction = (fn) => withEmojiSet('faction', fn);

/** An event handler that runs with the faction bot's look and never throws */
export const factionHandler = (label, fn) => (...args) => inFaction(async () => {
  try {
    await fn(...args);
  } catch (err) {
    console.warn(`[faction-bot] ${label}: ${err.message}`);
  }
});

/** A faction log, posted by the staff bot in 「🔒」Faction Logs */
export const flog = (type, card, opts) => sendLog(null, type, card, opts).catch((err) => console.warn(`[faction-bot] log ${type}: ${err.message}`));

// ── Faction staff: the roles picked in /faction → Setup, plus anyone with Manage Server ──
export function isFactionStaff(member) {
  if (!member) return false;
  if (member.permissions?.has?.(PermissionFlagsBits.ManageGuild)) return true;
  return (F().staffRoleIds ?? []).some((id) => member.roles?.cache?.has(id));
}
/** The faction staff roles that still exist in this server (never @everyone) */
export const staffRoles = (guild) => (F().staffRoleIds ?? []).filter((id) => id !== guild?.id && guild?.roles?.cache?.has(id));
export const staffMentions = (guild) => staffRoles(guild).map((id) => `<@&${id}>`).join(' ');

// ── Gangs ──
export const allGangs = () => Object.values(F().gangs).sort((a, b) => a.name.localeCompare(b.name));
export const gangById = (id) => F().gangs[String(id ?? '').trim()] ?? null;
export const gangOf = (userId) => allGangs().find((g) => g.members.includes(userId)) ?? null;
export function gangByName(name) {
  const n = String(name ?? '').trim().toLowerCase();
  return n ? allGangs().find((g) => g.name.toLowerCase() === n) ?? null : null;
}
/** The gang a command option points at: its ID (picked from the suggestions) or its name typed out */
export const findGang = (value) => gangById(value) ?? gangByName(value);

// ── Tiers: each tier allows more members (Promote in /faction moves a gang up) ──
export const levels = () => (F().levels?.length ? F().levels : [{ name: 'Tier 1', cap: 6 }]);
export const tierOf = (gang) => levels()[Math.min(Math.max(gang.level, 1), levels().length) - 1];
export const capOf = (gang) => tierOf(gang).cap;
export const roomIn = (gang) => Math.max(0, capOf(gang) - gang.members.length);
export const tierLine = (gang) => `${tierOf(gang).name} • ${gang.members.length}/${capOf(gang)} members`;

// ── Strikes: active until taken back, or until they expire (strikeDays, 0 = never) ──
export const strikeLive = (s, now = Date.now()) => !s.removed && (!F().strikeDays || now - s.at < F().strikeDays * 864e5);
export const activeStrikes = (gang, now = Date.now()) => (gang.strikes ?? []).filter((s) => strikeLive(s, now));
export const strikeLine = (gang) => `${activeStrikes(gang).length}/${F().strikeLimit} strikes`;

/** Suggestions for every "gang" option: name, tier and members */
export function gangChoices(query) {
  const q = String(query ?? '').trim().toLowerCase();
  return allGangs()
    .filter((g) => !q || g.name.toLowerCase().includes(q))
    .slice(0, 25)
    .map((g) => ({ name: `${g.name} • ${tierLine(g)} • ${strikeLine(g)}`.slice(0, 100), value: String(g.id) }));
}

/** A gang name people can read that Discord takes as a role and channel name */
export function cleanGangName(raw) {
  const name = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > 32) return { error: 'A gang name is 2 to 32 characters long.' };
  if (/[@#:`*_~|<>\\]/.test(name)) return { error: 'Use letters, numbers, spaces and simple punctuation in the name (no @ # : ` * _ ~ | < > \\).' };
  return { name };
}

/** "Los Santos Vagos" -> "los-santos-vagos" (an old gang forum's name) */
export function slug(name, fallback = 'gang') {
  const s = String(name).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 90);
  return s || fallback;
}

/** "#ff2d2d" / "ff2d2d" -> 0xff2d2d (null = no colour given, undefined = not a colour) */
export function parseColor(text) {
  if (text == null || !String(text).trim()) return null;
  const m = /^#?([0-9a-f]{6})$/i.exec(String(text).trim());
  return m ? parseInt(m[1], 16) : undefined;
}

/** A gang's channel for `key` (chat, strike, …): one of its channels, or the post in its old forum (null: none) */
export const gangChannelId = (gang, key) => gang?.channels?.[key] ?? gang?.posts?.[key] ?? null;

/** Post in one of a gang's channels (chat, strike, …). Returns the message, or null if the channel is gone. */
export async function gangPost(client, gang, key, payload) {
  const id = gangChannelId(gang, key);
  if (!id || !client?.channels) return null;
  const channel = await client.channels.fetch(id).catch(() => null);
  if (!channel?.send) return null;
  if (channel.archived) await channel.setArchived?.(false, 'Posting a faction update').catch(() => null); // an old forum post
  return channel.send(payload).catch(() => null);
}

/**
 * A channel of the server layout (src/faction/layout.js: welcome, rules, gen-chat, …): its ID, or null when the layout
 * wasn't built or the channel is gone (with a guild to check)
 */
export function layoutChannel(key, guild = null) {
  const id = F().layout?.channels?.[key] ?? null;
  return id && (!guild?.channels?.cache || guild.channels.cache.has(id)) ? id : null;
}
export const channelLink = (key, guild = null, fallback = null) => {
  const id = layoutChannel(key, guild);
  return id ? `<#${id}>` : fallback;
};

/** A text box from a submitted form (null when it's empty or not in the form) */
export function field(interaction, id) {
  try {
    return interaction.fields.getTextInputValue(id)?.trim() || null;
  } catch {
    return null;
  }
}

/** "@a, @b and @c" */
export function listUsers(ids) {
  const list = ids.map((id) => `<@${id}>`);
  return list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : list[0] ?? '';
}
