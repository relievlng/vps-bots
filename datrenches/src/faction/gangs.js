// Gangs (faction bot). Two commands, everything else is buttons:
//   /gang     – your gang: roster, tier, strikes; leaders add and remove members, hand the gang over and draw its turf
//               on the map (blocks.js), members leave, everyone can look at every gang
//   /faction  – faction staff: create a gang, then pick one to promote, demote, rename, strike, take a strike back,
//               change its leader, add or remove members, change its blocks or disband it; Setup and the server layout
//               (Manage Server)
// Creating a gang makes its role and its own category named after it, with the channels every gang has (interactions,
// chat, identifier, reports, ck, strikes, media, activity) and a voice channel, only for the gang and faction staff;
// gives the leader the gang role + the Gang Leader role, then shows a menu to add the rest of the members. Everyone in
// a gang also gets the gang member role (when one is picked in Setup), so channels can be just for gang members. Each
// tier allows more members. Gangs made before had a forum with a post for each: on startup they get their channels
// (the old forum is left as it is). Everything is logged in 「🔒」Faction Logs by the staff bot.
import {
  ButtonStyle, ChannelType, Events, InteractionContextType, LabelBuilder, MessageFlags, ModalBuilder, PermissionFlagsBits,
  SlashCommandBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle, UserSelectMenuBuilder,
} from 'discord.js';
import { save } from '../store.js';
import { e } from '../emojis.js';
import { logCard } from '../logs.js';
import {
  btn, Card, notice, Red, reply, v2,
} from '../ui.js';
import {
  avatar, clean, trunc, ts, userLine,
} from '../util.js';
import {
  activeStrikes, allGangs, capOf, channelLink, cleanGangName, F, factionHandler, field, findGang, flog, gangByName, gangChoices, gangOf,
  gangPost, hasMembersIntent, inFaction, isFactionStaff, levels, listUsers, parseColor, roomIn, slug, staffRoles, strikeLine, tierLine, tierOf,
} from './common.js';
import { giveStrike, removeStrike, strikesCard } from './strikes.js';
import {
  blocksButton, blocksLine, blocksOf, gangGone, queueLiveMap,
} from './blocks.js';

const P = PermissionFlagsBits;

/**
 * The channels in every gang's category, top to bottom (the topic says what each is for). readOnly: the gang reads it,
 * only faction staff and the bot post (the strikes).
 */
export const GANG_CHANNELS = [
  { key: 'interactions', name: '🤝︱interactions', label: 'interactions', topic: 'All interactions must be logged: who was involved, what happened, when, and a clip if you have one.' },
  { key: 'chat', name: '💬︱chat', label: 'chat', topic: 'Talk with your gang here.' },
  { key: 'identifier', name: '🪪︱identifier', label: 'identifier', topic: 'Your gang\'s colours, outfits, cars, tags and turf.' },
  { key: 'reports', name: '📝︱reports', label: 'reports', topic: 'Reports about your gang, or made by it.' },
  { key: 'ck', name: '⚰️︱ck', label: 'ck', topic: 'Character kills (CKs) your gang was part of.' },
  { key: 'strike', name: '❌︱strikes', label: 'strikes', topic: 'Strikes from faction staff, posted by the bot.', readOnly: true },
  { key: 'media', name: '📸︱media', label: 'media', topic: 'Screenshots and clips.' },
  { key: 'activity', name: '📊︱activity', label: 'activity', topic: 'Log your gang\'s activity: who was on and what you got up to.' },
];
const voiceName = (name) => `🔊︱${name}`;
const MAX_CHANNELS = 500; // Discord's limit of channels (categories included) in one server

/** A message for the person who ran the command (nothing was changed) */
export class GangError extends Error {}

const leaderRoleOf = (guild) => (F().leaderRoleId && guild.roles.cache.has(F().leaderRoleId) ? F().leaderRoleId : null);
/** The role everyone in a gang gets (picked in Setup), if it still exists */
const memberRoleOf = (guild) => (F().memberRoleId && guild.roles.cache.has(F().memberRoleId) ? F().memberRoleId : null);
const fetchMember = (guild, id) => (id ? guild.members.fetch(id).catch(() => null) : Promise.resolve(null));
const byName = (user) => user?.tag ?? user?.username ?? 'faction staff';

// Role changes the bot makes itself, so the "role changed by hand" check below leaves them alone. It remembers
// which way the bot changed the role, so only that one matching update is skipped: someone taking the role back
// by hand straight after is still noticed.
const ourRoleChanges = new Map(); // `${memberId}:${roleId}` → { add }
async function changeRole(member, roleId, add, reason) {
  const key = `${member.id}:${roleId}`;
  const mark = { add };
  ourRoleChanges.set(key, mark);
  setTimeout(() => {
    if (ourRoleChanges.get(key) === mark) ourRoleChanges.delete(key);
  }, 15_000).unref?.();
  try {
    await (add ? member.roles.add(roleId, reason) : member.roles.remove(roleId, reason));
    return true;
  } catch {
    return false;
  }
}
const giveRole = (member, roleId, reason) => changeRole(member, roleId, true, reason);
const takeRole = (member, roleId, reason) => changeRole(member, roleId, false, reason);

// ── Channels ──────────────────────────────────────────────────
const MEMBER_ALLOW = [P.ViewChannel, P.SendMessages, P.SendMessagesInThreads, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks, P.AddReactions];
const STAFF_ALLOW = [...MEMBER_ALLOW, P.ManageThreads, P.ManageMessages];
const BOT_ALLOW = [...MEMBER_ALLOW, P.ManageThreads, P.ManageMessages, P.ManageChannels];
const VOICE_ALLOW = [P.ViewChannel, P.Connect, P.Speak, P.Stream, P.UseVAD];

const READ_ONLY = [P.ViewChannel, P.ReadMessageHistory, P.AddReactions];
const NO_POSTING = [P.SendMessages, P.SendMessagesInThreads, P.CreatePublicThreads, P.CreatePrivateThreads];

/** Who sees a gang's category and text channels: the gang (readOnly: it only reads), faction staff and the bot */
const textOverwrites = (guild, roleId, { readOnly = false } = {}) => [
  { id: guild.roles.everyone.id, deny: [P.ViewChannel] },
  { id: guild.members.me.id, allow: BOT_ALLOW },
  readOnly ? { id: roleId, allow: READ_ONLY, deny: NO_POSTING } : { id: roleId, allow: MEMBER_ALLOW },
  ...staffRoles(guild).map((id) => ({ id, allow: STAFF_ALLOW })),
];
const voiceOverwrites = (guild, roleId) => [
  { id: guild.roles.everyone.id, deny: [P.ViewChannel] },
  { id: guild.members.me.id, allow: [P.ViewChannel, P.Connect, P.ManageChannels] },
  { id: roleId, allow: VOICE_ALLOW },
  ...staffRoles(guild).map((id) => ({ id, allow: [...VOICE_ALLOW, P.MoveMembers] })),
];

const position = (c) => c.rawPosition ?? c.position ?? 0;
/**
 * Puts a gang's new category with the other gangs': right after the last of them (or after the server layout's
 * categories), above anything else (the ticket categories). Best effort: it stays at the bottom when that fails.
 */
