// Faction tickets (faction bot). Two panels, both posted from /faction → Setup (or the server layout):
//  • Gang Applications: "Apply for a gang" asks a few questions, then opens a private ticket, where the applicant can
//    draw the gang's turf on the map (Draw turf, see blocks.js). Faction staff Accept it (the bot creates the gang
//    with the applicant as its leader, gives it the picked blocks that are still free and shows the member menu right in
//    the ticket) or Deny it.
//  • Faction Support: a menu with Player Report, Gang Report, Strike Appeal, Faction Management and Faction Support.
// Each type opens in its own category (「📝」Gang Applications, 「🚨」Faction Reports, …), made when a ticket of that type
// opens and deleted again when its last ticket closes. Claim / Close / Transcript work like the main bot's tickets; the
// transcript goes to the faction logs (posted by the staff bot) and to the member.
import {
  ButtonStyle, ChannelType, Events, LabelBuilder, MessageFlags, ModalBuilder, PermissionFlagsBits, StringSelectMenuBuilder,
  TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { config } from '../config.js';
import { save } from '../store.js';
import { e, eObj } from '../emojis.js';
import { logCard } from '../logs.js';
import {
  btn, Card, notice, Red, reply, v2,
} from '../ui.js';
import {
  avatar, clean, dur, trunc, ts, userLine,
} from '../util.js';
import {
  activeStrikes, allGangs, F, factionHandler, field, flog, gangById, gangByName, gangOf, isFactionStaff, levels, pad,
  parseColor, staffRoles, strikeLive, tierLine,
} from './common.js';
import {
  createGang, GANG_CHANNELS, gangHome, GangError, pickerCard,
} from './gangs.js';
import { removeStrike } from './strikes.js';
import {
  applicationBlocksButton, applicationBlocksLine, blockLimit, claimApplicationBlocks,
} from './blocks.js';
import { aroundText } from './blockGrid.js';

const P = PermissionFlagsBits;
const LONG = TextInputStyle.Paragraph;
const SHORT = TextInputStyle.Short;

// The ticket types. category: the Discord category its tickets open in (made when needed, deleted when empty).
// log: the faction log it goes to. questions: the form (max 5, labels max 45 characters; mine = filled in with your gang).
export const FACTION_TICKETS = {
  application: {
    label: 'Gang Application', icon: 'flag', prefix: 'apply', category: '「📝」Gang Applications', log: 'faction_applications',
    desc: 'Apply to start your own gang',
    questions: [
      { id: 'name', label: 'Gang name', style: SHORT, min: 2, max: 32 },
      { id: 'ign', label: 'Your character\'s name (you lead the gang)', style: SHORT, max: 60 },
      { id: 'members', label: 'Who is joining? (names or @, one per line)', style: LONG, max: 600 },
      { id: 'about', label: 'Tell us about the gang (story, turf, style)', style: LONG, max: 1000 },
      { id: 'why', label: 'Why should we accept it?', style: LONG, max: 600 },
    ],
  },
  report: {
    label: 'Player Report', icon: 'report', prefix: 'report', category: '「🚨」Faction Reports', log: 'faction_tickets',
    desc: 'Report a player for breaking the faction rules',
    questions: [
      { id: 'who', label: 'Who are you reporting? (name / server ID)', style: SHORT, max: 100 },
      { id: 'gang', label: 'Their gang (if they are in one)', style: SHORT, max: 60, optional: true },
      { id: 'what', label: 'What happened?', style: LONG, max: 1000 },
      { id: 'evidence', label: 'Evidence (clip / video links)', style: LONG, max: 500, optional: true },
    ],
  },
  gang: {
    label: 'Gang Report', icon: 'flag', prefix: 'gang-report', category: '「🏴」Gang Reports', log: 'faction_tickets',
    desc: 'Report a whole gang for breaking the faction rules',
    questions: [
      { id: 'gang', label: 'Which gang?', style: SHORT, max: 60 },
      { id: 'what', label: 'What happened?', style: LONG, max: 1000 },
      { id: 'evidence', label: 'Evidence (clip / video links)', style: LONG, max: 500, optional: true },
    ],
  },
  appeal: {
    label: 'Strike Appeal', icon: 'scale', prefix: 'appeal', category: '「⚖️」Strike Appeals', log: 'faction_appeals',
    desc: 'Appeal a strike your gang got',
    questions: [
      { id: 'gang', label: 'Your gang', style: SHORT, max: 60, mine: true },
      { id: 'strike', label: 'Strike number (on the strike post)', style: SHORT, max: 6, placeholder: 'e.g. 2' },
      { id: 'why', label: 'Why should it be taken back?', style: LONG, max: 1000 },
      { id: 'evidence', label: 'Evidence (clip / video links)', style: LONG, max: 500, optional: true },
    ],
  },
  management: {
    label: 'Faction Management', icon: 'crown', prefix: 'management', category: '「👑」Faction Management', log: 'faction_tickets',
    desc: 'Talk to faction management: leadership, tiers, gang changes',
    questions: [
      { id: 'gang', label: 'Your gang (if this is about one)', style: SHORT, max: 60, optional: true, mine: true },
      { id: 'what', label: 'What do you need?', style: LONG, max: 1000 },
    ],
  },
  support: {
    label: 'Faction Support', icon: 'ticket', prefix: 'faction-support', category: '「🎫」Faction Support', log: 'faction_tickets',
    desc: 'Any other faction question',
    questions: [{ id: 'issue', label: 'What do you need help with?', style: LONG, max: 1000 }],
  },
};
const SUPPORT_TYPES = ['report', 'gang', 'appeal', 'management', 'support'];

const TK = () => F().tickets;
const openOf = (guild, userId) => Object.entries(TK().open).filter(([id, t]) => t.userId === userId && guild.channels.cache.has(id));
const answerOf = (ticket, id) => ticket.answers?.find((a) => a.id === id)?.value ?? null;
const logOf = (ticket) => FACTION_TICKETS[ticket.type]?.log ?? 'faction_tickets';
const kindOf = (ticket) => (ticket.type === 'application' ? 'Application' : 'Ticket');
const notTicket = (i) => reply(i, 'error', 'Not an open ticket', 'This channel is not an open faction ticket any more.');
const staffOnly = (i) => reply(i, 'error', 'Faction staff only', 'Only faction staff can do that.');

// ── Ticket categories: one per type, only while it has tickets ──
const MAX_PER_CATEGORY = 50; // Discord's limit of channels in one category (a full one gets a "2")
const managed = () => (TK().typeCategories ??= {}); // type -> [category IDs]
const childCount = (guild, id) => guild.channels.cache.filter((c) => c.parentId === id).size;
const typeOfCategory = (id) => Object.keys(managed()).find((type) => managed()[type].includes(id)) ?? null;

// Opening a ticket and tidying up its category take turns per type, so a ticket never lands in a category that is
// being deleted at that moment.
const locks = new Map();
function locked(key, fn) {
  const run = (locks.get(key) ?? Promise.resolve()).then(fn, fn);
  locks.set(key, run.catch(() => null));
  return run;
}

function forgetCategory(id) {
  for (const type of Object.keys(managed())) managed()[type] = managed()[type].filter((x) => x !== id);
  save();
}

/** The category this type's tickets open in: an existing one with room, or a new one */
async function categoryFor(guild, type) {
  const t = FACTION_TICKETS[type];
  const alive = (managed()[type] ?? []).map((id) => guild.channels.cache.get(id)).filter((c) => c?.type === ChannelType.GuildCategory);
  managed()[type] = alive.map((c) => c.id);
  const room = alive.find((c) => childCount(guild, c.id) < MAX_PER_CATEGORY);
  if (room) return room;
  // one with the right name that the bot lost track of (e.g. data/db.json was reset)
  const known = new Set(Object.values(managed()).flat());
  const adopt = guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && c.name === t.category && !known.has(c.id) && childCount(guild, c.id) < MAX_PER_CATEGORY);
  if (adopt) {
    managed()[type].push(adopt.id);
    save();
    return adopt;
  }
  const category = await guild.channels.create({
    name: alive.length ? `${t.category} ${alive.length + 1}` : t.category,
    type: ChannelType.GuildCategory,
    permissionOverwrites: [
      { id: guild.roles.everyone.id, deny: [P.ViewChannel] },
      { id: guild.members.me.id, allow: [P.ViewChannel, P.ManageChannels, P.SendMessages] },
      ...staffRoles(guild).map((id) => ({ id, allow: [P.ViewChannel] })),
    ],
    reason: `${t.label} tickets (deleted again when the last one closes)`,
  });
  managed()[type].push(category.id);
  save();
  return category;
}

