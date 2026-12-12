// The faction server's layout (faction bot, /faction → Server layout, Manage Server): every category and channel of a
// faction server in one go, with who can see and post in each:
//   everyone (not verified yet)  welcome, rules and verify
//   verified members             the announcements, events, info channels and chats; panels to apply and get support
//   gang members                 gang chat, block postal, open blocks, gang announcements, the gang voice channel
//   gang leaders                 recruit, drop flag, gang clothing (they post, everyone reads), leader chat, inquiries
//   faction staff                everything, plus their own channels (management chat, sits, …). The faction logs and
//                                transcripts aren't here: they go to the staff Discord's 「🔒」Faction Logs (logs.js)
// Channels that are already there are taken over by name (an old "Landing-Pad" becomes 🔫︱welcome, "General-Chat"
// becomes 👥︱gen-chat, fancy fonts and emojis don't matter), renamed, moved and given the right permissions; missing
// ones are made. The verify, gang application and faction support panels and the welcome, rules, gang tiers and strike
// system cards are posted in theirs, and the strikes channel is set. A card added to the layout after it was built
// (like the rules card) is posted in its channel once, the next time the bot starts. Each gang's own category (made with the gang, see
// gangs.js) is left as it is and goes after the layout's categories, in the order the gangs were made.
// "Build + delete leftovers" also deletes the channels that aren't in the layout and have no messages, and the
// categories left empty. Nothing changes before the preview's Build button. A build cut off by a restart carries on
// when the bot starts again.
import { ButtonStyle, ChannelType, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { save } from '../store.js';
import { e } from '../emojis.js';
import { logCard } from '../logs.js';
import {
  btn, Card, notice, Red, reply, v2,
} from '../ui.js';
import { clean, trunc, userLine } from '../util.js';
import { allGangs, F, flog } from './common.js';
import {
  handOutProblem, moveLeaderRole, moveMemberRole, PANELS, postPanel, refreshPanel, syncStaffAccess,
} from './setup.js';
import { ticketCategoryIds } from './tickets.js';

const P = PermissionFlagsBits;
const VOICE = ChannelType.GuildVoice;

// access: public (everyone reads, nobody posts) • read (verified read, staff post) • chat (verified talk) •
// leadersPost (verified read, leaders post) • members / membersRead (gang members talk / read) • leaders • staff
export const LAYOUT = [
  {
    key: 'guideline', name: 'FACTION GUIDELINE', adopt: ['info', 'information'],
    channels: [
      { key: 'welcome', name: '🔫︱welcome', access: 'public', adopt: ['landingpad', 'welcome', 'start'], card: 'welcome', topic: 'Start here: how the faction server works.' },
      { key: 'rules', name: '📋︱rules', access: 'public', adopt: ['rules', 'factionrules'], card: 'rules', topic: 'The faction rules. Read them before you verify.' },
      { key: 'verify', name: '✅︱verify', access: 'public', adopt: ['verify', 'verification'], panel: 'verify', topic: 'Verify here to unlock the faction server.' },
      { key: 'announcements', name: '📣︱announcements', access: 'read', adopt: ['announcements'], topic: 'Faction announcements.' },
      { key: 'miniAnnouncements', name: '📣︱mini-announcements', access: 'read', adopt: ['miniannouncements'], topic: 'Smaller updates and reminders.' },
      { key: 'factionUpdates', name: '📋︱faction-updates', access: 'read', adopt: ['factionupdates'], topic: 'Changes to the gangs, tiers and faction rules.' },
      { key: 'gangTiers', name: '📖︱gang-tiers', access: 'read', adopt: ['gangtiers', 'tiers'], card: 'tiers', topic: 'How many members each gang tier allows.' },
      { key: 'polls', name: '📄︱faction-polls', access: 'read', adopt: ['factionpolls', 'polls'], topic: 'Vote on faction decisions.' },
      { key: 'mainDiscord', name: '🔗︱main-discord', access: 'read', adopt: ['maindiscord'], onlyIfThere: true },
    ],
  },
  {
    key: 'event', name: 'EVENT', adopt: ['event', 'events'],
    channels: [
      { key: 'events', name: '🍾︱faction-events', access: 'read', adopt: ['factionevents'], topic: 'Upcoming faction events.' },
      { key: 'eventPovs', name: '📼︱event-povs', access: 'chat', adopt: ['eventpovs', 'eventpov'], topic: 'Your POVs and clips from faction events.' },
      { key: 'eventPlanning', name: '🗓️︱event-planning', access: 'staff', adopt: ['eventplanning'], topic: 'Faction staff: planning the events.' },
    ],
  },
  {
    key: 'sources', name: 'FACTION SOURCES', adopt: ['factionsources', 'territories'],
    channels: [
      { key: 'roleRequest', name: '⭐︱role-request', access: 'chat', adopt: ['rolerequest', 'rolerequests'], topic: 'Ask for your roles here.' },
      { key: 'roles', name: '🔥︱roles', access: 'leaders', adopt: ['roles'], topic: 'Gang leaders: the roles and what they are for.' },
      { key: 'recruit', name: '✋︱recruit', access: 'leadersPost', adopt: ['recruit', 'recruiting', 'recruitment'], topic: 'Gang leaders post recruitment here. Interested? Message the leader.' },
      { key: 'blockPostal', name: '📮︱block-postal', access: 'members', adopt: ['blockpostal', 'blockpostals'], topic: 'Gang members: block postals.' },
      { key: 'dropFlag', name: '🚩︱drop-flag', access: 'leadersPost', adopt: ['dropflag'], topic: 'Gang leaders drop their flag here.' },
      { key: 'openBlocks', name: '🗺️︱open-blocks', access: 'members', adopt: ['openblocks'], topic: 'Gang members: the blocks that are open.' },
      { key: 'officialBlocks', name: '🏠︱official-blocks', access: 'read', adopt: ['officialblocks'], card: 'blocks', topic: 'Every gang\'s official blocks: the live map.' },
    ],
  },
  {
    key: 'information', name: 'FACTION INFORMATION', adopt: ['factioninformation', 'factioninfo'],
    channels: [
      { key: 'gangClothing', name: '👕︱gang-clothing', access: 'leadersPost', adopt: ['gangclothing'], topic: 'Gang leaders post their gang\'s clothing here.' },
    ],
  },
  {
    key: 'community', name: 'FACTION COMMUNITY', adopt: ['factioncommunity', 'community'],
    channels: [
      { key: 'managementChat', name: '💼︱management-chat', access: 'staff', adopt: ['managementchat', 'mgmtchat', 'staffchat'], topic: 'Faction staff chat.' },
      { key: 'leaderChat', name: '👑︱gang-leader-chat', access: 'leaders', adopt: ['gangleaderchat', 'leaderchat', 'leaderschat'], topic: 'Gang leaders and faction staff.' },
      { key: 'genChat', name: '👥︱gen-chat', access: 'chat', adopt: ['genchat', 'generalchat', 'general'], topic: 'Talk with the whole faction scene.' },
      { key: 'gangChat', name: '💬︱gang-chat', access: 'members', adopt: ['gangchat'], topic: 'Chat for everyone in a gang.' },
      { key: 'factionInfo', name: '📌︱faction-info', access: 'staff', adopt: ['factioninfo'], topic: 'Faction staff notes.' },
      { key: 'gangCall', name: '🔊︱Gang Call', type: VOICE, access: 'members', adopt: ['gangcall'] },
      { key: 'leadersVoice', name: '🔊︱Leaders', type: VOICE, access: 'leaders', adopt: ['leaders'] },
      { key: 'staffVoice', name: '🔊︱Staff VC', type: VOICE, access: 'staff', adopt: ['staffvc', 'staff'] },
    ],
  },
  {
    key: 'media', name: 'FACTION MEDIA', adopt: ['factionmedia', 'media'],
    channels: [
      { key: 'montages', name: '⭐︱montages', access: 'chat', adopt: ['montages', 'factioncontent', 'content'], topic: 'Your montages and clips.' },
    ],
  },
  {
    key: 'gangInfo', name: 'GANG INFO', adopt: ['ganginfo'],
    channels: [
      { key: 'robberies', name: '📣︱verified-robberies', access: 'read', adopt: ['verifiedrobberies'], topic: 'Robberies faction staff verified.' },
      { key: 'beef', name: '📣︱verified-beef', access: 'read', adopt: ['verifiedbeef'], topic: 'Beefs faction staff verified.' },
      { key: 'kos', name: '📣︱verified-kos', access: 'read', adopt: ['verifiedkos'], topic: 'Kill-on-sight orders faction staff verified.' },
      { key: 'strikes', name: '❌︱faction-strikes', access: 'read', adopt: ['factionstrikes', 'gangstrikes'], strikes: true, topic: 'Every gang strike, posted by the faction bot.' },
      { key: 'cheaterStrikes', name: '❌︱cheater-strikes', access: 'read', adopt: ['cheaterstrikes'], topic: 'Strikes for cheating.' },
      { key: 'avoidRp', name: '❎︱avoid-rp', access: 'read', adopt: ['avoidrp'], topic: 'Gangs and players to avoid RP with.' },
      { key: 'strikesSystem', name: '💥︱strikes-system', access: 'read', adopt: ['strikessystem', 'strikesystem'], card: 'strikes', topic: 'How strikes work.' },
      { key: 'gangAnnouncements', name: '📢︱gang-announcements', access: 'membersRead', adopt: ['gangannouncements'], topic: 'Announcements for gang members.' },
      { key: 'graveyard', name: '⚰️︱gang-graveyard', access: 'membersRead', adopt: ['ganggraveyard', 'graveyard'], topic: 'Gangs that were disbanded.' },
    ],
  },
  {
    key: 'support', name: 'SUPPORT', adopt: ['support'],
    channels: [
      { key: 'support', name: '📨︱faction-support', access: 'read', adopt: ['factionsupport', 'support'], panel: 'support', topic: 'Open a faction support ticket.' },
      { key: 'staffFeedback', name: '📋︱staff-feedback', access: 'chat', adopt: ['stafffeedback', 'feedback'], topic: 'Feedback about faction staff.' },
      { key: 'applications', name: '📝︱applications', access: 'read', adopt: ['applications', 'gangapplications', 'apply'], panel: 'apply', topic: 'Apply for a gang here.' },
      { key: 'inquiries', name: '❓︱inquiries', access: 'leaders', adopt: ['inquiries'], topic: 'Gang leaders: questions for faction staff.' },
      { key: 'waiting', name: '🔊︱Waiting For Support', type: VOICE, access: 'chat', adopt: ['waitingforsupport', 'waiting', 'waitingroom'] },
      { key: 'sit1', name: '🔊︱Sit 1', type: VOICE, access: 'staff', adopt: ['sit1'] },
      { key: 'sit2', name: '🔊︱Sit 2', type: VOICE, access: 'staff', adopt: ['sit2'] },
      { key: 'ckValidation', name: '🔊︱CK Validation', type: VOICE, access: 'staff', adopt: ['ckvalidation'] },
    ],
  },
];
/** "🚁𝐋𝐚𝐧𝐝𝐢𝐧𝐠-𝐏𝐚𝐝🚁" -> "landingpad": fancy fonts, emojis, spaces and dashes don't count */
export const plain = (name) => String(name ?? '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '');
const sameName = (a, b) => String(a).replace(/️/g, '') === String(b).replace(/️/g, '');

const TEXTISH = [ChannelType.GuildText, ChannelType.GuildAnnouncement];
const VOICEISH = [ChannelType.GuildVoice, ChannelType.GuildStageVoice];
const typesFor = (type) => (type === VOICE ? VOICEISH : TEXTISH);

// ── Permissions ───────────────────────────────────────────────
const READ = [P.ViewChannel, P.ReadMessageHistory];
const NO_POST = [P.SendMessages, P.SendMessagesInThreads, P.CreatePublicThreads, P.CreatePrivateThreads];
const TALK = [P.ViewChannel, P.ReadMessageHistory, P.SendMessages, P.SendMessagesInThreads, P.AddReactions, P.AttachFiles, P.EmbedLinks, P.UseExternalEmojis];
const STAFF_TEXT = [...TALK, P.ManageMessages, P.ManageThreads];
const VOICE_IN = [P.ViewChannel, P.Connect, P.Speak, P.Stream, P.UseVAD];
const STAFF_VOICE = [...VOICE_IN, P.MoveMembers, P.MuteMembers, P.DeafenMembers];

/** The permission overwrites of one access level (roles: { everyone, verified, member, leaders, staff, me }) */
export function overwritesFor(access, voice, r) {
  const map = new Map(); // id -> { allow: Set, deny: Set }
  const add = (id, allow = [], deny = []) => {
    if (!id) return;
    const o = map.get(id) ?? { allow: new Set(), deny: new Set() };
    for (const p of allow) o.allow.add(p);
    for (const p of deny) o.deny.add(p);
    map.set(id, o);
  };
  const talk = voice ? VOICE_IN : TALK;
  const read = voice ? [P.ViewChannel] : [...READ, P.AddReactions];
  const readOnly = voice ? [P.Connect] : NO_POST;
  const hidden = () => add(r.everyone, [], [P.ViewChannel]);
  switch (access) {
    case 'public':
      add(r.everyone, voice ? VOICE_IN : READ, voice ? [] : [...NO_POST, P.AddReactions]);
      break;
    case 'read':
      hidden();
      add(r.verified, read, readOnly);
      break;
    case 'chat':
      hidden();
      add(r.verified, talk);
      break;
    case 'leadersPost':
      hidden();
      add(r.verified, read, readOnly);
      for (const id of r.leaders) add(id, talk);
      break;
    case 'members':
      hidden();
      add(r.member, talk);
      for (const id of r.leaders) add(id, talk);
      break;
    case 'membersRead':
      hidden();
      add(r.member, read, readOnly);
      for (const id of r.leaders) add(id, read, readOnly);
      break;
    case 'leaders':
      hidden();
      for (const id of r.leaders) add(id, talk);
      break;
    default: // staff
      hidden();
  }
  for (const id of r.staff) add(id, voice ? STAFF_VOICE : STAFF_TEXT);
  add(r.me, voice ? [...STAFF_VOICE, P.ManageChannels] : [...STAFF_TEXT, P.ManageChannels]);
  return [...map].map(([id, o]) => ({ id, allow: [...o.allow], deny: [...o.deny].filter((p) => !o.allow.has(p)) }));
}

// ── Roles ─────────────────────────────────────────────────────
const findRole = (guild, names, skip = []) => {
  for (const n of names) {
    const hit = guild.roles.cache.find((r) => !r.managed && r.id !== guild.id && !skip.includes(r.id) && plain(r.name) === n);
    if (hit) return hit;
  }
  return null;
};
const alive = (guild, id) => (id && guild.roles.cache.has(id) ? id : null);

/**
 * The roles the layout uses: the ones picked in Setup, else ones the server already has (found by name: "Verified" /
 * "Community", "Gang Member" / "Faction Member", "Gang Leader" / "Faction Leader", co-leaders, and "… Mgnt / Management /
 * Staff" for faction staff). make: create the missing verified, member and leader roles (and save every pick).
 */
async function layoutRoles(guild, { make = false, reason = 'Server layout' } = {}) {
  const f = F();
  const out = { made: [], picked: [] };
  const pick = async (current, names, makeName, color, skip) => {
    const id = alive(guild, current);
    if (id) return { id, how: 'set' };
    const found = findRole(guild, names, skip);
    if (found) return { id: found.id, how: 'found' };
    if (!make) return { id: null, how: 'make', name: makeName };
    const role = await guild.roles.create({ name: makeName, colors: { primaryColor: color }, permissions: [], reason }).catch(() => null);
    if (role) out.made.push(role.id);
    return { id: role?.id ?? null, how: role ? 'made' : 'failed', name: makeName };
  };
  const verified = await pick(f.verify.roleId, ['verified', 'factionverified', 'community'], 'Verified', Red.light, []);
  const leader = await pick(f.leaderRoleId, ['gangleader', 'factionleader'], 'Gang Leader', Red.crimson, [verified.id]);
  const member = await pick(f.memberRoleId, ['gangmember', 'factionmember'], 'Gang Member', Red.pink, [verified.id, leader.id]);
  const handed = [verified.id, leader.id, member.id, ...allGangs().map((g) => g.roleId)].filter(Boolean);
  const coLeaders = ['gangcoleader', 'factioncoleader', 'coleader'].map((n) => findRole(guild, [n], handed)?.id).filter(Boolean);
  let staff = (f.staffRoleIds ?? []).filter((id) => alive(guild, id));
  const staffFound = !staff.length;
  if (staffFound) {
    staff = guild.roles.cache.filter((r) => !r.managed && r.id !== guild.id && !handed.includes(r.id) && !coLeaders.includes(r.id)
      && /mgnt|management|staff|moderator/.test(plain(r.name))).map((r) => r.id);
  }
  Object.assign(out, {
    verified, leader, member, coLeaders: [...new Set(coLeaders)], staff, staffFound,
  });
  if (make) { // save what was found or made, so Setup and the panels use them too
    const before = { leader: f.leaderRoleId, member: f.memberRoleId, staff: [...(f.staffRoleIds ?? [])] };
    if (verified.id && f.verify.roleId !== verified.id) f.verify.roleId = verified.id;
    if (leader.id && f.leaderRoleId !== leader.id) f.leaderRoleId = leader.id;
    if (member.id && f.memberRoleId !== member.id) f.memberRoleId = member.id;
    if (staffFound && staff.length) f.staffRoleIds = staff;
    save();
    if (before.leader !== f.leaderRoleId) await moveLeaderRole(guild, before.leader, f.leaderRoleId);
    if (before.member !== f.memberRoleId) await moveMemberRole(guild, before.member, f.memberRoleId);
    if (staffFound && staff.length) await syncStaffAccess(guild, before.staff, staff);
  }
  return out;
}

// ── The plan: what's there, what gets made, what's left over ──
/** Every gang's own category that's still there, in the order the gangs were made */
function gangCategories(guild) {
  return allGangs().sort((a, b) => Number(a.id) - Number(b.id)).map((g) => (g.categoryId ? guild.channels.cache.get(g.categoryId) : null))
    .filter((c) => c?.type === ChannelType.GuildCategory);
}

/** Channels the layout never touches: the gangs' categories and channels (old forums too), open tickets and their categories */
function protectedIds(guild) {
  const ids = new Set();
  for (const g of allGangs()) {
    for (const id of [g.categoryId, ...Object.values(g.channels ?? {}), g.forumId, g.oldForumId, g.voiceId]) if (id) ids.add(id);
  }
  for (const id of Object.keys(F().tickets.open)) ids.add(id);
  for (const id of ticketCategoryIds()) ids.add(id);
  for (const id of [guild.rulesChannelId, guild.publicUpdatesChannelId, guild.afkChannelId, guild.safetyAlertsChannelId]) if (id) ids.add(id);
  return ids;
}

async function isEmpty(channel) {
  if (!channel.isTextBased?.() || !channel.messages?.fetch) return true;
  const got = await channel.messages.fetch({ limit: 1 }).catch(() => null);
  return !!got && got.size === 0;
}

/** What the build would do (nothing is changed) */
export async function makePlan(guild) {
  const saved = F().layout ?? { channels: {}, categories: {} };
  const used = new Set();
  const keep = protectedIds(guild);
  const cats = [];
  const chans = [];
  for (const cat of LAYOUT) {
    const existing = findExisting(guild, cat.name, [ChannelType.GuildCategory], cat.adopt, saved.categories?.[cat.key], used, keep);
    if (existing) used.add(existing.id);
    cats.push({ def: cat, channel: existing });
  }
  for (const cat of LAYOUT) {
    for (const def of cat.channels) {
      const existing = findExisting(guild, def.name, typesFor(def.type), def.adopt, saved.channels?.[def.key], used, keep);
      if (existing) used.add(existing.id);
      if (!existing && def.onlyIfThere) continue;
      chans.push({ def, cat: cat.key, channel: existing, savedBefore: !!existing && saved.channels?.[def.key] === existing.id });
    }
  }
  const gangs = gangCategories(guild);
  for (const c of gangs) used.add(c.id);
  // left over: not in the layout, not a gang's or a ticket's channel, not in a gang's category
  const leftovers = [];
  for (const c of guild.channels.cache.values()) {
    if (used.has(c.id) || keep.has(c.id) || c.type === ChannelType.GuildCategory) continue;
    if (gangs.some((g) => c.parentId === g.id)) continue;
    if ([ChannelType.GuildForum, ChannelType.GuildMedia, ChannelType.GuildStageVoice].includes(c.type) || c.isThread?.()) continue;
    leftovers.push({ channel: c, empty: await isEmpty(c) });
  }
  const leftoverCats = guild.channels.cache.filter((c) => c.type === ChannelType.GuildCategory && !used.has(c.id) && !keep.has(c.id));
  return {
    cats, chans, gangs, leftovers, leftoverCats: [...leftoverCats.values()], roles: await layoutRoles(guild),
  };
}

function findExisting(guild, wanted, types, aliases, savedId, used, keep) {
  const byId = savedId ? guild.channels.cache.get(savedId) : null;
  if (byId && types.includes(byId.type) && !used.has(byId.id)) return byId;
  for (const name of [plain(wanted), ...aliases]) {
    const hit = guild.channels.cache.find((c) => types.includes(c.type) && !used.has(c.id) && !keep.has(c.id) && plain(c.name) === name);
    if (hit) return hit;
  }
  return null;
}

// ── Building it ───────────────────────────────────────────────
let building = false;
export const isBuilding = () => building;

/**
 * Builds the layout (see the top of this file). tidy: also delete the empty leftovers. Returns what happened:
 * { made, renamed, moved, set, deleted, kept, failed, panels, roles, ms }
 */
export async function buildLayout(guild, { tidy = false, by = null } = {}) {
  if (building) throw new Error('A server layout build is already running.');
  building = true;
  const started = Date.now();
  const f = F();
  f.layout ??= { channels: {}, categories: {}, cards: {} };
  f.layout.pending = { guildId: guild.id, tidy, by: by?.id ?? null, at: started };
  save();
  const reason = `Faction server layout${by?.tag || by?.username ? ` by ${by.tag ?? by.username}` : ''}`;
  const res = {
    made: [], renamed: [], moved: 0, set: 0, deleted: [], kept: [], failed: [], panels: [], roles: null, ms: 0,
  };
  const fail = (what, err) => res.failed.push(`${what}${err ? ` (${trunc(String(err.message ?? err), 80)})` : ''}`);
  try {
    const roles = await layoutRoles(guild, { make: true, reason });
    res.roles = roles;
    for (const [what, pick] of [['verified', roles.verified], ['gang leader', roles.leader], ['gang member', roles.member]]) {
      if (!pick.id) fail(`making the ${what} role`);
    }
    const r = {
      everyone: guild.roles.everyone?.id ?? guild.id,
      verified: roles.verified.id,
      member: roles.member.id,
      leaders: [roles.leader.id, ...roles.coLeaders].filter(Boolean),
      staff: roles.staff,
      me: guild.members.me?.id ?? null,
    };
    const plan = await makePlan(guild);
    const firstTime = (def, ch, savedBefore) => !savedBefore && !sameName(ch.name, def.name);

    // categories, in order
    const catIds = {};
    for (const { def, channel } of plan.cats) {
      const overwrites = overwritesFor('read', false, r);
      try {
        if (channel) {
          const rename = (f.layout.categories?.[def.key] !== channel.id && !sameName(channel.name, def.name)) || plain(channel.name) !== plain(def.name);
          await channel.edit({ ...(rename ? { name: def.name } : {}), permissionOverwrites: overwrites, reason });
          if (rename) res.renamed.push(`${clean(channel.name)} → ${def.name}`);
          catIds[def.key] = channel.id;
        } else {
          const made = await guild.channels.create({ name: def.name, type: ChannelType.GuildCategory, permissionOverwrites: overwrites, reason });
          res.made.push(def.name);
          catIds[def.key] = made.id;
        }
      } catch (err) {
        fail(`the ${def.name} category`, err);
      }
    }

    // channels: take over or make, in the right category with the right permissions
    const chanIds = {};
    for (const { def, cat, channel, savedBefore } of plan.chans) {
      const parent = catIds[cat] ?? null;
      const voice = def.type === VOICE;
      const overwrites = overwritesFor(def.access, voice, r);
      try {
        if (channel) {
          const rename = firstTime(def, channel, savedBefore) || plain(channel.name) !== plain(def.name);
          const move = parent && channel.parentId !== parent;
          await channel.edit({
            ...(rename ? { name: def.name } : {}), ...(move ? { parent, lockPermissions: false } : {}), permissionOverwrites: overwrites, reason,
          });
          if (rename) res.renamed.push(`${clean(channel.name)} → ${def.name}`);
          if (move) res.moved += 1;
          chanIds[def.key] = channel.id;
        } else {
          const made = await guild.channels.create({
            name: def.name, type: voice ? VOICE : ChannelType.GuildText, parent, permissionOverwrites: overwrites, reason,
            ...(def.topic && !voice ? { topic: def.topic } : {}),
          });
          res.made.push(def.name);
          chanIds[def.key] = made.id;
        }
        res.set += 1;
      } catch (err) {
        fail(def.name, err);
      }
    }

    f.layout.channels = chanIds;
    f.layout.categories = catIds;
    if (chanIds.strikes) f.strikesChannelId = chanIds.strikes;
    save();

    // the order: the layout's categories first, then each gang's, then any other category; each category's channels
    // in the layout's order. Only positions: the channels are already in their category (Discord refuses an order
    // that changes more than one channel's category at a time).
    const positions = [];
    const ours = [...LAYOUT.map((c) => catIds[c.key]), ...plan.gangs.map((c) => c.id)].filter(Boolean);
    const others = [...guild.channels.cache.filter((c) => c.type === ChannelType.GuildCategory && !ours.includes(c.id)).values()]
      .sort((a, b) => (a.rawPosition ?? a.position ?? 0) - (b.rawPosition ?? b.position ?? 0)).map((c) => c.id);
    [...ours, ...others].forEach((id, n) => positions.push({ channel: id, position: n }));
    const inOrder = LAYOUT.flatMap((cat) => cat.channels.map((def) => chanIds[def.key])).filter(Boolean);
    inOrder.forEach((id, n) => positions.push({ channel: id, position: n }));
    await guild.channels.setPositions(positions).catch((err) => fail('putting the channels in order', err));

    // the panels and cards in their channels
    for (const cat of LAYOUT) {
      for (const def of cat.channels) {
        const key = def.panel ?? def.card;
        const where = chanIds[def.key];
        if (!key || !where) continue;
        const slot = PANELS[key].slot();
        const there = slot.channelId === where && slot.messageId && await refreshPanel(guild.client, key);
        if (there || await postPanel(guild.client, key, where)) res.panels.push(`${PANELS[key].name} in <#${where}>`);
        else fail(`the ${PANELS[key].name} in <#${where}>`);
      }
    }

    // leftovers: empty ones are deleted (tidy), the rest stay where they are
    for (const { channel, empty } of plan.leftovers) {
      if (!tidy || !empty) {
        res.kept.push({ name: channel.name, empty });
        continue;
      }
      await channel.delete(reason).then(() => res.deleted.push(channel.name), (err) => fail(`deleting ${channel.name}`, err));
    }
    if (tidy) {
      for (const c of plan.leftoverCats) {
        if (guild.channels.cache.some((x) => x.parentId === c.id)) continue; // something's still in it
        await c.delete(reason).then(() => res.deleted.push(c.name), (err) => fail(`deleting the ${c.name} category`, err));
      }
    }
    f.layout.builtAt = Date.now();
    f.layout.builtBy = by?.id ?? null;
  } finally {
    f.layout.pending = null;
    save();
    building = false;
  }
  res.ms = Date.now() - started;
  flog('faction_setup', logCard('faction_setup', 'Server Layout Built', 'hash').text([
    `${e('staff')} **By:** ${by?.id ? userLine(by) : '*a build that a restart cut off, finished on startup*'}`,
    `${e('check')} Made ${res.made.length} • renamed ${res.renamed.length} • moved ${res.moved} • permissions set on ${res.set}${tidy ? ` • deleted ${res.deleted.length}` : ''}`,
    res.panels.length ? `${e('file')} **Posted:** ${res.panels.join(', ')}` : null,
    res.deleted.length ? `${e('trash')} **Deleted:** ${trunc(res.deleted.map(clean).join(', '), 600)}` : null,
    ...res.failed.slice(0, 8).map((x) => `${e('warning')} Couldn't do ${x}`),
  ]));
  return res;
}

// ── Cards ─────────────────────────────────────────────────────
const roleLine = (pick) => (pick.id ? `<@&${pick.id}>` : `*a new **${pick.name}** role*`);

/** Roles the bot hands out that are above its own role (it can't give them until it's moved up) */
function tooHigh(guild, roles) {
  return [roles.verified.id, roles.member.id, roles.leader.id].filter(Boolean)
    .filter((id) => /Move my role above/.test(handOutProblem(guild, guild.roles.cache.get(id)) ?? ''));
}

function previewCard(guild, plan) {
  const made = plan.chans.filter((c) => !c.channel);
  const taken = plan.chans.filter((c) => c.channel);
  const renamed = taken.filter((c) => !sameName(c.channel.name, c.def.name));
  const empty = plan.leftovers.filter((l) => l.empty);
  const full = plan.leftovers.filter((l) => !l.empty);
  const roles = plan.roles;
  const card = new Card().title('Server layout', 'hash', 'Every faction channel in one go • nothing changes until you press Build');
  card.sep();
  card.text([
    `${e('list')} **Categories:** ${LAYOUT.map((c) => c.name).join(' • ')}${plan.gangs.length ? ` • then each gang's own (${trunc(plan.gangs.map((c) => clean(c.name)).join(', '), 300)})` : ''}`,
    `${e('check')} **Keeps ${taken.length} channel(s)** and gives them the right place and permissions${renamed.length ? `, renaming ${renamed.length}:` : '.'}`,
    renamed.length ? `-# ${trunc(renamed.map((c) => `${clean(c.channel.name)} → ${c.def.name}`).join(' • '), 900)}` : null,
    `${e('plus')} **Makes ${made.length} new one(s):** ${made.length ? trunc(made.map((c) => c.def.name).join(' '), 600) : 'none'}`,
    `${e('file')} **Posts:** the verify panel, gang applications, faction support, the welcome, gang tiers and strike system cards, and the live blocks map`,
  ]);
  card.text([
    '### Who sees what',
    `${e('users')} **Not verified yet:** only welcome, rules and verify`,
    `${e('shieldcheck')} **Verified** (${roleLine(roles.verified)}): the announcements, events, info and chats • **gang members** (${roleLine(roles.member)}): the gang channels • **leaders** (${roleLine(roles.leader)}${roles.coLeaders.length ? ` and ${roles.coLeaders.map((id) => `<@&${id}>`).join(' ')}` : ''}): recruit, drop flag, clothing, leader chat`,
    `${e('staff')} **Faction staff:** ${roles.staff.length ? roles.staff.map((id) => `<@&${id}>`).join(' ') : '*only people with Manage Server* (pick staff roles in Setup)'}${roles.staffFound && roles.staff.length ? ' (found by name: change them in Setup)' : ''}`,
  ]);
  const leftover = [
    empty.length || plan.leftoverCats.length
      ? `${e('trash')} **Build + delete leftovers** also deletes ${empty.length ? `${empty.length} empty channel(s) that aren't in the layout (${trunc(empty.map((l) => clean(l.channel.name)).join(', '), 300)})` : ''}${empty.length && plan.leftoverCats.length ? ' and ' : ''}${plan.leftoverCats.length ? `the old categories once they're empty (${trunc(plan.leftoverCats.map((c) => clean(c.name)).join(', '), 300)})` : ''}.`
      : `${e('check')} Nothing is left over.`,
    full.length ? `${e('info')} **Kept as they are** (they have messages): ${trunc(full.map((l) => clean(l.channel.name)).join(', '), 300)}` : null,
  ];
  card.text(leftover);
  const high = tooHigh(guild, roles);
  if (high.length) card.text(`${e('warning')} **Move my role up first** (Server Settings → Roles): it has to be above ${high.map((id) => `<@&${id}>`).join(', ')}, or verifying and gangs can't give those roles.`);
  return card.buttons(
    btn('flayout:build', 'Build', { style: ButtonStyle.Danger, emoji: 'hash' }),
    btn('flayout:tidy', 'Build + delete leftovers', { emoji: 'trash', disabled: !empty.length && !plan.leftoverCats.length }),
    btn('gang:staff', 'Back', { emoji: 'staff' }),
  );
}

function resultCard(guild, res, tidy) {
  const card = new Card(res.failed.length ? Red.rose : Red.light).title('Server layout built', 'check', `took ${Math.max(1, Math.round(res.ms / 1000))}s`);
  card.text([
    `${e('check')} **Made** ${res.made.length} • **renamed** ${res.renamed.length} • **moved** ${res.moved} • **permissions set on** ${res.set} channel(s)`,
    res.panels.length ? `${e('file')} **Posted:** ${res.panels.join(' • ')}` : null,
    tidy ? `${e('trash')} **Deleted:** ${res.deleted.length ? trunc(res.deleted.map(clean).join(', '), 500) : 'nothing'}` : null,
    res.kept.length ? `${e('info')} **Left as they were:** ${trunc(res.kept.map((k) => `${clean(k.name)}${k.empty ? '' : ' (has messages)'}`).join(', '), 400)}` : null,
    ...res.failed.slice(0, 6).map((x) => `${e('warning')} Couldn't do ${x}`),
  ]);
  const high = res.roles ? tooHigh(guild, res.roles) : [];
  if (high.length) card.text(`${e('warning')} **One more step:** drag my role above ${high.map((id) => `<@&${id}>`).join(', ')} in Server Settings → Roles. Until then I can't give those roles, so verifying and gangs won't work.`);
  return card.buttons(btn('gang:staff', 'Back', { emoji: 'staff' }));
}

// ── Buttons ───────────────────────────────────────────────────
const fromEphemeral = (i) => !!i.message?.flags?.has?.(MessageFlags.Ephemeral);

export const onComponent = {
  flayout: async (i, _client, [what]) => {
    if (!i.memberPermissions?.has(P.ManageGuild)) return reply(i, 'error', 'No permission', 'You need **Manage Server** for the server layout.');
    if (building) return reply(i, 'info', 'Already building', 'The server layout is being built right now. Give it a minute.');
    if (what === 'preview') {
      await (fromEphemeral(i) ? i.deferUpdate() : i.deferReply({ flags: MessageFlags.Ephemeral }));
      return i.editReply(v2(previewCard(i.guild, await makePlan(i.guild))));
    }
    if (what !== 'build' && what !== 'tidy') return null;
    const tidy = what === 'tidy';
    const wait = notice('info', 'Building the server layout…', 'This takes about a minute. This message changes when it\'s done.');
    await (fromEphemeral(i) ? i.update(v2(wait)) : i.reply(v2(wait, { ephemeral: true })));
    const res = await buildLayout(i.guild, { tidy, by: i.user });
    return i.editReply(v2(resultCard(i.guild, res, tidy))).catch(() => null);
  },
};

/** On startup: finish a build that a restart cut off */
/** Cards the layout gained after it was built: posted once in their channel. One that was posted before stays as it is. */
async function postNewCards(client) {
  const ids = F().layout?.channels ?? {};
  for (const def of LAYOUT.flatMap((cat) => cat.channels)) {
    if (!def.card || !ids[def.key]) continue;
    const slot = PANELS[def.card].slot();
    if (slot.messageId) continue;
    if (await postPanel(client, def.card, ids[def.key])) console.log(`[faction-bot] Posted the ${PANELS[def.card].name} in #${def.name}`);
  }
}

export async function ready(client) {
  const pending = F().layout?.pending;
  if (!pending) return postNewCards(client);
  const guild = client.guilds.cache.get(pending.guildId);
  if (!guild) {
    F().layout.pending = null;
    save();
    return;
  }
  console.log(`[faction-bot] Building the server layout in ${guild.name}${pending.tidy ? ' (deleting the empty leftovers)' : ''}…`);
  const by = pending.by ? await client.users.fetch(pending.by).catch(() => ({ id: pending.by })) : null;
  const res = await buildLayout(guild, { tidy: pending.tidy, by });
  console.log(`[faction-bot] Server layout built in ${Math.round(res.ms / 1000)}s: made ${res.made.length}, renamed ${res.renamed.length}, moved ${res.moved}, permissions on ${res.set}, deleted ${res.deleted.length}${res.failed.length ? `, couldn't do: ${res.failed.join('; ')}` : ''}`);
}