async function placeCategory(guild, category) {
  const anchors = new Set([
    ...Object.values(F().layout?.categories ?? {}), ...(F().gangCategoryIds ?? []), ...allGangs().map((g) => g.categoryId),
  ].filter((id) => id && id !== category.id));
  const others = [...guild.channels.cache.filter((c) => c.type === ChannelType.GuildCategory && c.id !== category.id).values()]
    .sort((a, b) => position(a) - position(b) || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  let last = -1;
  others.forEach((c, n) => { if (anchors.has(c.id)) last = n; });
  if (last < 0 || last === others.length - 1) return; // nothing to go after, or it's already right after them
  const order = [...others.slice(0, last + 1), category, ...others.slice(last + 1)];
  try {
    await guild.channels.setPositions(order.map((c, n) => ({ channel: c.id, position: n })));
  } catch (err) {
    console.warn(`[faction-bot] Could not move ${category.name}'s category up: ${err.message}`);
  }
}

/**
 * Makes a gang's category, its text channels and (when gang voice is on, or keepVoice is given) its voice channel:
 * keepVoice, an old voice channel, is moved in and renamed instead of making a new one. On a failure everything it made
 * is deleted again and the error thrown. Returns { categoryId, channels: key -> id, voiceId }.
 */
async function makeGangChannels(guild, { name, roleId, reason, keepVoice = null }) {
  const made = [];
  try {
    const category = await guild.channels.create({
      name, type: ChannelType.GuildCategory, permissionOverwrites: textOverwrites(guild, roleId), reason,
    });
    made.push(category);
    await placeCategory(guild, category);
    const channels = {};
    for (const c of GANG_CHANNELS) {
      const ch = await guild.channels.create({
        name: c.name, type: ChannelType.GuildText, parent: category.id, topic: c.topic, reason,
        permissionOverwrites: textOverwrites(guild, roleId, { readOnly: c.readOnly }),
      });
      made.push(ch);
      channels[c.key] = ch.id;
    }
    let voiceId = null;
    if (keepVoice) {
      await keepVoice.edit({ name: voiceName(name), parent: category.id, lockPermissions: false, reason });
      voiceId = keepVoice.id;
    } else if (F().voice) {
      const voice = await guild.channels.create({
        name: voiceName(name), type: ChannelType.GuildVoice, parent: category.id, permissionOverwrites: voiceOverwrites(guild, roleId), reason,
      });
      made.push(voice);
      voiceId = voice.id;
    }
    return { categoryId: category.id, channels, voiceId };
  } catch (err) {
    // undo what was made, so a failed attempt leaves nothing behind (channels first, then their category)
    for (const ch of made.reverse()) await ch?.delete?.('Making the gang channels failed').catch(() => null);
    throw err;
  }
}

/** A gang's text channels, in order: [{ key, id, label }] (just the ones it has) */
export const gangChannelList = (gang) => GANG_CHANNELS.filter((c) => gang.channels?.[c.key]).map((c) => ({ key: c.key, id: gang.channels[c.key], label: c.label }));

/** Where a gang's channels are, for the cards: "#chat and 7 more" (or the old forum, or null when they're gone) */
export function gangHome(gang) {
  const list = gangChannelList(gang);
  if (list.length) {
    const first = list.find((c) => c.key === 'chat') ?? list[0];
    return `<#${first.id}>${list.length > 1 ? ` and ${list.length - 1} more` : ''}`;
  }
  return gang.forumId ? `<#${gang.forumId}>` : null;
}
const homeLine = (gang) => `${e('chat')} **Channels:** ${gangHome(gang) ?? '*deleted*'}${gang.voiceId ? ` • ${e('voice')} <#${gang.voiceId}>` : ''}${gang.roleId ? ` • ${e('tag')} <@&${gang.roleId}>` : ''}`;
const channelOf = (gang, key) => (gang.channels?.[key] ? `<#${gang.channels[key]}>` : `**${GANG_CHANNELS.find((c) => c.key === key)?.label ?? key}**`);

// ── Cards ─────────────────────────────────────────────────────
function welcomeCard(gang) {
  return new Card().title(`Welcome to ${gang.name}`, 'flag', tierLine(gang)).text([
    gang.leaderId ? `${e('crown')} <@${gang.leaderId}> leads the gang.` : `${e('crown')} The gang has no leader right now: faction staff pick one.`,
    `${e('chat')} **These are your gang's channels**, just for you and faction staff. Log every interaction in ${channelOf(gang, 'interactions')}, your colours, outfits and cars in ${channelOf(gang, 'identifier')}, and what you get up to in ${channelOf(gang, 'activity')}. Strikes from faction staff show up in ${channelOf(gang, 'strike')}.`,
    `${e('users')} **Members:** the leader adds people with \`/gang\` → **Add members** (${tierOf(gang).name} allows ${capOf(gang)} members). Faction staff can move you up a tier for more.`,
    `${e('map')} **Turf:** the leader draws your gang's turf on the map with \`/gang\` → **Draw turf**. Every gang's blocks are on the live map${channelLink('officialBlocks') ? ` in ${channelLink('officialBlocks')}` : ''}.`,
  ]);
}

/** Buttons in rows of five */
function rows(card, buttons) {
  const list = buttons.filter(Boolean);
  for (let n = 0; n < list.length; n += 5) card.buttons(list.slice(n, n + 5));
  return card;
}
const backTo = (gang, mode) => btn(`gang:view:${gang.id}:${mode}`, 'Back');

/**
 * A gang's card: roster, tier, strikes, channels. mode 'm' (from /gang): the leader's buttons (add, remove, hand over),
 * Leave for members, Strikes and All gangs for everyone, Manage for faction staff. mode 's' (from /faction): the staff
 * buttons (tiers, leader, rename, strikes, members, disband).
 */
export function gangCard(gang, { viewer = null, note = null, mode = 'm' } = {}) {
  const active = activeStrikes(gang);
  const card = new Card().title(gang.name, 'flag', `${tierLine(gang)} • ${strikeLine(gang)}`);
  if (note) card.text(note);
  card.sep();
  const others = gang.members.filter((id) => id !== gang.leaderId);
  card.text([
    `${e('crown')} **Leader:** ${gang.leaderId ? `<@${gang.leaderId}>` : `${e('warning')} *none: faction staff pick one in \`/faction\`*`}`,
    `${e('users')} **Members (${gang.members.length}/${capOf(gang)}):** ${others.length ? others.map((id) => `<@${id}>`).join(' ') : '*just the leader so far*'}`,
  ]);
  card.text([
    `${e('warning')} **Strikes:** ${active.length ? active.map((s) => `#${s.n} ${clean(trunc(s.reason, 60))} (${ts(s.at, 'D')})`).join(' • ') : 'none'}`,
    homeLine(gang),
    blocksLine(gang),
    `-# ${e('calendar')} Created ${ts(gang.createdAt, 'D')}${gang.createdBy ? ` by <@${gang.createdBy}>` : ''} • gang #${gang.id}`,
  ]);
  const staff = isFactionStaff(viewer);
  const onlyLeader = gang.members.every((id) => id === gang.leaderId);
  if (mode === 's' && staff) {
    return rows(card, [
      btn(`gang:promote:${gang.id}`, 'Promote', { emoji: 'levelup', disabled: gang.level >= levels().length }),
      btn(`gang:demote:${gang.id}`, 'Demote', { emoji: 'leveldown', disabled: gang.level <= 1 }),
      btn(`gang:leadermenu:${gang.id}`, 'New leader', { emoji: 'crown' }),
      btn(`gang:rename:${gang.id}`, 'Rename', { emoji: 'pencil' }),
      btn(`gang:strike:${gang.id}`, 'Give a strike', { style: ButtonStyle.Danger, emoji: 'warning' }),
      btn(`gang:unstrikemenu:${gang.id}`, 'Take a strike back', { emoji: 'check', disabled: !active.length }),
      btn(`gang:picker:${gang.id}:s`, 'Add members', { emoji: 'plus', disabled: roomIn(gang) === 0 }),
      btn(`gang:kickmenu:${gang.id}:s`, 'Remove a member', { emoji: 'minus', disabled: onlyLeader }),
      blocksButton(gang, 's'),
      btn(`gang:disband:${gang.id}`, 'Disband', { emoji: 'trash' }),
      btn('gang:staff', 'Back', { emoji: 'staff' }),
    ]);
  }
  const leads = !!viewer && viewer.id === gang.leaderId;
  const member = !!viewer && gang.members.includes(viewer.id);
  return rows(card, [
    leads ? btn(`gang:picker:${gang.id}:m`, 'Add members', { style: ButtonStyle.Danger, emoji: 'plus', disabled: roomIn(gang) === 0 }) : null,
    leads ? btn(`gang:kickmenu:${gang.id}:m`, 'Remove a member', { emoji: 'minus', disabled: onlyLeader }) : null,
    leads ? btn(`gang:handmenu:${gang.id}`, 'Hand over', { emoji: 'crown', disabled: onlyLeader }) : null,
    leads ? blocksButton(gang, 'm') : null,
    member && !leads ? btn(`gang:leave:${gang.id}`, 'Leave', { emoji: 'leave' }) : null,
    btn(`gang:strikes:${gang.id}:m`, 'Strikes', { emoji: 'warning' }),
    btn('gang:list:m', 'All gangs', { emoji: 'list' }),
    staff ? btn(`gang:view:${gang.id}:s`, 'Manage', { emoji: 'staff' }) : null,
  ]);
}