/** A channel left a ticket category: delete the category if no tickets are left in it */
function tidyCategory(guild, categoryId) {
  const type = typeOfCategory(categoryId);
  if (!type) return Promise.resolve();
  return locked(type, async () => {
    const category = guild.channels.cache.get(categoryId);
    if (!category) return forgetCategory(categoryId);
    if (childCount(guild, categoryId) > 0) return null;
    await category.delete('No open faction tickets left in this category').catch((err) => console.warn(`[faction-bot] Could not delete the empty category ${category.name}: ${err.message}`));
    return forgetCategory(categoryId);
  });
}

/** Every category faction tickets open in (for Setup, when the staff roles change, and the server layout) */
export const ticketCategoryIds = () => Object.values(managed()).flat();

// ── Panels ────────────────────────────────────────────────────
const blockLimitText = () => (blockLimit() ? ` (up to ${blockLimit()} blocks)` : '');

export function applyPanel() {
  const tiers = levels();
  const card = new Card().banner();
  card.title('Gang Applications', 'flag', 'Want to run a gang? Apply here');
  card.sep();
  card.text([
    `${e('file')} Press **Apply for a gang** and answer a few questions. A private ticket opens for you and faction staff.`,
    `${e('map')} In your ticket, press **Draw turf** to draw your gang's turf on the map${blockLimitText()}.`,
    `${e('chat')} Faction staff read it and may ask you more there.`,
    `${e('check')} **Accepted?** Your gang gets its own role and channels just for it (${GANG_CHANNELS.map((c) => c.label).join(', ')})${F().voice ? ', plus a voice channel' : ''}. You lead it and add your members.`,
  ]);
  card.sep();
  card.text([
    `${e('levelup')} **Tiers:** ${tiers.map((t) => `${clean(t.name)} (${t.cap})`).join(' • ')}`,
    `-# A new gang starts at ${clean(tiers[0].name)}: up to ${tiers[0].cap} members. Faction staff promote gangs for more room.`,
    `${e('warning')} **Strikes:** at ${F().strikeLimit} strikes faction staff decide what happens to a gang.${F().strikeDays ? ` Strikes count for ${F().strikeDays} days.` : ''}`,
  ]);
  card.section(`${e('flag')} **Ready?** Hit the button →`, { button: btn('fticket:new:application', 'Apply for a gang', { style: ButtonStyle.Danger, emoji: 'flag' }) });
  return card;
}

export function supportPanel() {
  const card = new Card().banner();
  card.title('Faction Support', 'ticket', 'Pick a category below and a private ticket opens just for you');
  card.sep();
  card.text(SUPPORT_TYPES.map((k) => `${e(FACTION_TICKETS[k].icon)} **${FACTION_TICKETS[k].label}**\n-# ${FACTION_TICKETS[k].desc}`).join('\n'));
  card.sep();
  card.text(`${e('warning')} **Please don't ping faction staff.** We'll get to your ticket as soon as we can.`);
  card.select(new StringSelectMenuBuilder()
    .setCustomId('fticket:open')
    .setPlaceholder('Select a category')
    .addOptions(SUPPORT_TYPES.map((value) => ({
      label: FACTION_TICKETS[value].label, value, description: FACTION_TICKETS[value].desc, emoji: eObj(FACTION_TICKETS[value].icon),
    }))));
  return card;
}

// ── The form ──────────────────────────────────────────────────
function form(type, gangName = null) {
  const t = FACTION_TICKETS[type];
  return new ModalBuilder().setCustomId(`fticketform:${type}`).setTitle(trunc(t.label, 45)).addLabelComponents(...t.questions.slice(0, 5).map((q) => {
    const input = new TextInputBuilder().setCustomId(q.id).setStyle(q.style).setRequired(!q.optional).setMaxLength(q.max);
    if (q.min) input.setMinLength(q.min);
    if (q.placeholder) input.setPlaceholder(q.placeholder);
    if (q.mine && gangName) input.setValue(gangName.slice(0, q.max));
    return new LabelBuilder().setLabel(q.label).setTextInputComponent(input);
  }));
}

/** The gang someone typed: its exact name, or the only gang whose name contains it */
function guessGang(text) {
  const q = String(text ?? '').trim().toLowerCase();
  if (!q || /^(none|no|nope|n\/?a|-+|idk)$/.test(q)) return null;
  const exact = gangByName(q);
  if (exact || q.length < 3) return exact;
  const hits = allGangs().filter((g) => g.name.toLowerCase().includes(q) || q.includes(g.name.toLowerCase()));
  return hits.length === 1 ? hits[0] : null;
}

// ── Opening a ticket ──────────────────────────────────────────
function startOpen(i, type) {
  const t = FACTION_TICKETS[type];
  if (!t) return reply(i, 'error', 'Unknown category', 'Pick one of the options in the menu.');
  const mine = openOf(i.guild, i.user.id);
  const same = mine.find(([, x]) => x.type === type);
  if (same) return reply(i, 'info', 'You already have one open', `Your ${t.label} is <#${same[0]}>.`);
  if (mine.length >= 3) return reply(i, 'warn', 'Too many open tickets', `Please finish one of these first: ${mine.map(([id]) => `<#${id}>`).join(' ')}`);
  if (type === 'application') {
    const own = gangOf(i.user.id);
    if (own) return reply(i, 'info', 'You\'re already in a gang', `You're in **${clean(own.name)}**. Leave it first (\`/gang\` → **Leave**) to start your own.`);
    const v = F().verify;
    if (v.roleId && i.guild.roles.cache.has(v.roleId) && !i.member?.roles?.cache?.has(v.roleId)) {
      return reply(i, 'info', 'Verify first', `Get verified${v.channelId ? ` in <#${v.channelId}>` : ''} before you apply for a gang.`);
    }
  }
  return i.showModal(form(type, gangOf(i.user.id)?.name));
}

async function onForm(i, client, [what]) {
  if (what === 'accept') return acceptSubmit(i, client);
  if (what === 'deny') return denySubmit(i, client);
  const t = FACTION_TICKETS[what];
  if (!t) return null;
  if (openOf(i.guild, i.user.id).some(([, x]) => x.type === what)) return reply(i, 'info', 'Already open', `You already have a ${t.label} open.`);
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const answers = t.questions.map((q) => ({ id: q.id, label: q.label, value: field(i, q.id) })).filter((a) => a.value);
  const gang = guessGang(answers.find((a) => a.id === 'gang')?.value);
  const strikeN = what === 'appeal' ? Number.parseInt(String(answers.find((a) => a.id === 'strike')?.value ?? '').replace(/\D/g, ''), 10) || null : null;
  try {
    const channel = await createTicket(i, what, { answers, gangId: gang?.id ?? null, strikeN });
    return i.editReply(v2(notice('ok', 'Ticket opened', `${e(t.icon)} Your ticket is ready: ${channel}\n-# Faction staff have been told.`)));
  } catch (err) {
    console.warn(`[faction-bot] Could not open a ${t.label}: ${err.message}`);
    return i.editReply(v2(notice('error', 'Couldn\'t open your ticket', `Please tell faction staff: \`${trunc(err.message, 200)}\``)));
  }
}

const TICKET_STAFF = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks, P.ManageMessages];

async function createTicket(i, type, { answers, gangId, strikeN }) {
  const tk = TK();
  const guild = i.guild;
  const t = FACTION_TICKETS[type];
  const roles = staffRoles(guild);
  tk.counter += 1;
  const number = tk.counter;
  save();
  // the type's own category (made now if this is its only open ticket), then the channel inside it
  const channel = await locked(type, async () => {
    const parent = await categoryFor(guild, type);
    return guild.channels.create({
      name: `${t.prefix}-${pad(number)}`,
      type: ChannelType.GuildText,
      parent: parent.id,
      topic: `${t.label} • opened by ${i.user.tag} (${i.user.id})`,
      permissionOverwrites: [
        { id: guild.roles.everyone.id, deny: [P.ViewChannel] },
        { id: i.user.id, allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks] },
        { id: guild.members.me.id, allow: [...TICKET_STAFF, P.ManageChannels] },
        ...roles.map((id) => ({ id, allow: TICKET_STAFF })),
      ],
      reason: `Faction ticket #${number} opened by ${i.user.tag}`,
    });
  });
  const ticket = {
    userId: i.user.id, type, number, openedAt: Date.now(), claimedBy: null, messageId: null, answers, gangId, strikeN, decision: null,
  };
  tk.open[channel.id] = ticket;
  save();
  const msg = await channel.send({
    ...v2(ticketCard(ticket, { user: i.user, member: i.member, guild })),
    allowedMentions: { users: [ticket.userId], roles },
  });
  ticket.messageId = msg.id;
  save();
  const gang = gangId ? gangById(gangId) : null;
  flog(t.log, logCard(t.log, `${kindOf(ticket)} #${pad(number)} Opened • ${t.label}`, t.icon)
    .section([
      `${e('staff')} **By:** ${userLine(i.user)}`,
      `${e('hash')} **Channel:** ${channel} \`#${channel.name}\``,
      `${e('calendar')} **Account age:** ${dur(Date.now() - i.user.createdTimestamp)}`,
      gang ? `${e('flag')} **Gang:** ${clean(gang.name)} • ${tierLine(gang)}${strikeN ? ` • strike #${strikeN}` : ''}` : null,
    ], { thumbnail: avatar(i.user) })
    .text(answers.length ? answers.map((a) => `**${a.label}**\n> ${clean(trunc(a.value, 300)).replace(/\n/g, '\n> ')}`).join('\n') : null));
  return channel;
}