/** /gang for someone who isn't in a gang */
function noGangCard(viewer) {
  const apply = F().tickets.apply.channelId;
  const card = new Card().title('You\'re not in a gang', 'flag', `${allGangs().length} gang${allGangs().length === 1 ? '' : 's'} in the faction scene`);
  card.text([
    `${e('users')} A gang's leader adds you with \`/gang\` → **Add members**.`,
    `${e('file')} Want to run your own gang? ${apply ? `Apply in <#${apply}>.` : 'Ask faction staff about a gang application.'}`,
  ]);
  return rows(card, [
    btn('gang:list:m', 'All gangs', { emoji: 'list' }),
    isFactionStaff(viewer) ? btn('gang:staff', 'Staff panel', { emoji: 'staff' }) : null,
  ]);
}

/** What /gang shows: your gang, or how to get into one */
const homeCard = (viewer) => {
  const own = viewer ? gangOf(viewer.id) : null;
  return own ? gangCard(own, { viewer }) : noGangCard(viewer);
};

/** A menu of the gangs (the first 25) */
function gangSelect(customId, placeholder) {
  const gangs = allGangs().slice(0, 25);
  if (!gangs.length) return null;
  return new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder(placeholder).addOptions(gangs.map((g) => ({
    label: trunc(g.name, 100), value: String(g.id), description: trunc(`${tierLine(g)} • ${strikeLine(g)}`, 100),
  })));
}
const moreThan25 = () => (allGangs().length > 25 ? `-# ${e('info')} The menu shows the first 25 gangs: type a gang's name in the command's \`gang\` option for the others.` : null);

/** Every gang, with a menu to look at one (mode as in gangCard) */
function listCard(mode = 'm') {
  const gangs = allGangs();
  const card = new Card().title('Gangs', 'flag', `${gangs.length} gang${gangs.length === 1 ? '' : 's'} • strike limit ${F().strikeLimit}`);
  if (!gangs.length) {
    card.text(`${e('info')} No gangs yet. Faction staff create them with \`/faction\` → **Create a gang**, or by accepting a gang application.`);
  } else {
    card.sep().text(gangs.map((g) => `${e('flag')} **${clean(g.name)}**: ${tierLine(g)} • ${strikeLine(g)} • ${e('crown')} ${g.leaderId ? `<@${g.leaderId}>` : '*no leader*'}`));
    card.select(gangSelect(`gang:pick:${mode}`, mode === 's' ? 'Pick a gang to manage…' : 'Look at a gang…'));
    card.text(moreThan25());
  }
  return card.buttons(btn(mode === 's' ? 'gang:staff' : 'gang:home', 'Back'));
}

/** /faction: the staff panel */
export function staffCard(viewer, note = null) {
  const f = F();
  const gangs = allGangs();
  const admin = !!viewer?.permissions?.has?.(P.ManageGuild);
  const card = new Card().title('Faction staff panel', 'staff', `${gangs.length} gang${gangs.length === 1 ? '' : 's'} • ${Object.keys(f.tickets.open).length} open ticket(s) • strike limit ${f.strikeLimit}`);
  if (note) card.text(note);
  card.text([
    `${e('plus')} **Create a gang:** its role, its own category with ${GANG_CHANNELS.length} channels${f.voice ? ' and a voice channel' : ''}, then pick the members.`,
    `${e('flag')} **Pick a gang below** to promote, demote, rename, strike, change its leader, add or remove members or disband it.`,
    admin ? `${e('sliders')} **Setup:** staff roles, the verified, leader and member roles, panels, tiers and strikes. **Server layout:** every faction channel in one go.` : null,
  ]);
  rows(card, [
    btn('gang:create', 'Create a gang', { style: ButtonStyle.Danger, emoji: 'plus' }),
    btn('gang:list:s', 'All gangs', { emoji: 'list' }),
    admin ? btn('fsetup:open', 'Setup', { emoji: 'sliders' }) : null,
    admin ? btn('flayout:preview', 'Server layout', { emoji: 'hash' }) : null,
  ]);
  const menu = gangSelect('gang:pick:s', 'Pick a gang to manage…');
  if (menu) card.select(menu).text(moreThan25());
  else card.text(`-# ${e('info')} No gangs yet.`);
  return card;
}

/**
 * The "add members" menu: after creating a gang, from Add members, and in an accepted application.
 * back: the custom ID of a Back button (none in the application ticket).
 */
export function pickerCard(gang, { note = null, title = null, back = null } = {}) {
  const room = roomIn(gang);
  const card = new Card().title(title ?? `Add members to ${gang.name}`, 'users', tierLine(gang));
  if (note) card.text(note);
  card.text(room
    ? `${e('plus')} Pick the people to add below (up to **${Math.min(room, 25)}** at once; ${tierOf(gang).name} allows ${capOf(gang)} members). The leader can add more later with \`/gang\`.`
    : `${e('warning')} **${clean(gang.name)}** is full at ${tierOf(gang).name}. Faction staff can promote them for more room.`);
  if (room) {
    const mode = back?.split(':')[3];
    card.select(new UserSelectMenuBuilder().setCustomId(`gang:add:${gang.id}${mode ? `:${mode}` : ''}`).setPlaceholder('Pick members to add…')
      .setMinValues(1).setMaxValues(Math.min(room, 25)));
  }
  if (back) card.buttons(btn(back, 'Back'));
  return card;
}

/** A menu of a gang's members (the leader left out) */
function memberMenu(guild, gang, customId, placeholder) {
  const ids = gang.members.filter((id) => id !== gang.leaderId).slice(0, 25);
  if (!ids.length) return null;
  return new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder(placeholder).addOptions(ids.map((id) => {
    const m = guild?.members?.cache?.get(id);
    const option = { label: trunc(m?.displayName ?? m?.user?.username ?? `Member ${id}`, 100), value: id };
    if (m?.user?.username) option.description = trunc(`@${m.user.username}`, 100);
    return option;
  }));
}

const resultNote = ({ added, skipped }) => [
  added.length ? `${e('check')} Added ${listUsers(added)}.` : null,
  ...skipped.map(([id, why]) => `${e('cross')} <@${id}>: ${why}`),
].filter(Boolean).join('\n') || null;

// ── Creating and changing gangs ───────────────────────────────
/**
 * Makes a gang: its role, its category with every channel, a voice channel (if on), and gives the leader their roles.
 * Throws a GangError (nothing made) when it can't. Returns { gang, warnings }.
 */