// ── The card inside the ticket ────────────────────────────────
/** An appeal's strike: { gang, strike, live } (null when the gang or strike can't be found) */
function appealStrike(ticket) {
  const gang = ticket.gangId ? gangById(ticket.gangId) : null;
  const strike = gang?.strikes?.find((s) => s.n === ticket.strikeN) ?? null;
  return gang && strike ? { gang, strike, live: strikeLive(strike) } : null;
}

/** What the bot knows about the gang (and strike) a ticket is about */
function gangLines(ticket) {
  if (ticket.type === 'application') {
    if (ticket.decision) return [];
    const name = answerOf(ticket, 'name');
    const taken = name ? gangByName(name) : null;
    const current = gangOf(ticket.userId);
    return [
      applicationBlocksLine(ticket),
      taken ? `${e('warning')} There's already a gang called **${clean(taken.name)}**: pick another name when you accept it.` : null,
      current ? `${e('warning')} <@${ticket.userId}> is in **${clean(current.name)}** now. They have to leave it before this can be accepted.` : null,
    ].filter(Boolean);
  }
  const typed = answerOf(ticket, 'gang');
  const gang = ticket.gangId ? gangById(ticket.gangId) : null;
  const lines = [];
  if (gang) lines.push(`${e('flag')} **Gang:** ${clean(gang.name)} • ${tierLine(gang)} • ${activeStrikes(gang).length}/${F().strikeLimit} strikes${gang.leaderId ? ` • ${e('crown')} <@${gang.leaderId}>` : ''}`);
  else if (ticket.gangId) lines.push(`${e('flag')} **Gang:** *disbanded since the ticket opened*`);
  else if (typed && !/^(none|no|nope|n\/?a|-+|idk)$/i.test(typed)) lines.push(`${e('info')} No gang matches "${clean(trunc(typed, 40))}". See every gang with \`/gang\` → **All gangs**.`);
  if (ticket.type === 'appeal' && gang) {
    const found = appealStrike(ticket);
    const s = found?.strike;
    lines.push(s
      ? `${e('scale')} **Strike #${s.n}:** ${clean(trunc(s.reason, 200))} • by <@${s.by}> ${ts(s.at, 'D')} • ${s.removed ? 'taken back' : found.live ? '**active**' : 'expired'}`
      : `${e('warning')} ${clean(gang.name)} has no strike #${ticket.strikeN ?? '?'}: check the gang's strikes in \`/gang\`.`);
  }
  return lines;
}

function decisionLines(ticket) {
  const d = ticket.decision;
  if (!d) return [];
  if (ticket.type === 'appeal') return [`${e('check')} **Appeal accepted** by <@${d.by}> ${ts(d.at)}: strike #${ticket.strikeN} was taken back.`];
  if (d.accepted) {
    const gang = gangById(d.gangId);
    return [`${e('check')} **Accepted** by <@${d.by}> ${ts(d.at)} • **${clean(gang?.name ?? d.name)}**${gang && gangHome(gang) ? ` is ready: ${gangHome(gang)}` : ''}${d.blocks ? ` • ${e('map')} ${d.blocks} block(s) claimed` : ''}`];
  }
  return [`${e('cross')} **Denied** by <@${d.by}> ${ts(d.at)}${d.reason ? `\n> ${clean(d.reason).replace(/\n/g, '\n> ')}` : ''}`];
}

function buttonsFor(ticket) {
  const claim = btn('fticket:claim', ticket.claimedBy ? 'Claimed' : 'Claim', {
    style: ticket.type === 'application' ? ButtonStyle.Secondary : ButtonStyle.Danger, emoji: 'bookmark', disabled: !!ticket.claimedBy,
  });
  const close = btn('fticket:close', 'Close', { emoji: 'lock' });
  const transcript = btn('fticket:transcript', 'Transcript', { emoji: 'file' });
  if (ticket.type === 'application') {
    const d = ticket.decision;
    return [
      btn('fticket:accept', d?.accepted ? 'Accepted' : 'Accept', { style: ButtonStyle.Danger, emoji: 'check', disabled: !!d }),
      btn('fticket:deny', d && !d.accepted ? 'Denied' : 'Deny', { emoji: 'cross', disabled: !!d }),
      claim, close, transcript,
    ];
  }
  if (ticket.type === 'appeal' && !ticket.decision && appealStrike(ticket)?.live) {
    return [claim, btn('fticket:unstrike', `Take strike #${ticket.strikeN} back`, { emoji: 'check' }), close, transcript];
  }
  return [claim, close, transcript];
}

export function ticketCard(ticket, { user = null, member = null, guild = null } = {}) {
  const t = FACTION_TICKETS[ticket.type];
  const card = new Card().title(`${t.label} • #${pad(ticket.number)}`, t.icon, `Opened ${ts(ticket.openedAt)}`);
  card.section([
    `${e('staff')} **Opened by:** <@${ticket.userId}>${user ? ` \`${user.tag ?? user.username}\`` : ''}`,
    user?.createdTimestamp ? `${e('calendar')} **Account created** ${ts(user.createdTimestamp, 'D')}${member?.joinedTimestamp ? ` • **joined** ${ts(member.joinedTimestamp)}` : ''}` : null,
    ticket.claimedBy ? `${e('bookmark')} **Claimed by** <@${ticket.claimedBy}>` : `${e('clock')} Waiting for faction staff…`,
  ], { thumbnail: avatar(user) });
  const about = gangLines(ticket);
  if (about.length) card.text(about);
  if (ticket.answers?.length) {
    card.sep().text(ticket.answers.map((a) => `**${a.label}**\n${a.value.split('\n').map((l) => `> ${clean(l)}`).join('\n')}`).join('\n'));
  }
  const decided = decisionLines(ticket);
  if (decided.length) card.sep().text(decided);
  card.sep().text([
    `<@${ticket.userId}> ${staffRoles(guild).map((id) => `<@&${id}>`).join(' ')}`.trim(),
    `-# ${e('warning')} Please don't ping faction staff. We'll be with you as soon as we can.`,
  ]);
  card.buttons(buttonsFor(ticket));
  if (ticket.type === 'application' && !ticket.decision) card.buttons(applicationBlocksButton()); // blocks.js
  return card;
}

async function cardFor(i, ticket) {
  const user = await i.client.users.fetch(ticket.userId).catch(() => null);
  const member = i.guild.members.cache.get(ticket.userId) ?? null;
  return ticketCard(ticket, { user, member, guild: i.guild });
}

/** Re-renders the card at the top of an open ticket (blocks.js: after the blocks picked in an application change) */
export async function refreshTicketCard(client, channelId) {
  const ticket = TK().open[channelId];
  if (!client || !ticket?.messageId) return false;
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel?.messages) return false;
  const user = await client.users.fetch(ticket.userId).catch(() => null);
  const member = channel.guild?.members?.cache?.get(ticket.userId) ?? null;
  return !!(await channel.messages.edit(ticket.messageId, v2(ticketCard(ticket, { user, member, guild: channel.guild }))).catch(() => null));
}

// ── Claim / accept / deny / appeals ───────────────────────────
async function claim(i) {
  const ticket = TK().open[i.channelId];
  if (!ticket) return notTicket(i);
  if (!isFactionStaff(i.member)) return staffOnly(i);
  if (ticket.claimedBy) return reply(i, 'info', 'Already claimed', `<@${ticket.claimedBy}> is handling this ticket.`);
  ticket.claimedBy = i.user.id;
  save();
  await i.update(v2(await cardFor(i, ticket)));
  await i.channel.send(v2(new Card(Red.light).text(`${e('bookmark')} ${i.user} claimed this ticket and will help you.`))).catch(() => null);
  flog(logOf(ticket), logCard(logOf(ticket), `${kindOf(ticket)} #${pad(ticket.number)} Claimed`, 'bookmark').text([
    `${e('crown')} **Staff:** ${userLine(i.user)}`,
    `${e('hash')} **Channel:** <#${i.channelId}>`,
    `${e('clock')} **Waited:** ${dur(Date.now() - ticket.openedAt)}`,
  ]));
  return null;
}

/** The application in this channel that staff can accept or deny: { ticket }, or { error: [kind, title, text] } */
function application(i) {
  const ticket = TK().open[i.channelId];
  if (!ticket || ticket.type !== 'application') return { error: ['error', 'Not an open application', 'This channel is not an open gang application any more.'] };
  if (!isFactionStaff(i.member)) return { error: ['error', 'Faction staff only', 'Only faction staff can accept or deny applications.'] };
  if (ticket.decision) {
    return { error: ['info', 'Already decided', `This application was already ${ticket.decision.accepted ? 'accepted' : 'denied'} by <@${ticket.decision.by}>.`] };
  }
  return { ticket };
}