export async function createGang(guild, { name: rawName, leaderId, color = null, by = null, application = null, client = guild.client }) {
  const f = F();
  const { name, error } = cleanGangName(rawName);
  if (error) throw new GangError(error);
  if (gangByName(name)) throw new GangError(`There's already a gang called **${clean(name)}**.`);
  const leader = await fetchMember(guild, leaderId);
  if (!leader) throw new GangError('The leader has to be in this server.');
  if (leader.user?.bot) throw new GangError('A bot can\'t lead a gang.');
  const current = gangOf(leaderId);
  if (current) throw new GangError(`<@${leaderId}> is already in **${clean(current.name)}**. They have to leave it (or be removed) first.`);
  if (!guild.members.me?.permissions.has([P.ManageRoles, P.ManageChannels])) {
    throw new GangError('I need **Manage Roles** and **Manage Channels** to make the gang\'s role and channels.');
  }
  const need = 1 + GANG_CHANNELS.length + (f.voice ? 1 : 0);
  if (guild.channels.cache.size + need > MAX_CHANNELS) {
    throw new GangError(`A gang gets ${need} channels (its category included), and this server has ${guild.channels.cache.size} of the ${MAX_CHANNELS} Discord allows. Delete some channels first.`);
  }

  const reason = `Gang ${name} created by ${byName(by)}`;
  let role = null;
  let made;
  try {
    role = await guild.roles.create({
      name, permissions: [], mentionable: false, hoist: false, reason, ...(color != null ? { colors: { primaryColor: color } } : {}),
    });
    made = await makeGangChannels(guild, { name, roleId: role.id, reason });
  } catch (err) {
    await role?.delete?.('Gang creation failed').catch(() => null); // the channels made are deleted already
    throw new GangError(`I couldn't create it: ${String(err.message).replace(/\.$/, '')}.`);
  }

  f.counter += 1;
  const gang = {
    id: String(f.counter), guildId: guild.id, name, color, roleId: role.id, categoryId: made.categoryId, channels: made.channels, voiceId: made.voiceId,
    leaderId, members: [leaderId], level: 1, strikes: [], strikeCounter: 0, createdAt: Date.now(), createdBy: by?.id ?? null, application,
  };
  f.gangs[gang.id] = gang;
  save();

  const warnings = [];
  if (!(await giveRole(leader, role.id, reason))) warnings.push(`I couldn't give <@${leaderId}> the gang role. Move my role above it.`);
  const leaderRole = leaderRoleOf(guild);
  if (leaderRole && !(await giveRole(leader, leaderRole, reason))) warnings.push(`I couldn't give <@${leaderId}> <@&${leaderRole}>. Move my role above it.`);
  if (!leaderRole) warnings.push(`No **Gang Leader** role is set, so the leader only got the gang role. Pick one in \`/faction\` → **Setup**.`);
  const memberRole = memberRoleOf(guild);
  if (memberRole && !(await giveRole(leader, memberRole, reason))) warnings.push(`I couldn't give <@${leaderId}> <@&${memberRole}>. Move my role above it.`);
  await gangPost(client, gang, 'chat', { ...v2(welcomeCard(gang)), allowedMentions: { users: [leaderId] } });
  await leader.send?.(v2(new Card().title(`You lead ${gang.name}`, 'crown', guild.name).text([
    `${e('flag')} Faction staff made your gang. Your channels are in the **${clean(gang.name)}** category: start in ${channelOf(gang, 'chat')}${gang.voiceId ? `, and your voice channel is <#${gang.voiceId}>` : ''}.`,
    `${e('users')} Add your members with \`/gang\` → **Add members** (${tierOf(gang).name} allows ${capOf(gang)}).`,
    `${e('map')} Draw your gang's turf on the map with \`/gang\` → **Draw turf**.`,
  ]))).catch(() => null);

  flog('faction_gangs', logCard('faction_gangs', `Gang Created • ${gang.name}`, 'flag')
    .section([
      `${e('crown')} **Leader:** ${userLine(leader.user)}`,
      `${e('staff')} **Created by:** ${by ? userLine(by) : '*unknown*'}${application ? ` • from gang application #${application}` : ''}`,
      `${e('chat')} **Channels:** ${gangChannelList(gang).map((c) => `<#${c.id}>`).join(' ')}${gang.voiceId ? ` • ${e('voice')} <#${gang.voiceId}>` : ''} • ${e('tag')} <@&${gang.roleId}>`,
      `${e('levelup')} **${tierOf(gang).name}:** up to ${capOf(gang)} members`,
    ], { thumbnail: avatar(leader.user) }));
  return { gang, warnings };
}

/** Adds people to a gang (up to its tier's limit). Returns { added: [ids], skipped: [[id, why]] }. */
export async function addMembers(guild, gang, ids, { by = null } = {}) {
  const added = [];
  const skipped = [];
  for (const id of [...new Set(ids)]) {
    if (gang.members.includes(id)) {
      skipped.push([id, 'already in the gang']);
      continue;
    }
    const other = gangOf(id);
    if (other) {
      skipped.push([id, `already in ${clean(other.name)}`]);
      continue;
    }
    if (roomIn(gang) <= 0) {
      skipped.push([id, `the gang is full (${capOf(gang)} at ${tierOf(gang).name})`]);
      continue;
    }
    const member = await fetchMember(guild, id);
    if (!member) {
      skipped.push([id, 'not in this server']);
      continue;
    }
    if (member.user?.bot) {
      skipped.push([id, 'bots can\'t join gangs']);
      continue;
    }
    if (gang.roleId && !(await giveRole(member, gang.roleId, `Added to ${gang.name} by ${byName(by)}`))) {
      skipped.push([id, 'I couldn\'t give them the gang role (move my role above it)']);
      continue;
    }
    const memberRole = memberRoleOf(guild);
    if (memberRole) await giveRole(member, memberRole, `Added to ${gang.name} by ${byName(by)}`);
    gang.members.push(id);
    added.push(id);
    await member.send?.(v2(new Card().title(`You're in ${gang.name}`, 'flag', guild.name).text([
      `${e('users')} ${by ? `<@${by.id}>` : 'Faction staff'} added you to **${clean(gang.name)}**.`,
      gangHome(gang) ? `${e('chat')} Your gang's channels: ${gangHome(gang)}. Log your interactions in ${channelOf(gang, 'interactions')}.` : null,
    ]))).catch(() => null);
  }
  if (added.length) {
    save();
    flog('faction_members', logCard('faction_members', `${added.length === 1 ? 'Member' : `${added.length} Members`} Added • ${gang.name}`, 'plus').text([
      `${e('users')} **Added:** ${listUsers(added)}`,
      `${e('staff')} **By:** ${by ? userLine(by) : '*unknown*'}`,
      `${e('flag')} **${clean(gang.name)}:** ${tierLine(gang)}`,
      skipped.length ? `${e('cross')} **Not added:** ${skipped.map(([id, why]) => `<@${id}> (${why})`).join(', ')}` : null,
    ]));
  }
  return { added, skipped };
}

/** Takes someone out of a gang (why: what happened, for the faction log). Leaders lose the leader role too. */
export async function removeMember(guild, gang, userId, { by = null, why = 'removed', reason = null } = {}) {
  if (!gang.members.includes(userId)) return false;
  gang.members = gang.members.filter((x) => x !== userId);
  const wasLeader = gang.leaderId === userId;
  if (wasLeader) gang.leaderId = null;
  save();
  const member = await fetchMember(guild, userId);
  const auditReason = `${why === 'left' ? 'Left' : 'Removed from'} ${gang.name}${by ? ` by ${byName(by)}` : ''}`;
  if (member && gang.roleId && member.roles.cache.has(gang.roleId)) await takeRole(member, gang.roleId, auditReason);
  const leaderRole = leaderRoleOf(guild);
  if (member && wasLeader && leaderRole) await takeRole(member, leaderRole, auditReason);
  const memberRole = memberRoleOf(guild);
  if (member && memberRole && member.roles.cache.has(memberRole)) await takeRole(member, memberRole, auditReason);
  flog('faction_members', logCard('faction_members', `Member ${why === 'left' ? 'Left' : 'Removed'} • ${gang.name}`, why === 'removed' ? 'minus' : 'leave').text([
    `${e('staff')} **Member:** ${member ? userLine(member.user) : `<@${userId}>`}`,
    by ? `${e('crown')} **By:** ${userLine(by)}` : null,
    why === 'server' ? `${e('leave')} They left the server.` : why === 'role' ? `${e('tag')} Their gang role was taken away by hand.` : null,
    reason ? `${e('file')} **Reason:** ${clean(reason)}` : null,
    `${e('flag')} **${clean(gang.name)}:** ${tierLine(gang)}`,
    wasLeader ? `${e('warning')} **They were the leader.** ${clean(gang.name)} has no leader now: pick one in \`/faction\` → the gang → **New leader**.` : null,
  ]));
  return true;
}

/** Makes someone the gang's leader (they join the gang if they aren't in it). Returns the previous leader's ID. */
export async function setLeader(guild, gang, userId, { by = null } = {}) {
  if (gang.leaderId === userId) throw new GangError(`<@${userId}> already leads **${clean(gang.name)}**.`);
  const member = await fetchMember(guild, userId);
  if (!member) throw new GangError('The new leader has to be in this server.');
  if (member.user?.bot) throw new GangError('A bot can\'t lead a gang.');
  const other = gangOf(userId);
  if (other && other.id !== gang.id) throw new GangError(`<@${userId}> is in **${clean(other.name)}**. They have to leave it first.`);
  const reason = `New leader of ${gang.name}, set by ${byName(by)}`;
  if (!gang.members.includes(userId)) {
    if (roomIn(gang) <= 0) throw new GangError(`**${clean(gang.name)}** is full, so <@${userId}> can't join it. Promote the gang or remove someone first.`);
    gang.members.push(userId);
    if (gang.roleId) await giveRole(member, gang.roleId, reason);
    if (memberRoleOf(guild)) await giveRole(member, memberRoleOf(guild), reason);
  }
  const oldId = gang.leaderId;
  gang.leaderId = userId;
  save();
  const leaderRole = leaderRoleOf(guild);
  if (leaderRole) {
    const old = oldId ? await fetchMember(guild, oldId) : null;
    if (old) await takeRole(old, leaderRole, reason);
    await giveRole(member, leaderRole, reason);
  }
  flog('faction_gangs', logCard('faction_gangs', `New Leader • ${gang.name}`, 'crown').text([
    `${e('crown')} **Leader:** ${userLine(member.user)}${oldId ? ` (was <@${oldId}>)` : ''}`,
    `${e('staff')} **By:** ${by ? userLine(by) : '*unknown*'}`,
  ]));
  return oldId;
}

/** Moves a gang up (+1) or down (-1) a tier. Returns { before, after } or null when it's already at the top/bottom. */
export async function changeTier(gang, delta, { by = null, reason = null } = {}) {
  const next = gang.level + delta;
  if (next < 1 || next > levels().length) return null;
  const before = tierOf(gang);
  gang.level = next;
  save();
  const after = tierOf(gang);
  const up = delta > 0;
  const over = !up && gang.members.length > after.cap;
  flog('faction_gangs', logCard('faction_gangs', `Gang ${up ? 'Promoted' : 'Demoted'} • ${gang.name}`, up ? 'levelup' : 'leveldown').text([
    `${e('flag')} ${before.name} ${e('arrow')} **${after.name}** • up to ${after.cap} members (has ${gang.members.length})`,
    `${e('staff')} **By:** ${by ? userLine(by) : '*unknown*'}`,
    reason ? `${e('file')} **Reason:** ${clean(reason)}` : null,
    over ? `${e('warning')} More members than ${after.name} allows. Nobody is removed, but no one can be added until they're under ${after.cap}.` : null,
  ]));
  return { before, after };
}

export async function renameGang(guild, gang, rawName, { by = null } = {}) {
  const { name, error } = cleanGangName(rawName);
  if (error) throw new GangError(error);
  const taken = gangByName(name);
  if (taken && taken.id !== gang.id) throw new GangError(`There's already a gang called **${clean(name)}**.`);
  const old = gang.name;
  const reason = `Gang ${old} renamed to ${name} by ${byName(by)}`;
  const failed = [];
  const role = gang.roleId ? guild.roles.cache.get(gang.roleId) : null;
  if (role && !(await role.setName(name, reason).then(() => true, () => false))) failed.push('the role');
  for (const [id, newName, what] of [
    [gang.categoryId, name, 'the category'], [gang.forumId, slug(name), 'the forum'],
    [gang.voiceId, gang.categoryId ? voiceName(name) : name, 'the voice channel'],
  ]) {
    if (!id) continue;
    const ch = guild.channels.cache.get(id) ?? await guild.channels.fetch(id).catch(() => null);
    if (ch && !(await ch.setName(newName, reason).then(() => true, () => false))) failed.push(what);
  }
  gang.name = name;
  save();
  if (blocksOf(gang).length) queueLiveMap(); // the live map shows the new name
  flog('faction_gangs', logCard('faction_gangs', `Gang Renamed • ${name}`, 'pencil').text([
    `${e('pencil')} **${clean(old)}** ${e('arrow')} **${clean(name)}**`,
    `${e('staff')} **By:** ${by ? userLine(by) : '*unknown*'}`,
    failed.length ? `${e('warning')} I couldn't rename ${failed.join(' and ')}.` : null,
  ]));
  return { old, failed };
}

/** Deletes a gang: its role, its channels, category and voice channel (an old forum too). The posts in the strikes channel stay. */
export async function disbandGang(guild, gang, { by = null, reason = null } = {}) {
  const why = `Gang ${gang.name} disbanded by ${byName(by)}`;
  delete F().gangs[gang.id];
  save();
  gangGone(gang); // its blocks are free again: off the live map
  const leaderRole = leaderRoleOf(guild);
  const leader = gang.leaderId ? await fetchMember(guild, gang.leaderId) : null;
  if (leader && leaderRole) await takeRole(leader, leaderRole, why);
  const memberRole = memberRoleOf(guild);
  if (memberRole) {
    for (const id of gang.members) {
      const m = await fetchMember(guild, id);
      if (m?.roles?.cache?.has(memberRole)) await takeRole(m, memberRole, why);
    }
  }
  // the channels first, then their category (deleting a category leaves its channels behind)
  for (const id of [...Object.values(gang.channels ?? {}), gang.voiceId, gang.forumId, gang.oldForumId, gang.categoryId]) {
    if (!id) continue;
    const ch = guild.channels.cache.get(id) ?? await guild.channels.fetch(id).catch(() => null);
    await ch?.delete?.(why).catch(() => null);
  }
  if (gang.roleId) await guild.roles.cache.get(gang.roleId)?.delete?.(why).catch(() => null);
  await leader?.send?.(v2(new Card(Red.dark).title(`${gang.name} was disbanded`, 'trash', guild.name).text([
    `${e('staff')} Faction staff disbanded your gang.`,
    reason ? `${e('file')} **Reason:** ${clean(reason)}` : null,
  ]))).catch(() => null);
  flog('faction_gangs', logCard('faction_gangs', `Gang Disbanded • ${gang.name}`, 'trash').text([
    `${e('staff')} **By:** ${by ? userLine(by) : '*unknown*'}`,
    reason ? `${e('file')} **Reason:** ${clean(reason)}` : null,
    `${e('crown')} **Leader:** ${gang.leaderId ? `<@${gang.leaderId}>` : '*none*'}`,
    `${e('users')} **Members (${gang.members.length}):** ${gang.members.map((id) => `<@${id}>`).join(' ') || '*none*'}`,
    `${e('flag')} Was ${tierOf(gang).name} with ${activeStrikes(gang).length} active strike(s), made ${ts(gang.createdAt, 'D')}`,
    blocksOf(gang).length ? `${e('map')} Its ${blocksOf(gang).length} block(s) are free again.` : null,
  ]));
}

// ── Commands: one panel each ──────────────────────────────────
const gangOption = (o, desc) => o.setName('gang').setDescription(desc).setAutocomplete(true).setMaxLength(100);

export const commands = [
  new SlashCommandBuilder()
    .setName('gang')
    .setDescription('Your gang: members, strikes, adding and removing people, leaving, and every gang')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((o) => gangOption(o, 'Look at another gang (start typing)')),
  new SlashCommandBuilder()
    .setName('faction')
    .setDescription('Faction staff: create and manage gangs, strikes, the setup and the server layout')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((o) => gangOption(o, 'Go straight to a gang (start typing)')),
];

export const onAutocomplete = {
  gang: (i) => i.respond(gangChoices(i.options.getFocused())),
  faction: (i) => i.respond(gangChoices(i.options.getFocused())),
};

const unknownGang = (i) => reply(i, 'error', 'Unknown gang', 'Pick a gang from the list that shows up while you type.');
const staffOnly = (i) => reply(i, 'error', 'Faction staff only', 'Only faction staff can do that.');
const leadersOnly = (i, gang) => reply(i, 'error', 'Leaders only', `Only the leader of **${clean(gang.name)}** or faction staff can do that.`);

export const onCommand = {
  gang: (i) => {
    const picked = i.options.getString('gang');
    if (!picked) return i.reply(v2(homeCard(i.member), { ephemeral: true }));
    const gang = findGang(picked);
    if (!gang) return unknownGang(i);
    return i.reply(v2(gangCard(gang, { viewer: i.member }), { ephemeral: true }));
  },
  faction: (i) => {
    if (!isFactionStaff(i.member)) return staffOnly(i);
    const picked = i.options.getString('gang');
    if (!picked) return i.reply(v2(staffCard(i.member), { ephemeral: true }));
    const gang = findGang(picked);
    if (!gang) return unknownGang(i);
    return i.reply(v2(gangCard(gang, { viewer: i.member, mode: 's' }), { ephemeral: true }));
  },
};

// ── Forms ─────────────────────────────────────────────────────
const textBox = (id, { style = TextInputStyle.Short, required = true, min = 0, max = 100, value = null, placeholder = null } = {}) => {
  const input = new TextInputBuilder().setCustomId(id).setStyle(style).setRequired(required).setMaxLength(max);
  if (min) input.setMinLength(min);
  if (value) input.setValue(String(value).slice(0, max));
  if (placeholder) input.setPlaceholder(placeholder);
  return input;
};