function acceptForm(ticket) {
  const name = answerOf(ticket, 'name') ?? '';
  const input = new TextInputBuilder().setCustomId('name').setStyle(SHORT).setRequired(true).setMinLength(2).setMaxLength(32);
  if (name.length >= 2) input.setValue(name.slice(0, 32));
  return new ModalBuilder().setCustomId('fticketform:accept').setTitle(`Accept application #${pad(ticket.number)}`).addLabelComponents(
    new LabelBuilder().setLabel('Gang name').setDescription('Change it if it\'s taken or needs fixing').setTextInputComponent(input),
    new LabelBuilder().setLabel('Role colour (optional)').setDescription('A hex code, like #ff2d2d')
      .setTextInputComponent(new TextInputBuilder().setCustomId('color').setStyle(SHORT).setRequired(false).setMaxLength(7)),
  );
}

function denyForm(ticket) {
  return new ModalBuilder().setCustomId('fticketform:deny').setTitle(`Deny application #${pad(ticket.number)}`).addLabelComponents(
    new LabelBuilder().setLabel('Why is it denied?').setDescription('The applicant sees this')
      .setTextInputComponent(new TextInputBuilder().setCustomId('reason').setStyle(LONG).setRequired(true).setMaxLength(500)),
  );
}

const busy = new Set(); // applications being accepted right now (no double gangs from a double click)

async function acceptSubmit(i, client) {
  const { ticket, error } = application(i);
  if (error) return reply(i, ...error);
  const color = parseColor(field(i, 'color'));
  if (color === undefined) return reply(i, 'error', 'That\'s not a colour', 'Give the colour as a hex code, like `#ff2d2d`, or leave it empty.');
  if (busy.has(i.channelId)) return reply(i, 'info', 'Working on it', 'This application is being accepted right now.');
  busy.add(i.channelId);
  try {
    await i.deferUpdate();
    let res;
    try {
      res = await createGang(i.guild, {
        name: field(i, 'name'), leaderId: ticket.userId, color, by: i.user, application: pad(ticket.number), client,
      });
    } catch (err) {
      if (!(err instanceof GangError)) throw err;
      return i.followUp(v2(notice('error', 'Not accepted yet', err.message), { ephemeral: true }));
    }
    const { gang, warnings } = res;
    const blocks = claimApplicationBlocks(gang, ticket); // the blocks picked in the ticket that are still free
    ticket.decision = {
      accepted: true, by: i.user.id, at: Date.now(), gangId: gang.id, name: gang.name, blocks: blocks.got.length,
    };
    save();
    const blocksNote = blocks.got.length
      ? `${e('map')} **Blocks:** ${blocks.got.length} claimed ${aroundText(blocks.got)}${blocks.taken.length ? ` • ${blocks.taken.length} picked block(s) were another gang's by now` : ''}${blocks.over.length ? ` • ${blocks.over.length} more than a gang can hold` : ''}. Change them with \`/gang\` → **Draw turf**.`
      : `${e('map')} **Blocks:** ${blocks.taken.length ? 'every block picked was another gang\'s by now. ' : ''}Draw your turf with \`/gang\` → **Draw turf**.`;
    await i.editReply(v2(await cardFor(i, ticket)));
    await i.channel.send({
      ...v2(pickerCard(gang, {
        title: `${gang.name} is ready`,
        note: [
          `${e('check')} <@${ticket.userId}> your gang was accepted by ${i.user}! You lead **${clean(gang.name)}**.`,
          `${e('chat')} **Channels:** ${gangHome(gang) ?? '*none*'}${gang.voiceId ? ` • ${e('voice')} <#${gang.voiceId}>` : ''} • ${e('tag')} <@&${gang.roleId}>`,
          blocksNote,
        ].join('\n'),
      })),
      allowedMentions: { users: [ticket.userId] },
    }).catch(() => null);
    const user = await client.users.fetch(ticket.userId).catch(() => null);
    await user?.send(v2(new Card(Red.light).title('Your gang application was accepted', 'check', i.guild.name).text([
      `${e('flag')} **${clean(gang.name)}** is yours. Your channels are in the **${clean(gang.name)}** category: start in ${gangHome(gang) ?? 'its chat'}.`,
      `${e('users')} Add your members with \`/gang\` → **Add members** (${tierLine(gang)}).`,
    ]))).catch(() => null);
    flog('faction_applications', logCard('faction_applications', `Application #${pad(ticket.number)} Accepted • ${gang.name}`, 'check').text([
      `${e('staff')} **Applicant:** <@${ticket.userId}>`,
      `${e('crown')} **Accepted by:** ${userLine(i.user)}`,
      `${e('flag')} **Gang:** ${clean(gang.name)} • ${gangHome(gang) ?? '*no channels*'} • ${tierLine(gang)}`,
      blocks.got.length ? `${e('map')} **Blocks:** ${blocks.got.length} claimed ${aroundText(blocks.got)}` : null,
      `${e('hash')} **Channel:** <#${i.channelId}>`,
    ]));
    if (warnings.length) await i.followUp(v2(notice('warn', 'Accepted, with a heads up', warnings.map((w) => `${e('warning')} ${w}`).join('\n')), { ephemeral: true }));
    return null;
  } finally {
    busy.delete(i.channelId);
  }
}