function createForm() {
  return new ModalBuilder().setCustomId('gang:createform').setTitle('Create a gang').addLabelComponents(
    new LabelBuilder().setLabel('The gang\'s name').setDescription('Its role, category and voice channel get this name')
      .setTextInputComponent(textBox('name', { min: 2, max: 32 })),
    new LabelBuilder().setLabel('The leader').setDescription('They get the gang role and the leader role')
      .setUserSelectMenuComponent(new UserSelectMenuBuilder().setCustomId('leader').setMinValues(1).setMaxValues(1)),
    new LabelBuilder().setLabel('Role colour (optional)').setDescription('A hex code, like #ff2d2d')
      .setTextInputComponent(textBox('color', { required: false, max: 7, placeholder: '#ff2d2d' })),
  );
}
const renameForm = (gang) => new ModalBuilder().setCustomId(`gang:renameform:${gang.id}`).setTitle(trunc(`Rename ${gang.name}`, 45)).addLabelComponents(
  new LabelBuilder().setLabel('The new name').setDescription('The role, category and voice channel are renamed too')
    .setTextInputComponent(textBox('name', { min: 2, max: 32, value: gang.name })),
);
const strikeForm = (gang) => new ModalBuilder().setCustomId(`gang:strikeform:${gang.id}`).setTitle(trunc(`Strike ${gang.name}`, 45)).addLabelComponents(
  new LabelBuilder().setLabel('What did they do?').setDescription('The gang and everyone in the strikes channel see this')
    .setTextInputComponent(textBox('reason', { style: TextInputStyle.Paragraph, max: 500 })),
  new LabelBuilder().setLabel('Evidence (clip or screenshot links)')
    .setTextInputComponent(textBox('evidence', { required: false, max: 500 })),
);
const unstrikeForm = (gang, n) => new ModalBuilder().setCustomId(`gang:unstrikeform:${gang.id}:${n}`).setTitle(trunc(`Take back strike #${n}`, 45)).addLabelComponents(
  new LabelBuilder().setLabel('Why is it taken back? (optional)').setDescription('The gang sees this in their Strike post')
    .setTextInputComponent(textBox('reason', { required: false, max: 300 })),
);
const disbandForm = (gang) => new ModalBuilder().setCustomId(`gang:disbandform:${gang.id}`).setTitle(trunc(`Disband ${gang.name}?`, 45)).addLabelComponents(
  new LabelBuilder().setLabel('Why? (optional, sent to the leader)')
    .setDescription(trunc(`Deletes its role and every channel${gang.voiceId ? ' (voice too)' : ''}. Can't be undone. Close this to keep it.`, 100))
    .setTextInputComponent(textBox('reason', { required: false, max: 300 })),
);

/** The user picked in a form's user menu */
function pickedUser(i, id) {
  try {
    return i.fields.getSelectedUsers?.(id)?.first?.() ?? null;
  } catch {
    return null;
  }
}

// ── Buttons, menus and forms ──────────────────────────────────
// The panels are only the user's (ephemeral): each step replaces the panel. A button on a message everyone sees (the
// member menu in an accepted application) updates that message.
const fromEphemeral = (i) => !!i.message?.flags?.has?.(MessageFlags.Ephemeral);
const show = (i, card) => (fromEphemeral(i) ? i.update(v2(card)) : i.reply(v2(card, { ephemeral: true })));
const busy = (i) => (fromEphemeral(i) || (i.isButton?.() || i.isAnySelectMenu?.()) ? i.deferUpdate() : i.deferReply({ flags: MessageFlags.Ephemeral }));
const strikeNote = (gang, res) => [
  `${e('warning')} **Strike #${res.strike.n} given.** ${clean(gang.name)} has **${res.count}/${res.limit}** active strikes${res.count >= res.limit ? ': that\'s the limit' : ''}.`,
  res.where.length ? `-# Posted in ${res.where.join(' and ')}.` : `-# ${e('warning')} No strikes channel is set and the gang's own strikes channel is gone, so it's only saved and logged. Pick a strikes channel in **Setup**.`,
].join('\n');

/** Runs a change that may throw a GangError: the panel shows the message instead */
async function attempt(fn, onError) {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof GangError)) throw err;
    return onError(`${e('warning')} ${err.message}`);
  }
}

async function createSubmit(i, client) {
  if (!isFactionStaff(i.member)) return staffOnly(i);
  const color = parseColor(field(i, 'color'));
  if (color === undefined) return show(i, staffCard(i.member, `${e('warning')} **That's not a colour.** Give the colour as a hex code, like \`#ff2d2d\`.`));
  const leader = pickedUser(i, 'leader');
  if (!leader) return show(i, staffCard(i.member, `${e('warning')} Pick the gang's leader in the form.`));
  await busy(i);
  return attempt(async () => {
    const { gang, warnings } = await createGang(i.guild, {
      name: field(i, 'name'), leaderId: leader.id, color, by: i.user, client,
    });
    return i.editReply(v2(pickerCard(gang, {
      title: `${gang.name} is ready`,
      back: `gang:view:${gang.id}:s`,
      note: [
        `${e('crown')} **Leader:** <@${leader.id}> • ${e('tag')} <@&${gang.roleId}>`,
        `${e('chat')} **Channels:** ${gangChannelList(gang).map((c) => `<#${c.id}>`).join(' ')}${gang.voiceId ? ` • ${e('voice')} <#${gang.voiceId}>` : ''}`,
        ...warnings.map((w) => `${e('warning')} ${w}`),
      ].join('\n'),
    })));
  }, (msg) => i.editReply(v2(staffCard(i.member, `**Not created.** ${msg}`))));
}

async function onGangComponent(i, client, [what, id, extra]) {
  const staff = isFactionStaff(i.member);
  // screens that aren't about one gang (id is the mode here: 'm' from /gang, 's' from /faction)
  switch (what) {
    case 'home':
      return i.update(v2(homeCard(i.member)));
    case 'staff':
      return staff ? i.update(v2(staffCard(i.member))) : staffOnly(i);
    case 'list':
      return id === 's' && !staff ? staffOnly(i) : i.update(v2(listCard(id === 's' ? 's' : 'm')));
    case 'pick': {
      const gang = findGang(i.values?.[0]);
      if (!gang) return i.update(v2(notice('error', 'Gang not found', 'That gang doesn\'t exist any more.')));
      if (id === 's' && !staff) return staffOnly(i);
      return i.update(v2(gangCard(gang, { viewer: i.member, mode: id === 's' ? 's' : 'm' })));
    }
    case 'create':
      return staff ? i.showModal(createForm()) : staffOnly(i);
    case 'createform':
      return createSubmit(i, client);
    case 'keep': // the old disband question
      return i.update(v2(notice('info', 'Kept', 'Nothing was deleted.')));
    default:
      break;
  }

  const gang = findGang(id);
  if (!gang) return show(i, notice('error', 'Gang not found', 'That gang doesn\'t exist any more.'));
  const mode = extra === 's' ? 's' : 'm';
  const leads = gang.leaderId === i.user.id;
  const card = (note, m = mode) => gangCard(gang, { viewer: i.member, mode: m, note });
  const staffView = (note) => card(note, 's');

  switch (what) {
    case 'view':
      return mode === 's' && !staff ? staffOnly(i) : i.update(v2(card()));
    case 'strikes':
      return i.update(v2(strikesCard(gang).buttons(backTo(gang, mode))));

    // ── leaders (their own gang) and faction staff ──
    case 'picker':
      if (!staff && !leads) return leadersOnly(i, gang);
      return i.update(v2(pickerCard(gang, { back: `gang:view:${gang.id}:${mode}` })));
    case 'add': { // the member menu (extra: the panel it's on; none in an application ticket)
      if (!staff && !leads) return leadersOnly(i, gang);
      await i.deferUpdate();
      const res = await addMembers(i.guild, gang, i.values ?? [], { by: i.user });
      return i.editReply(v2(pickerCard(gang, { note: resultNote(res), back: extra ? `gang:view:${gang.id}:${mode}` : null })));
    }
    case 'kickmenu': {
      if (!staff && !leads) return leadersOnly(i, gang);
      const menu = memberMenu(i.guild, gang, `gang:kick:${gang.id}:${mode}`, 'Pick who to remove…');
      const c = new Card().title(`Remove a member from ${gang.name}`, 'minus', tierLine(gang));
      c.text(menu
        ? `${e('info')} They lose the gang role${memberRoleOf(i.guild) ? ` and <@&${memberRoleOf(i.guild)}>` : ''}.`
        : `${e('info')} There's nobody to remove: it's just the leader.`);
      if (menu) c.select(menu);
      return i.update(v2(c.buttons(backTo(gang, mode))));
    }
    case 'kick': {
      if (!staff && !leads) return leadersOnly(i, gang);
      const userId = i.values?.[0];
      if (!userId || !gang.members.includes(userId)) return i.update(v2(card(`${e('warning')} <@${userId}> isn't in **${clean(gang.name)}** any more.`)));
      if (userId === gang.leaderId) return i.update(v2(card(`${e('warning')} That's the leader: ${leads ? 'hand the gang over first' : 'pick a new leader first'}.`)));
      await i.deferUpdate();
      await removeMember(i.guild, gang, userId, { by: i.user });
      return i.editReply(v2(card(`${e('check')} <@${userId}> is no longer in **${clean(gang.name)}**.`)));
    }

    // ── the leader ──
    case 'handmenu': {
      if (!leads) return reply(i, 'error', 'Leaders only', 'Only the gang\'s leader can hand it over.');
      const menu = memberMenu(i.guild, gang, `gang:hand:${gang.id}`, 'Pick the new leader…');
      const c = new Card().title(`Hand ${gang.name} over`, 'crown', tierLine(gang));
      c.text(menu
        ? `${e('crown')} The new leader runs the gang${leaderRoleOf(i.guild) ? ` and gets <@&${leaderRoleOf(i.guild)}>` : ''}. You stay a member.`
        : `${e('info')} Add someone to the gang first: you can only hand it to a member.`);
      if (menu) c.select(menu);
      return i.update(v2(c.buttons(backTo(gang, 'm'))));
    }
    case 'hand': {
      if (!leads) return reply(i, 'error', 'Leaders only', 'Only the gang\'s leader can hand it over.');
      const userId = i.values?.[0];
      if (!userId || !gang.members.includes(userId)) return i.update(v2(card(`${e('warning')} <@${userId}> has to be in **${clean(gang.name)}** first.`)));
      await i.deferUpdate();
      return attempt(async () => {
        await setLeader(i.guild, gang, userId, { by: i.user });
        return i.editReply(v2(card(`${e('crown')} <@${userId}> leads **${clean(gang.name)}** now. You're still a member.`)));
      }, (msg) => i.editReply(v2(card(msg))));
    }

    // ── members ──
    case 'leave': {
      if (!gang.members.includes(i.user.id)) return i.update(v2(card(`${e('info')} You're not in **${clean(gang.name)}**.`)));
      if (leads) return i.update(v2(card(`${e('warning')} You lead **${clean(gang.name)}**. Hand it to another member first, or ask faction staff to disband it.`)));
      return i.update(v2(new Card(Red.dark).title(`Leave ${gang.name}?`, 'leave').text(
        `You lose the gang role and can't see their channels any more. ${gang.leaderId ? `<@${gang.leaderId}>` : 'The leader'} can add you back.`,
      ).buttons(
        btn(`gang:leaveyes:${gang.id}`, 'Leave', { style: ButtonStyle.Danger, emoji: 'leave' }),
        btn(`gang:view:${gang.id}:m`, 'Stay', { emoji: 'cross' }),
      )));
    }
    case 'leaveyes': {
      if (!gang.members.includes(i.user.id)) return i.update(v2(card(`${e('info')} You're not in **${clean(gang.name)}**.`)));
      if (leads) return i.update(v2(card(`${e('warning')} You lead **${clean(gang.name)}**. Hand it to another member first.`)));
      await i.deferUpdate();
      await removeMember(i.guild, gang, i.user.id, { why: 'left' });
      return i.editReply(v2(notice('ok', `You left ${gang.name}`, 'You\'re no longer in a gang.').buttons(btn('gang:list:m', 'All gangs', { emoji: 'list' }))));
    }

    // ── faction staff ──
    default:
      break;
  }
  if (!staff) return staffOnly(i);
  switch (what) {
    case 'promote':
    case 'demote': {
      const up = what === 'promote';
      await i.deferUpdate();
      const res = await changeTier(gang, up ? 1 : -1, { by: i.user });
      return i.editReply(v2(staffView(res
        ? [
          `${e(up ? 'levelup' : 'leveldown')} ${res.before.name} ${e('arrow')} **${res.after.name}** (up to ${res.after.cap} members).`,
          gang.members.length > res.after.cap ? `${e('warning')} It has ${gang.members.length} members, more than that. Nobody is removed, but no one can be added until it's under ${res.after.cap}.` : null,
        ].filter(Boolean).join('\n')
        : `${e('info')} **${clean(gang.name)}** is already at the ${up ? 'highest' : 'lowest'} tier.`)));
    }
    case 'leadermenu':
      return i.update(v2(new Card().title(`New leader for ${gang.name}`, 'crown', gang.leaderId ? 'The leader now stays a member' : 'It has no leader right now').text(
        `${e('info')} Pick anyone in the server. If they aren't in the gang yet they join it${roomIn(gang) ? '' : ' (it\'s full, so pick a member)'}.`,
      ).select(new UserSelectMenuBuilder().setCustomId(`gang:leader:${gang.id}`).setPlaceholder('Pick the new leader…').setMinValues(1).setMaxValues(1))
        .buttons(backTo(gang, 's'))));
    case 'leader': {
      const userId = i.values?.[0];
      if (!userId) return i.update(v2(staffView()));
      await i.deferUpdate();
      return attempt(async () => {
        const oldId = await setLeader(i.guild, gang, userId, { by: i.user });
        return i.editReply(v2(staffView(`${e('crown')} <@${userId}> leads **${clean(gang.name)}** now${oldId ? ` (instead of <@${oldId}>, who stays a member)` : ''}.`)));
      }, (msg) => i.editReply(v2(staffView(msg))));
    }
    case 'rename':
      return i.showModal(renameForm(gang));
    case 'renameform': {
      await busy(i);
      return attempt(async () => {
        const { old, failed } = await renameGang(i.guild, gang, field(i, 'name'), { by: i.user });
        return i.editReply(v2(staffView([
          `${e('pencil')} **${clean(old)}** is now **${clean(gang.name)}**.`,
          failed.length ? `${e('warning')} I couldn't rename ${failed.join(' and ')}: check my permissions.` : null,
        ].filter(Boolean).join('\n'))));
      }, (msg) => i.editReply(v2(staffView(msg))));
    }
    case 'strike':
      return i.showModal(strikeForm(gang));
    case 'strikeform': {
      const reason = field(i, 'reason');
      if (!reason) return show(i, staffView(`${e('warning')} Say what the strike is for.`));
      await busy(i);
      const res = await giveStrike(i.guild, gang, { reason, evidence: field(i, 'evidence'), by: i.user, client });
      return i.editReply(v2(staffView(strikeNote(gang, res))));
    }
    case 'unstrikemenu': {
      const active = activeStrikes(gang).slice(-25);
      const c = new Card().title(`Take a strike back from ${gang.name}`, 'check', strikeLine(gang));
      c.text(active.length ? `${e('info')} Pick the strike. You can say why next: the gang sees it.` : `${e('check')} **${clean(gang.name)}** has no active strikes.`);
      if (active.length) {
        c.select(new StringSelectMenuBuilder().setCustomId(`gang:unstrike:${gang.id}`).setPlaceholder('Pick the strike…').addOptions(active.map((s) => ({
          label: `Strike #${s.n}`, value: String(s.n), description: trunc(s.reason, 100),
        }))));
      }
      return i.update(v2(c.buttons(backTo(gang, 's'))));
    }
    case 'unstrike':
      return i.showModal(unstrikeForm(gang, Number(i.values?.[0])));
    case 'unstrikeform': {
      const n = Number(extra);
      await busy(i);
      const res = await removeStrike(i.guild, gang, n, { by: i.user, reason: field(i, 'reason'), client });
      return i.editReply(v2(staffView(res.error
        ? `${e('warning')} ${res.error}`
        : `${e('check')} **Strike #${n} taken back.** ${clean(gang.name)} has ${activeStrikes(gang).length}/${F().strikeLimit} active strikes now. Both strike posts show it.`)));
    }
    case 'disband':
      return i.showModal(disbandForm(gang));
    case 'disbandform':
    case 'disbandyes': { // disbandyes: the old question's button
      await busy(i);
      await disbandGang(i.guild, gang, { by: i.user, reason: what === 'disbandform' ? field(i, 'reason') : null });
      return i.editReply(v2(staffCard(i.member, `${e('trash')} **${clean(gang.name)}** is disbanded: its role and channels are deleted. It's in the faction logs.`)));
    }
    default:
      return null;
  }
}