async function denySubmit(i, client) {
  const { ticket, error } = application(i);
  if (error) return reply(i, ...error);
  const reason = field(i, 'reason');
  await i.deferUpdate();
  ticket.decision = {
    accepted: false, by: i.user.id, at: Date.now(), reason,
  };
  save();
  await i.editReply(v2(await cardFor(i, ticket)));
  await i.channel.send({
    ...v2(new Card(Red.dark).text([
      `${e('cross')} <@${ticket.userId}> your gang application was denied by ${i.user}.`,
      reason ? `${e('file')} **Reason:** ${clean(reason)}` : null,
      '-# Faction staff will close this ticket. You can apply again later.',
    ])),
    allowedMentions: { users: [ticket.userId] },
  }).catch(() => null);
  const user = await client.users.fetch(ticket.userId).catch(() => null);
  await user?.send(v2(new Card(Red.dark).title('Your gang application was denied', 'cross', i.guild.name).text([
    `${e('flag')} **${clean(answerOf(ticket, 'name') ?? 'Your gang')}**`,
    reason ? `${e('file')} **Reason:** ${clean(reason)}` : null,
    '-# You can apply again later.',
  ]))).catch(() => null);
  flog('faction_applications', logCard('faction_applications', `Application #${pad(ticket.number)} Denied`, 'cross').text([
    `${e('staff')} **Applicant:** <@${ticket.userId}>`,
    `${e('crown')} **Denied by:** ${userLine(i.user)}`,
    `${e('flag')} **Gang name:** ${clean(answerOf(ticket, 'name') ?? '?')}`,
    reason ? `${e('file')} **Reason:** ${clean(reason)}` : null,
  ]));
  return null;
}

async function unstrike(i, client) {
  const ticket = TK().open[i.channelId];
  if (!ticket || ticket.type !== 'appeal') return notTicket(i);
  if (!isFactionStaff(i.member)) return staffOnly(i);
  const found = appealStrike(ticket);
  if (!found?.live || ticket.decision) return reply(i, 'info', 'Nothing to take back', 'That strike isn\'t active any more.');
  await i.deferUpdate();
  const res = await removeStrike(i.guild, found.gang, found.strike.n, { by: i.user, reason: `Strike appeal #${pad(ticket.number)}`, client });
  if (res.error) return i.followUp(v2(notice('error', 'Not taken back', res.error), { ephemeral: true }));
  ticket.decision = { accepted: true, by: i.user.id, at: Date.now() };
  save();
  await i.editReply(v2(await cardFor(i, ticket)));
  await i.channel.send({
    ...v2(new Card(Red.light).text(`${e('check')} <@${ticket.userId}> your appeal was accepted: ${i.user} took strike #${found.strike.n} on **${clean(found.gang.name)}** back.`)),
    allowedMentions: { users: [ticket.userId] },
  }).catch(() => null);
  flog('faction_appeals', logCard('faction_appeals', `Strike Appeal #${pad(ticket.number)} Accepted`, 'scale').text([
    `${e('staff')} **Appeal by:** <@${ticket.userId}>`,
    `${e('crown')} **Accepted by:** ${userLine(i.user)}`,
    `${e('flag')} Strike #${found.strike.n} on **${clean(found.gang.name)}** was taken back • ${activeStrikes(found.gang).length}/${F().strikeLimit} active now`,
  ]));
  return null;
}

// ── Close / transcript ────────────────────────────────────────
function askClose(i) {
  const ticket = TK().open[i.channelId];
  if (!ticket) return notTicket(i);
  if (i.user.id !== ticket.userId && !isFactionStaff(i.member)) return reply(i, 'error', 'Not allowed', 'Only the ticket owner or faction staff can close it.');
  return i.reply(v2(new Card(Red.rose).title('Close this ticket?', 'lock')
    .text('The channel will be deleted and a transcript saved.')
    .buttons(btn('fticket:closeyes', 'Close ticket', { style: ButtonStyle.Danger, emoji: 'lock' }), btn('fticket:closeno', 'Keep it open', { emoji: 'cross' })), { ephemeral: true }));
}

function messageText(m) {
  if (m.content) return m.content;
  const out = [];
  const walk = (c) => {
    if (!c) return;
    if (c.type === 10 && c.content) out.push(c.content);
    (c.components ?? []).forEach(walk);
    if (c.accessory) walk(c.accessory);
  };
  for (const c of m.components ?? []) walk(typeof c.toJSON === 'function' ? c.toJSON() : c);
  return out.join(' | ').replace(/\n/g, ' / ');
}

async function buildTranscript(channel, ticket) {
  const all = [];
  let before;
  for (let page = 0; page < 10; page++) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) }).catch(() => null);
    if (!batch?.size) break;
    all.push(...batch.values());
    before = batch.last()?.id;
    if (batch.size < 100) break;
  }
  const t = FACTION_TICKETS[ticket?.type] ?? { label: 'Faction ticket' };
  const iso = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
  return [
    `${config.brand} Factions — ${t.label} #${pad(ticket?.number ?? 0)} (#${channel.name})`,
    `Opened by user ${ticket?.userId ?? '?'} at ${ticket ? iso(ticket.openedAt) : '?'} • transcript made ${iso(Date.now())}`,
    '-'.repeat(72),
    ...all.sort((a, b) => a.createdTimestamp - b.createdTimestamp).map((m) => `[${iso(m.createdTimestamp)}] ${m.author?.tag ?? m.author?.username ?? 'unknown'}${m.author?.bot ? ' [BOT]' : ''}: ${messageText(m)}${m.attachments?.size ? ` [files: ${m.attachments.map((a) => a.url).join(' ')}]` : ''}`),
  ].join('\n');
}