export const onComponent = { gang: onGangComponent };

// ── Gangs made with a forum: their own channels instead ───────
/**
 * A gang made before gangs had channels (a forum with a post for each, its voice channel next to it) gets its own
 * category and channels like a new gang, and its voice channel moves in. Its old forum is left as it is: the bot
 * remembers it (oldForumId), and Disband deletes it with the rest. Returns true when it made them.
 */
export async function giveChannels(guild, gang, client = guild.client) {
  // made before channels: it has a forum (or its posts), or never had channels at all (its forum was deleted by hand).
  // A gang made with channels always has gang.channels, even when they were all deleted by hand: those aren't made again.
  const old = gang.channels === undefined || !!gang.forumId || Object.keys(gang.posts ?? {}).length > 0;
  if (!old || gang.categoryId || Object.keys(gang.channels ?? {}).length || !gang.roleId) return false;
  const found = gang.voiceId ? guild.channels.cache.get(gang.voiceId) ?? await guild.channels.fetch(gang.voiceId).catch(() => null) : null;
  const keepVoice = found?.type === ChannelType.GuildVoice ? found : null;
  const need = 1 + GANG_CHANNELS.length + (!keepVoice && F().voice ? 1 : 0);
  if (guild.channels.cache.size + need > MAX_CHANNELS) {
    console.warn(`[faction-bot] No room for ${gang.name}'s channels: ${guild.channels.cache.size} of Discord's ${MAX_CHANNELS} channels are used`);
    return false;
  }
  const made = await makeGangChannels(guild, {
    name: gang.name, roleId: gang.roleId, reason: `Gang ${gang.name}: its own channels instead of the forum`, keepVoice,
  });
  const forumId = gang.forumId ?? null;
  Object.assign(gang, { categoryId: made.categoryId, channels: made.channels, voiceId: made.voiceId });
  if (forumId) gang.oldForumId = forumId;
  delete gang.forumId;
  delete gang.posts;
  save();
  await gangPost(client, gang, 'chat', {
    ...v2(welcomeCard(gang).text(`-# ${e('info')} Your gang has its own channels now, instead of the forum.`)),
    allowedMentions: { parse: [] },
  });
  flog('faction_setup', logCard('faction_setup', `Gang Channels Made • ${gang.name}`, 'hash').text([
    `${e('chat')} **${clean(gang.name)}** has its own category and channels now: ${gangChannelList(gang).map((c) => `<#${c.id}>`).join(' ')}${gang.voiceId ? ` • ${e('voice')} <#${gang.voiceId}>` : ''}`,
    forumId ? `${e('info')} Its old forum <#${forumId}> is still there, as it was. Delete it by hand when nobody needs it (Disband deletes it too).` : null,
  ]));
  return true;
}

// ── Keeping the rosters right when things change by hand ──────
const gangsIn = (guildId) => allGangs().filter((g) => !g.guildId || g.guildId === guildId);

/**
 * On startup: gangs made with a forum get their own channels, and every member is loaded, so a gang role taken away
 * by hand is noticed (Discord only says what changed for members the bot knows)
 */
export async function ready(client) {
  for (const gang of allGangs()) {
    const guild = gang.guildId ? client.guilds?.cache?.get(gang.guildId) : null;
    if (!guild?.channels?.create) continue;
    await inFaction(() => giveChannels(guild, gang, client))
      .then((made) => { if (made) console.log(`[faction-bot] ${gang.name} has its own channels now (instead of the forum)`); })
      .catch((err) => console.warn(`[faction-bot] Could not make ${gang.name}'s channels: ${err.message}`));
  }
  if (!hasMembersIntent(client)) return; // Discord only sends the member list with Server Members Intent
  for (const guild of client.guilds.cache.values()) await guild.members.fetch().catch(() => null);
}

export function register(client) {
  // someone in a gang left the server
  client.on(Events.GuildMemberRemove, factionHandler('member left', async (member) => {
    const gang = gangsIn(member.guild.id).find((g) => g.members.includes(member.id));
    if (gang) await removeMember(member.guild, gang, member.id, { why: 'server' });
  }));
  // a gang role given or taken away by hand (not by the bot)
  client.on(Events.GuildMemberUpdate, factionHandler('member roles', async (before, after) => {
    if (before.partial || !before.roles?.cache) return;
    for (const gang of gangsIn(after.guild.id)) {
      if (!gang.roleId) continue;
      const had = before.roles.cache.has(gang.roleId);
      const has = after.roles.cache.has(gang.roleId);
      if (had === has) continue;
      const key = `${after.id}:${gang.roleId}`;
      if (ourRoleChanges.get(key)?.add === has) { // the bot's own change
        ourRoleChanges.delete(key);
        continue;
      }
      if (had && !has && gang.members.includes(after.id)) {
        await removeMember(after.guild, gang, after.id, { why: 'role' }); // a leader leaves the gang leaderless (logged)
      } else if (!had && has && !gang.members.includes(after.id)) {
        const other = gangOf(after.id);
        if (other) {
          flog('faction_members', logCard('faction_members', `Two Gang Roles • ${after.user?.username ?? after.id}`, 'warning').text(
            `${e('warning')} <@${after.id}> was given the **${clean(gang.name)}** role by hand, but they're in **${clean(other.name)}**. Remove them from it first (\`/faction\` → the gang → **Remove a member**), then add them.`,
          ));
          continue;
        }
        gang.members.push(after.id);
        save();
        flog('faction_members', logCard('faction_members', `Member Added By Hand • ${gang.name}`, 'plus').text([
          `${e('users')} <@${after.id}> got the **${clean(gang.name)}** role by hand, so they're on the roster now.`,
          `${e('flag')} ${tierLine(gang)}${gang.members.length > capOf(gang) ? ` • ${e('warning')} over the limit` : ''}`,
        ]));
      }
    }
  }));
  // a gang's channel or role deleted by hand (the bot's own deletes happen after the gang is gone, so they aren't seen)
  client.on(Events.ChannelDelete, factionHandler('channel deleted', async (channel) => {
    for (const gang of allGangs()) {
      const key = Object.keys(gang.channels ?? {}).find((k) => gang.channels[k] === channel.id);
      let what = null;
      if (key) {
        delete gang.channels[key];
        what = ['Channel', `${GANG_CHANNELS.find((c) => c.key === key)?.label ?? key} channel`];
      } else if (gang.categoryId === channel.id) {
        gang.categoryId = null;
        what = ['Category', 'category'];
      } else if (gang.voiceId === channel.id) {
        gang.voiceId = null;
        what = ['Voice Channel', 'voice channel'];
      } else if (gang.forumId === channel.id) {
        gang.forumId = null;
        gang.posts = {};
        what = ['Forum', 'forum'];
      } else if (gang.oldForumId === channel.id) {
        gang.oldForumId = null; // the forum it had before its channels: nothing to tell
        save();
        continue;
      }
      if (!what) continue;
      save();
      flog('faction_setup', logCard('faction_setup', `Gang ${what[0]} Deleted • ${gang.name}`, 'warning').text(
        `${e('warning')} **${clean(gang.name)}**'s ${what[1]} \`${clean(channel.name)}\` was deleted by hand. The gang itself is still there.`,
      ));
    }
  }));
  client.on(Events.ThreadDelete, factionHandler('post deleted', async (thread) => {
    for (const gang of allGangs()) {
      const key = Object.keys(gang.posts ?? {}).find((k) => gang.posts[k] === thread.id);
      if (key) {
        delete gang.posts[key];
        save();
      }
    }
  }));
  client.on(Events.GuildRoleDelete, factionHandler('role deleted', async (role) => {
    for (const key of ['leaderRoleId', 'memberRoleId']) {
      if (role.id === F()[key]) {
        F()[key] = null;
        save();
      }
    }
    const gang = allGangs().find((g) => g.roleId === role.id);
    if (!gang) return;
    gang.roleId = null;
    save();
    flog('faction_setup', logCard('faction_setup', `Gang Role Deleted • ${gang.name}`, 'warning').text(
      `${e('warning')} The **${clean(gang.name)}** role was deleted by hand. The roster is still saved, but its members have no gang role now.`,
    ));
  }));
}