async function closeTicket(i) {
  const channel = i.channel;
  const ticket = TK().open[channel.id];
  if (!ticket) return notTicket(i);
  if (i.user.id !== ticket.userId && !isFactionStaff(i.member)) return reply(i, 'error', 'Not allowed', 'Only the ticket owner or faction staff can close it.');
  const closing = notice('info', 'Closing…', 'Saving the transcript. This channel will be deleted in a few seconds.');
  if (i.isButton()) await i.update(v2(closing));
  else await i.reply(v2(closing, { ephemeral: true }));
  const t = FACTION_TICKETS[ticket.type];
  const name = `transcript-${t.prefix}-${pad(ticket.number)}.txt`;
  const data = Buffer.from(await buildTranscript(channel, ticket), 'utf8');
  delete TK().open[channel.id];
  save();

  const d = ticket.decision;
  flog(t.log, logCard(t.log, `${kindOf(ticket)} #${pad(ticket.number)} Closed • ${t.label}`, 'lock')
    .text([
      `${e('staff')} **Opened by:** <@${ticket.userId}>`,
      `${e('crown')} **Closed by:** ${userLine(i.user)}${ticket.claimedBy ? ` • **claimed by** <@${ticket.claimedBy}>` : ''}`,
      `${e('clock')} **Open for:** ${dur(Date.now() - ticket.openedAt)}`,
      ticket.type === 'application' ? `${e('flag')} **Decision:** ${d ? `${d.accepted ? `accepted (${clean(gangById(d.gangId)?.name ?? d.name ?? 'gang')})` : 'denied'} by <@${d.by}>` : 'none (closed without accepting or denying)'}` : null,
    ])
    .file(name), { files: [{ name, data }] });

  const user = await i.client.users.fetch(ticket.userId).catch(() => null);
  await user?.send(v2(new Card().title('Your ticket was closed', t.icon, i.guild.name)
    .text([`${e('ticket')} **${t.label}** #${pad(ticket.number)}`, '-# Here is a copy of the conversation:'])
    .file(name), { files: [{ attachment: data, name }] })).catch(() => null);

  setTimeout(() => channel.delete(`Faction ticket closed by ${i.user.tag}`).catch(() => null), 5000);
  return null;
}

async function transcriptButton(i) {
  if (!isFactionStaff(i.member)) return staffOnly(i);
  const ticket = TK().open[i.channelId];
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const name = `transcript-${FACTION_TICKETS[ticket?.type]?.prefix ?? 'ticket'}-${pad(ticket?.number ?? 0)}.txt`;
  const data = Buffer.from(await buildTranscript(i.channel, ticket), 'utf8');
  return i.editReply(v2(new Card(Red.light).title('Transcript so far', 'file').file(name), { files: [{ attachment: data, name }] }));
}

// ── Routing ───────────────────────────────────────────────────
export const onComponent = {
  fticket: (i, client, [what, type]) => {
    switch (what) {
      case 'open': return startOpen(i, i.values?.[0]);
      case 'new': return startOpen(i, type); // the Apply for a gang button
      case 'claim': return claim(i);
      case 'accept':
      case 'deny': {
        const { ticket, error } = application(i);
        if (error) return reply(i, ...error);
        return i.showModal(what === 'accept' ? acceptForm(ticket) : denyForm(ticket));
      }
      case 'unstrike': return unstrike(i, client);
      case 'close': return askClose(i);
      case 'closeyes': return closeTicket(i);
      case 'closeno': return i.update(v2(notice('info', 'Kept open', 'The ticket stays open.')));
      case 'transcript': return transcriptButton(i);
      default: return null;
    }
  },
  fticketform: onForm,
};

/** On startup: forget tickets whose channel was deleted while the bot was off, and delete empty ticket categories */
export async function ready(client) {
  let changed = false;
  for (const id of Object.keys(TK().open)) {
    if (!client.channels.cache.has(id)) {
      delete TK().open[id];
      changed = true;
    }
  }
  if (changed) save();
  for (const guild of client.guilds.cache.values()) {
    for (const id of ticketCategoryIds()) {
      if (guild.channels.cache.has(id)) await tidyCategory(guild, id);
    }
  }
}

export function register(client) {
  client.on(Events.ChannelDelete, factionHandler('ticket channel deleted', async (channel) => {
    if (channel.type === ChannelType.GuildCategory) {
      if (typeOfCategory(channel.id)) forgetCategory(channel.id);
      return;
    }
    // a ticket channel is gone (closed, or deleted by hand): its category goes too once it's empty
    if (channel.parentId && channel.guild) await tidyCategory(channel.guild, channel.parentId).catch(() => null);
    const ticket = TK().open[channel.id];
    if (!ticket) return;
    delete TK().open[channel.id];
    save();
    flog(logOf(ticket), logCard(logOf(ticket), `${kindOf(ticket)} #${pad(ticket.number)} Deleted`, 'trash')
      .text(`${e('hash')} \`#${channel.name}\` was deleted without being closed (no transcript).`));
  }));
}
