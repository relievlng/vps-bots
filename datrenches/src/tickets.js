// Ticket system (main bot).
// /setup tickets posts a "Select a category" panel. Picking a category asks a few questions (a pop-up
// form) and opens a private ticket channel for that member + your staff role. Donation tickets look the
// member up on Tebex so they can pick the exact product they bought. Staff can Claim / Close / get a
// Transcript; when a ticket closes the transcript goes to the staff bot's ticket log and to the member.
// Each ticket type opens in its own Discord category (「🚨」Player Reports, …). The category is made when a
// ticket of that type opens and deleted again when its last ticket closes, so it only exists while needed.
// Dev tickets: a second panel (/setup devtickets; the first start posts it by itself in 🎫・dev-tickets in your
// Development category) for the developers: clothing, cars, guns, mapping, bots, server. A dev ticket is shared with
// the dev team role and the type's own developer role (Clothing Developer, …), not with the ticket staff role; they all
// open in 「🛠️」Dev Tickets and are logged in the staff Discord's 🛠️》dev-tickets. Claim / Close / Transcript and /ticket
// work the same in both.
// Ban appeals: the ban ID is looked up in the logged txAdmin and Luxu bans, and the screenshots and clips the ban kept
// (evidence.js) are posted in the ticket with the reason, so the player sees why they were banned.
import fs from 'node:fs';
import path from 'node:path';
import {
  ButtonStyle, ChannelType, Events, InteractionContextType, LabelBuilder, MessageFlags, ModalBuilder,
  PermissionFlagsBits, SlashCommandBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { config, mainGuild } from './config.js';
import { db, save } from './store.js';
import { e, eObj } from './emojis.js';
import { banEvidence, evidenceFile, evidenceSummary } from './evidence.js';
import { askForFeedback } from './feedback.js';
import { logCard, sendLog } from './logs.js';
import { findBan, historyLines, recordsForDiscord } from './staff.js';
import { findPurchases, getPayment, tebexEnabled } from './tebex.js';
import {
  btn, Card, Colors, linkBtn, notice, reply, v2,
} from './ui.js';
import {
  avatar, clean, dur, trunc, ts, userLine,
} from './util.js';

const P = PermissionFlagsBits;
const LONG = TextInputStyle.Paragraph;
const SHORT = TextInputStyle.Short;

// The categories in the menu. Questions become the pop-up form (max 5, labels max 45 characters).
// category = the Discord category its ticket channels open in (made when needed, deleted when empty).
export const TICKET_TYPES = {
  support: {
    label: 'General Support', icon: 'ticket', prefix: 'support', category: '「🎫」General Support', desc: 'Click on this option to create a general support ticket',
    questions: [{ id: 'issue', label: 'What do you need help with?', style: LONG, max: 1000 }],
  },
  report: {
    label: 'Player Report', icon: 'report', prefix: 'report', category: '「🚨」Player Reports', desc: 'Click on this option to create a player report ticket',
    questions: [
      { id: 'who', label: 'Who are you reporting? (name / server ID)', style: SHORT, max: 100 },
      { id: 'what', label: 'What happened?', style: LONG, max: 1000 },
      { id: 'evidence', label: 'Evidence (clip / video links)', style: LONG, max: 500, optional: true },
    ],
  },
  female: {
    label: 'Female Verification', icon: 'flower', prefix: 'verify', category: '「🌸」Female Verification', desc: 'Click on this option to get female verified',
    questions: [
      { id: 'ign', label: 'Your in-game name', style: SHORT, max: 60 },
      { id: 'when', label: 'When are you free for a quick voice check?', style: SHORT, max: 100, optional: true },
    ],
  },
  donation: {
    label: 'Donation Ticket', icon: 'coins', prefix: 'donation', category: '「💸」Donations', desc: 'Click on this option to get support with donations',
    questions: [{ id: 'issue', label: 'What do you need help with?', style: LONG, max: 1000 }],
  },
  appeal: {
    label: 'Ban Appeal Ticket', icon: 'stop', prefix: 'appeal', category: '「🛑」Ban Appeals', desc: 'Click on this option to create a ban appeal ticket',
    questions: [
      {
        id: 'banId', label: 'Your ban ID', style: SHORT, min: 4, max: 32, placeholder: 'e.g. B4TX-9KQ2',
        desc: 'It\'s on the message you get when you try to join the server',
      },
      { id: 'ign', label: 'Your in-game name', style: SHORT, max: 60 },
      { id: 'reason', label: 'Why were you banned?', style: LONG, max: 500 },
      { id: 'why', label: 'Why should we unban you?', style: LONG, max: 1000 },
    ],
  },
};

// The dev ticket panel's menu. roles: the developer roles a ticket of this type is shared with and pings, found by their
// name (on top of the dev team role from /setup devtickets, or the role called "Development team").
const LINKS = { id: 'links', label: 'Pictures or clips (links)', style: LONG, max: 500, optional: true };
const ASK = 'What\'s wrong, or what do you need?';
export const DEV_TICKET_TYPES = {
  clothing: {
    label: 'Clothing', icon: 'shirt', prefix: 'clothing', desc: 'Clothing bugs, missing items or clothing requests', roles: /^clothing dev(eloper)?s?$/i,
    questions: [
      { id: 'what', label: 'What is it about?', style: SHORT, max: 100, placeholder: 'A bug, a missing item, a request…' },
      { id: 'item', label: 'Which item or outfit?', style: SHORT, max: 100, optional: true, placeholder: 'Its name, or where you found it' },
      { id: 'details', label: 'Tell us more', style: LONG, max: 1000 },
      LINKS,
    ],
  },
  cars: {
    label: 'Cars', icon: 'car', prefix: 'cars', desc: 'Car bugs, handling, or a car you want added', roles: /^(car|vehicle) dev(eloper)?s?$/i,
    questions: [
      { id: 'car', label: 'Which car?', style: SHORT, max: 100, placeholder: 'Its name or spawn code' },
      { id: 'details', label: ASK, style: LONG, max: 1000 },
      LINKS,
    ],
  },
  guns: {
    label: 'Guns', icon: 'gun', prefix: 'guns', desc: 'Gun bugs, or a gun you want added', roles: /^(gun|weapon) dev(eloper)?s?$/i,
    questions: [
      { id: 'gun', label: 'Which gun?', style: SHORT, max: 100 },
      { id: 'details', label: ASK, style: LONG, max: 1000 },
      LINKS,
    ],
  },
  mapping: {
    label: 'Mapping', icon: 'map', prefix: 'mapping', desc: 'Map bugs, MLOs, holes or falling through the map', roles: /^(mapping|map|mlo) dev(eloper)?s?$/i,
    questions: [
      { id: 'where', label: 'Where in the city?', style: SHORT, max: 100, placeholder: 'The place, street or postal' },
      { id: 'details', label: ASK, style: LONG, max: 1000 },
      LINKS,
    ],
  },
  bots: {
    label: 'Discord Bots', icon: 'robot', prefix: 'bots', desc: 'A bot not working, or an idea for the bots', roles: /^(discord dev(eloper)?s?|bot (manager|dev(eloper)?)s?)$/i,
    questions: [
      { id: 'bot', label: 'Which bot or command?', style: SHORT, max: 100, placeholder: 'e.g. the ticket panel, /lookup' },
      { id: 'details', label: 'What happened, or what is your idea?', style: LONG, max: 1000 },
      LINKS,
    ],
  },
  server: {
    label: 'Server & Scripts', icon: 'server', prefix: 'server', desc: 'In-game bugs, broken scripts or server problems', roles: null,
    questions: [
      { id: 'what', label: 'Which script or part of the city?', style: SHORT, max: 100, placeholder: 'e.g. phone, garage, inventory' },
      { id: 'details', label: 'What happened?', style: LONG, max: 1000, placeholder: 'What you did, what you expected, and what happened instead' },
      { id: 'when', label: 'When did it happen?', style: SHORT, max: 100, optional: true },
      LINKS,
    ],
  },
  other: {
    label: 'Something Else', icon: 'sparkle', prefix: 'dev', desc: 'Anything else for the development team', roles: null,
    questions: [{ id: 'details', label: 'What do you need from the developers?', style: LONG, max: 1000 }, LINKS],
  },
};
const DEV_CATEGORY = '「🛠️」Dev Tickets'; // every dev ticket opens here (never "Development": that's the changelog channels)
const DEV_TEAM = /^dev(elopment|elopers?)? team$/i; // the dev team role when /setup devtickets didn't pick one

const T = () => db.tickets;
const D = () => T().dev; // the dev ticket panel: { channelId, messageId, roleId, counter, autoPosted }
const pad = (n) => String(n).padStart(4, '0');
const isDev = (type) => Object.hasOwn(DEV_TICKET_TYPES, type ?? '');
const typeOf = (type) => (isDev(type) ? DEV_TICKET_TYPES[type] : (Object.hasOwn(TICKET_TYPES, type ?? '') && TICKET_TYPES[type]) || null);
const logOf = (type) => (isDev(type) ? 'dev_tickets' : 'tickets');
const groupOf = (type) => (isDev(type) ? 'dev' : type); // the category a type's tickets share
const openTicketsOf = (guild, userId) => Object.entries(T().open).filter(([id, t]) => t.userId === userId && guild.channels.cache.has(id));

/** Roles that must never see tickets: everyone has them, or anyone can give them to themselves */
function publicRoles(guild) {
  return new Set([
    guild.id, db.verify.roleId, db.verify.unverifiedRoleId, db.vouch.roleId,
    ...Object.values(db.reactionRoles ?? {}).flatMap((p) => (p.roles ?? []).map((r) => r.roleId)),
  ].filter(Boolean));
}

/** The dev team: the role /setup devtickets picked, or the one called "Development team" */
function devTeam(guild) {
  const picked = D().roleId ? guild.roles.cache.get(D().roleId) : null;
  if (picked) return picked;
  const open = publicRoles(guild);
  return guild.roles.cache.find((r) => DEV_TEAM.test(r.name) && !r.managed && !open.has(r.id)) ?? null;
}

/** Who sees, handles and gets pinged for a ticket of this type: the ticket staff role, or the dev team + the type's developers */
function handlerRoles(guild, type) {
  if (!isDev(type)) return T().staffRoleId && guild.roles.cache.has(T().staffRoleId) ? [T().staffRoleId] : [];
  const pattern = DEV_TICKET_TYPES[type].roles;
  const open = publicRoles(guild);
  const own = pattern ? guild.roles.cache.filter((r) => pattern.test(r.name) && !r.managed && !open.has(r.id)).map((r) => r.id) : [];
  return [...new Set([devTeam(guild)?.id, ...own].filter(Boolean))];
}

/** Can this member claim / close / get the transcript of a ticket of this type? Dev tickets: their roles or Manage Server */
function isStaff(member, type = null, guild = member?.guild) {
  if (!member) return false;
  if (isDev(type)) return !!member.permissions?.has(P.ManageGuild) || (!!guild && handlerRoles(guild, type).some((id) => member.roles?.cache?.has(id)));
  return !!member.permissions?.has(P.ManageMessages) || (!!T().staffRoleId && !!member.roles?.cache?.has(T().staffRoleId));
}

// ── Ticket categories: one per type, only while it has tickets ──
const MAX_PER_CATEGORY = 50; // Discord's limit of channels in one category (a full one gets a "2")
const LEGACY_NAME = () => `${config.brand} Tickets`; // the single category older versions made
const managed = () => (T().typeCategories ??= {}); // type ("dev" for every dev ticket type) -> [category IDs]
const childCount = (guild, id) => guild.channels.cache.filter((c) => c.parentId === id).size;
const typeOfCategory = (id) => Object.keys(managed()).find((type) => managed()[type].includes(id)) ?? null;
const isLegacy = (guild, id) => !!id && id === T().categoryId && guild.channels.cache.get(id)?.name === LEGACY_NAME();

// Opening a ticket and tidying up its category take turns per type, so a ticket never lands in a category
// that is being deleted at that moment.
const locks = new Map();
function locked(key, fn) {
  const run = (locks.get(key) ?? Promise.resolve()).then(fn, fn);
  locks.set(key, run.catch(() => null));
  return run;
}

function forgetCategory(id) {
  for (const type of Object.keys(managed())) managed()[type] = managed()[type].filter((x) => x !== id);
  if (T().categoryId === id) T().categoryId = null;
  save();
}

/** The category this type's tickets open in: an existing one with room, or a new one (dev tickets all share one) */
async function categoryFor(guild, type) {
  const key = groupOf(type);
  const name = isDev(type) ? DEV_CATEGORY : TICKET_TYPES[type].category;
  const alive = (managed()[key] ?? []).map((id) => guild.channels.cache.get(id)).filter((c) => c?.type === ChannelType.GuildCategory);
  managed()[key] = alive.map((c) => c.id);
  const room = alive.find((c) => childCount(guild, c.id) < MAX_PER_CATEGORY);
  if (room) return room;
  // one with the right name that the bot lost track of (e.g. data/db.json was reset)
  const known = new Set(Object.values(managed()).flat());
  const adopt = guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && c.name === name && !known.has(c.id) && childCount(guild, c.id) < MAX_PER_CATEGORY);
  if (adopt) {
    managed()[key].push(adopt.id);
    save();
    return adopt;
  }
  // the category shows the ticket staff role (dev tickets: the dev team); each ticket adds its own people and roles
  const team = isDev(type) ? [devTeam(guild)?.id].filter(Boolean) : handlerRoles(guild, type);
  const category = await guild.channels.create({
    name: alive.length ? `${name} ${alive.length + 1}` : name,
    type: ChannelType.GuildCategory,
    permissionOverwrites: [
      { id: guild.roles.everyone.id, deny: [P.ViewChannel] },
      { id: guild.members.me.id, allow: [P.ViewChannel, P.ManageChannels, P.SendMessages] },
      ...team.map((id) => ({ id, allow: [P.ViewChannel] })),
    ],
    reason: `${isDev(type) ? 'Dev' : TICKET_TYPES[type].label} tickets (deleted again when the last one closes)`,
  });
  managed()[key].push(category.id);
  save();
  return category;
}

/** A channel left a ticket category: delete the category if no tickets are left in it */
function tidyCategory(guild, categoryId) {
  const type = typeOfCategory(categoryId) ?? (isLegacy(guild, categoryId) ? 'legacy' : null);
  if (!type) return Promise.resolve();
  return locked(type, async () => {
    const category = guild.channels.cache.get(categoryId);
    if (!category) return forgetCategory(categoryId);
    if (childCount(guild, categoryId) > 0) return null;
    await category.delete('No open tickets left in this category').catch((err) => console.warn(`[tickets] Could not delete the empty category ${category.name}: ${err.message}`));
    return forgetCategory(categoryId);
  });
}

// ── Panel ─────────────────────────────────────────────────────
export function ticketPanel() {
  const card = new Card(Colors.primary).banner();
  card.title(`${config.brand} Support`, 'ticket', 'Pick a category below — a private ticket opens just for you');
  card.sep();
  card.text(Object.values(TICKET_TYPES).map((t) => `${e(t.icon)} **${t.label}**\n-# ${t.desc}`).join('\n'));
  card.sep();
  card.text(`${e('warning')} **Avoid repeatedly pinging staff** — we'll get to your ticket as soon as we can.`);
  card.select(new StringSelectMenuBuilder()
    .setCustomId('ticket:open')
    .setPlaceholder('Select a category')
    .addOptions(Object.entries(TICKET_TYPES).map(([value, t]) => ({ label: t.label, value, description: t.desc, emoji: eObj(t.icon) }))));
  return card;
}

/** The dev ticket panel: what the ticket is about, and where everything else goes */
export function devTicketPanel() {
  const card = new Card(Colors.primary).banner();
  card.title(`${config.brand} Development`, 'wrench', 'Pick what it\'s about — a private ticket opens with our developers');
  card.sep();
  card.text(Object.values(DEV_TICKET_TYPES).map((t) => `${e(t.icon)} **${t.label}**\n-# ${t.desc}`).join('\n'));
  card.sep();
  card.text([
    T().channelId ? `${e('ticket')} Anything else (help, reports, appeals, donations)? Use <#${T().channelId}>.` : null,
    `${e('warning')} **Avoid repeatedly pinging the developers** — they'll get to your ticket as soon as they can.`,
  ]);
  card.select(new StringSelectMenuBuilder()
    .setCustomId('ticket:open')
    .setPlaceholder('What is it about?')
    .addOptions(Object.entries(DEV_TICKET_TYPES).map(([value, t]) => ({ label: t.label, value, description: t.desc, emoji: eObj(t.icon) }))));
  return card;
}

// ── Pop-up form ───────────────────────────────────────────────
function form(type, { productKey = '', askTxn = false } = {}) {
  const t = typeOf(type);
  const modal = new ModalBuilder().setCustomId(`ticketform:${type}:${productKey}`.slice(0, 100)).setTitle(trunc(isDev(type) ? `Dev Ticket: ${t.label}` : t.label, 45));
  const labels = [];
  if (askTxn) {
    labels.push(new LabelBuilder().setLabel('Tebex transaction ID (tbx-…)').setDescription('In your Tebex receipt email')
      .setTextInputComponent(new TextInputBuilder().setCustomId('txn').setStyle(SHORT).setRequired(false).setMaxLength(64).setPlaceholder('tbx-a1b2c3d4e5f6-123456')));
  }
  for (const q of t.questions) {
    const input = new TextInputBuilder().setCustomId(q.id).setStyle(q.style).setRequired(!q.optional).setMaxLength(q.max);
    if (q.min) input.setMinLength(q.min);
    if (q.placeholder) input.setPlaceholder(q.placeholder);
    const label = new LabelBuilder().setLabel(q.label).setTextInputComponent(input);
    if (q.desc) label.setDescription(q.desc);
    labels.push(label);
  }
  return modal.addLabelComponents(...labels.slice(0, 5));
}

// ── Opening a ticket ──────────────────────────────────────────
async function startOpen(interaction, type) {
  const t = typeOf(type);
  if (!t) return reply(interaction, 'error', 'Unknown category', 'Pick one of the options in the menu.');
  if (!(isDev(type) ? D().channelId : T().channelId)) return reply(interaction, 'error', 'Tickets are not set up', `Staff need to run \`/setup ${isDev(type) ? 'devtickets' : 'tickets'}\` first.`);
  // up to 3 open tickets at once, counted apart for dev tickets and the other tickets
  const mine = openTicketsOf(interaction.guild, interaction.user.id).filter(([, x]) => isDev(x.type) === isDev(type));
  const same = mine.find(([, x]) => x.type === type);
  if (same) return reply(interaction, 'info', 'You already have one open', `Your ${t.label} is <#${same[0]}>.`);
  if (mine.length >= 3) return reply(interaction, 'warn', 'Too many open tickets', `Please finish one of these first: ${mine.map(([id]) => `<#${id}>`).join(' ')}`);
  if (type === 'donation') {
    // with Tebex connected: show their purchases; without it: just ask for the transaction ID
    return tebexEnabled() ? pickPurchase(interaction) : interaction.showModal(form('donation', { askTxn: true }));
  }
  return interaction.showModal(form(type));
}

/** Donation tickets: show the member's Tebex purchases so they can pick the product. */
async function pickPurchase(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  let products = [];
  let failed = false;
  try {
    products = await findPurchases(interaction.user, interaction.member);
  } catch (err) {
    failed = true;
    console.warn('[tickets] Tebex lookup failed:', err.message);
  }
  const card = new Card(Colors.primary);
  if (products.length) {
    const seen = new Set();
    const options = [];
    for (const p of products) {
      const value = `${p.txn}|${p.packageId}`.slice(0, 100);
      if (seen.has(value)) continue;
      seen.add(value);
      options.push({
        label: trunc(p.name, 100),
        value,
        description: trunc([p.amount != null ? `${p.amount} ${p.currency}`.trim() : null, p.date ? new Date(p.date).toDateString() : null, p.txn].filter(Boolean).join(' • '), 100),
        emoji: eObj('coins'),
      });
    }
    options.push({ label: 'Something else / not listed', value: 'other', description: 'Type your Tebex transaction ID instead', emoji: eObj('ticket') });
    card.title('Which purchase is this about?', 'coins')
      .text(`${e('check')} I found **${options.length - 1}** purchase${options.length === 2 ? '' : 's'} on Tebex for your account. Pick the one you need help with:`)
      .select(new StringSelectMenuBuilder().setCustomId('ticket:product').setPlaceholder('Select your purchase').addOptions(options));
  } else {
    card.title('Donation ticket', 'coins')
      .text(failed ? `${e('warning')} I couldn't reach Tebex right now.` : `${e('info')} I couldn't find a Tebex purchase linked to your account automatically.`)
      .text('-# Your transaction ID starts with **tbx-** and is in your Tebex receipt email.')
      .buttons(
        btn('ticket:txn', 'Enter transaction ID', { style: ButtonStyle.Primary, emoji: 'coins' }),
        btn('ticket:nopurchase', 'Open without one', { emoji: 'ticket' }),
      );
  }
  return interaction.editReply(v2(card));
}

async function onForm(interaction, client, [type, productKey]) {
  const t = typeOf(type);
  if (!t) return null;
  const field = (id) => {
    try {
      return interaction.fields.getTextInputValue(id)?.trim() || null;
    } catch {
      return null;
    }
  };
  if (openTicketsOf(interaction.guild, interaction.user.id).some(([, x]) => x.type === type)) {
    return reply(interaction, 'info', 'Already open', `You already have a ${t.label} open.`);
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  // ban IDs are compared in capitals without spaces (" b4tx-9kq2 " -> "B4TX-9KQ2")
  const banId = type === 'appeal' ? (field('banId') ?? '').toUpperCase().replace(/[^A-Z0-9-]/g, '') || null : null;
  const answers = t.questions.map((q) => ({ label: q.label, value: q.id === 'banId' ? banId : field(q.id) })).filter((a) => a.value);
  const ban = banId ? banInfo(banId) : null;
  let purchase = null;
  if (type === 'donation') {
    const [pickedTxn, packageId] = (productKey || '').split('|');
    const txn = pickedTxn || field('txn');
    if (txn) {
      const found = tebexEnabled() ? await getPayment(txn).catch(() => null) : null;
      purchase = found ? { ...found, verified: true, packageId: packageId || null } : { txn, verified: false };
    }
  }
  const channel = await createTicket(interaction, type, answers, purchase, ban);
  return interaction.editReply(v2(notice('ok', 'Ticket opened', `${e(t.icon)} Your ticket is ready: ${channel}\n-# Staff have been notified.`)));
}

const kind = (type) => (isDev(type) ? 'Dev Ticket' : 'Ticket');

async function createTicket(interaction, type, answers, purchase, ban = null) {
  const s = T();
  const guild = interaction.guild;
  const t = typeOf(type);
  const dev = isDev(type);
  const me = guild.members.me;
  const roles = handlerRoles(guild, type); // the ticket staff role, or the dev team + this type's developers
  const desk = dev ? D() : s; // dev tickets are numbered on their own
  desk.counter += 1;
  const number = desk.counter;
  // the type's own category (made now if this is its only open ticket), then the channel inside it
  const channel = await locked(groupOf(type), async () => {
    const parent = await categoryFor(guild, type);
    return guild.channels.create({
      name: `${t.prefix}-${pad(number)}`,
      type: ChannelType.GuildText,
      parent: parent.id,
      topic: `${dev ? 'Dev ticket: ' : ''}${t.label} • opened by ${interaction.user.tag} (${interaction.user.id})`,
      permissionOverwrites: [
        { id: guild.roles.everyone.id, deny: [P.ViewChannel] },
        { id: interaction.user.id, allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks] },
        { id: me.id, allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks, P.ManageChannels, P.ManageMessages] },
        ...roles.map((id) => ({ id, allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks, P.ManageMessages] })),
      ],
      reason: `${kind(type)} #${number} opened by ${interaction.user.tag}`,
    });
  });
  const ticket = {
    userId: interaction.user.id, type, number, openedAt: Date.now(), claimedBy: null, messageId: null, answers, purchase, ban, ...(dev ? { roles } : {}),
  };
  s.open[channel.id] = ticket;
  save();
  const msg = await channel.send({
    ...v2(ticketCard(ticket, interaction.user, interaction.member)),
    allowedMentions: { users: [ticket.userId], roles },
  });
  ticket.messageId = msg.id;
  save();
  const evidence = type === 'appeal' ? await postBanEvidence(channel, ticket).catch((err) => {
    console.warn(`[tickets] Could not post the ban's screenshots in #${channel.name}: ${err.message}`);
    return null;
  }) : null;
  // the log is in the staff Discord, where your community server's roles can't be mentioned: their names instead
  const roleNames = roles.map((id) => `@${clean(guild.roles.cache.get(id)?.name ?? id)}`).join(', ');
  await sendLog(null, logOf(type), logCard(logOf(type), `${kind(type)} #${pad(number)} Opened • ${t.label}`, t.icon)
    .section([
      `${e('staff')} **By:** ${userLine(interaction.user)}`,
      `${e('hash')} **Channel:** ${channel} \`#${channel.name}\``,
      `${e('calendar')} **Account age:** ${dur(Date.now() - interaction.user.createdTimestamp)}`,
      dev ? `${e('users')} **Sent to:** ${roleNames || 'admins only (no developer roles found)'}` : null,
    ], { thumbnail: avatar(interaction.user) })
    .text(answers.length ? answers.map((a) => `**${a.label}**\n> ${clean(trunc(a.value, 300)).replace(/\n/g, '\n> ')}`).join('\n') : null)
    .text(purchase ? purchaseLines(purchase) : null)
    .text(ban ? banLines(ban, ticket.userId) : null)
    .text(evidence ? evidenceLogLine(evidence) : null));
  return channel;
}

const MAX_UPLOAD = 9_500_000; // what one message can carry (Discord's limit is 10 MB)

/**
 * A ban appeal for a ban the logs saw: the screenshots and clips kept with the ban, posted in the ticket with the
 * reason so the player sees why they were banned. Not when the ban belongs to a different Discord account (that's
 * someone else's screen): staff see those in the ban log. Returns { shown, items, posted } for the ticket log, or null.
 */
async function postBanEvidence(channel, ticket) {
  const b = ticket.ban;
  if (!b?.found) return null;
  const items = banEvidence(b.id);
  if (!items.length) return null;
  if (b.discord && b.discord !== ticket.userId) return { shown: false, items };
  const media = [];
  const files = [];
  const recordings = [];
  let bytes = 0;
  for (const x of items) {
    if (x.kind === 'reaper') {
      if (x.url && media.length < 10) media.push(x.url);
      if (x.clipUrl) recordings.push(x.clipUrl);
      continue;
    }
    const file = evidenceFile(x);
    const size = file ? fs.statSync(file).size : 0;
    if (!file || media.length >= 10 || bytes + size > MAX_UPLOAD) continue; // too much for one message: the newest go
    bytes += size;
    const name = `${x.kind}-${files.length + 1}${path.extname(file)}`;
    files.push({ attachment: file, name });
    media.push(`attachment://${name}`);
  }
  if (!media.length && !recordings.length) return null;
  const card = new Card(Colors.magenta).title('Why you were banned', 'hammer', `Ban ID ${clean(b.id)}`).text([
    `${e('file')} **Reason:** ${clean(trunc(b.reason ?? 'none', 300))}`,
    `${e('clock')} **Banned**${b.at ? ` ${ts(b.at, 'f')}` : ''}${b.duration ? ` • **Duration:** ${clean(String(b.duration))}` : ''}`,
    `${e('camera')} What staff had of your screen when you were banned:`,
  ]).gallery(media);
  if (recordings.length) card.buttons(...recordings.slice(0, 5).map((u, n) => linkBtn(u, recordings.length > 1 ? `Screen recording ${n + 1}` : 'Screen recording', 'camera')));
  card.text('-# Staff will look at your appeal and answer here.');
  await channel.send(v2(card, { files }));
  return { shown: true, items, posted: media.length + recordings.length };
}

/** The ticket log's line about the ban's screenshots and clips */
function evidenceLogLine(ev) {
  if (!ev.shown) return `${e('warning')} The ban kept ${evidenceSummary(ev.items)}, **not shown in the ticket**: the ban belongs to a different Discord account. They're in the screenshot and Reaper logs from before the ban.`;
  return `${e('camera')} **Shown in the ticket:** ${evidenceSummary(ev.items)} kept with the ban`;
}

/** What the logs know about a txAdmin ban ID (saved with the ticket, so it shows what staff saw when it opened) */
function banInfo(banId) {
  const hit = findBan(banId);
  if (!hit) return { id: banId, found: false };
  const { record: r, action: a } = hit;
  return {
    id: banId, found: true, name: r.names?.[0] ?? null, license: r.license ?? null, discord: r.discord ?? null,
    reason: a.reason ?? null, by: a.by ?? null, at: a.at ?? null, duration: a.duration ?? null, revoked: a.revoked ?? null,
    panel: a.source === 'luxu' ? 'Luxu Admin' : 'txAdmin',
  };
}

function banLines(b, openerId) {
  if (!b.found) {
    return [
      `${e('hammer')} **Ban ID:** \`${clean(b.id)}\``,
      `${e('warning')} Not in the ban logs: the ban may be older than the logs, or the ID is mistyped. Check it in txAdmin.`,
    ];
  }
  return [
    `${e('hammer')} **Ban ID:** \`${clean(b.id)}\` • ${e('check')} **found in the ban logs**`,
    `${e('gamepad')} **Banned player:** \`${clean(b.name ?? 'unknown')}\`${b.license ? ` • \`license:${clean(b.license)}\`` : ''}`,
    `${e('crown')} **Banned by** ${b.by ? `${clean(b.by)} in ${b.panel ?? 'txAdmin'}` : clean(b.panel ?? 'txAdmin')}${b.at ? ` ${ts(b.at)}` : ''}${b.duration ? ` • **Duration:** ${clean(String(b.duration))}` : ''}`,
    `${e('file')} **Ban reason:** ${clean(trunc(b.reason ?? 'none', 200))}`,
    b.revoked ? `${e('unlock')} **Already revoked** by ${clean(b.revoked.by ?? '?')} ${ts(b.revoked.at)}` : null,
    b.discord && b.discord !== openerId ? `${e('warning')} **Heads up:** this ban is linked to a different Discord account (<@${b.discord}>).` : null,
  ];
}

// ── The card inside the ticket ────────────────────────────────
function fivemLines(userId) {
  const r = recordsForDiscord(userId)[0];
  if (!r) return [];
  return [`${e('gamepad')} **In-game:** \`${clean(r.names?.[0] ?? 'unknown')}\`${r.online ? ' • online now' : ` • last seen ${ts(r.lastSeen)}`}`, ...historyLines(r)];
}

function purchaseLines(p) {
  if (!p.verified) {
    return [
      `${e('coins')} **Transaction:** \`${clean(p.txn)}\``,
      tebexEnabled() ? `${e('warning')} Not found on Tebex — staff will check it manually.` : `${e('info')} Not checked automatically (Tebex isn't connected) — staff will check it.`,
    ];
  }
  const pkgs = p.packages ?? [];
  const chosen = pkgs.find((x) => x.id === p.packageId);
  return [
    `${e('coins')} **Purchase:** ${chosen ? `**${clean(chosen.name)}**` : pkgs.map((x) => `**${clean(x.name)}**`).join(', ') || '*no products*'}`,
    `${e('id')} \`${clean(p.txn)}\` • ${p.amount ?? '?'} ${clean(p.currency ?? '')} • ${p.date ? ts(p.date, 'D') : 'unknown date'}${p.buyer ? ` • buyer \`${clean(p.buyer)}\`` : ''}`,
    `${e('check')} **Verified on Tebex**${p.status != null ? ` — ${clean(String(p.status))}` : ''}`,
  ];
}

export function ticketCard(ticket, user, member) {
  const t = typeOf(ticket.type);
  const dev = isDev(ticket.type);
  const pings = dev ? ticket.roles ?? [] : [T().staffRoleId].filter(Boolean);
  const card = new Card(Colors.primary).title(dev ? `Dev Ticket • ${t.label} #${pad(ticket.number)}` : `${t.label} • #${pad(ticket.number)}`, t.icon, `Opened ${ts(ticket.openedAt)}`);
  card.section([
    `${e('staff')} **Opened by:** <@${ticket.userId}>${user ? ` \`${user.tag ?? user.username}\`` : ''}`,
    user?.createdTimestamp ? `${e('calendar')} **Account created** ${ts(user.createdTimestamp, 'D')}${member?.joinedTimestamp ? ` • **joined** ${ts(member.joinedTimestamp)}` : ''}` : null,
    ticket.claimedBy ? `${e('bookmark')} **Claimed by** <@${ticket.claimedBy}>` : `${e('clock')} Waiting for ${dev ? 'a developer' : 'a staff member'}…`,
  ], { thumbnail: avatar(user) });
  const fivem = fivemLines(ticket.userId);
  if (fivem.length) card.text(fivem);
  if (ticket.answers?.length) {
    card.sep().text(ticket.answers.map((a) => `**${a.label}**\n${a.value.split('\n').map((l) => `> ${clean(l)}`).join('\n')}`).join('\n'));
  }
  if (ticket.purchase) card.sep().text(purchaseLines(ticket.purchase));
  if (ticket.ban) card.sep().text(banLines(ticket.ban, ticket.userId));
  card.sep().text([
    [`<@${ticket.userId}>`, ...pings.map((id) => `<@&${id}>`)].join(' '),
    dev
      ? `-# ${e('warning')} Please don't ping the developers — they'll be with you as soon as they can.`
      : `-# ${e('warning')} Please don't ping staff — we'll be with you as soon as we can.`,
  ]);
  card.buttons(
    btn('ticket:claim', ticket.claimedBy ? 'Claimed' : 'Claim', { style: ButtonStyle.Primary, emoji: 'bookmark', disabled: !!ticket.claimedBy }),
    btn('ticket:close', 'Close', { emoji: 'lock' }),
    btn('ticket:transcript', 'Transcript', { emoji: 'file' }),
  );
  return card;
}

// ── Claim / close / transcript ────────────────────────────────
async function claim(interaction) {
  const ticket = T().open[interaction.channelId];
  if (!ticket) return reply(interaction, 'error', 'Not an open ticket', 'This channel is not an open ticket any more.');
  const dev = isDev(ticket.type);
  if (!isStaff(interaction.member, ticket.type, interaction.guild)) {
    return reply(interaction, 'error', dev ? 'Developers only' : 'Staff only', dev ? 'Only the developers can claim dev tickets.' : 'Only staff can claim tickets.');
  }
  if (ticket.claimedBy) return reply(interaction, 'info', 'Already claimed', `<@${ticket.claimedBy}> is handling this ticket.`);
  ticket.claimedBy = interaction.user.id;
  save();
  const user = await interaction.client.users.fetch(ticket.userId).catch(() => null);
  await interaction.update(v2(ticketCard(ticket, user, interaction.guild.members.cache.get(ticket.userId))));
  await interaction.channel.send(v2(new Card(Colors.light).text(`${e('bookmark')} ${interaction.user} claimed this ticket and will help you.`))).catch(() => null);
  return sendLog(null, logOf(ticket.type), logCard(logOf(ticket.type), `${kind(ticket.type)} #${pad(ticket.number)} Claimed`, 'bookmark')
    .text([`${e('crown')} **${dev ? 'Developer' : 'Staff'}:** ${userLine(interaction.user)}`, `${e('hash')} **Channel:** <#${interaction.channelId}>`, `${e('clock')} **Waited:** ${dur(Date.now() - ticket.openedAt)}`]));
}

function askClose(interaction) {
  const ticket = T().open[interaction.channelId];
  if (!ticket) return reply(interaction, 'error', 'Not an open ticket', 'This channel is not an open ticket any more.');
  if (interaction.user.id !== ticket.userId && !isStaff(interaction.member, ticket.type, interaction.guild)) {
    return reply(interaction, 'error', 'Not allowed', `Only the ticket owner or ${isDev(ticket.type) ? 'the developers' : 'staff'} can close it.`);
  }
  return interaction.reply(v2(new Card(Colors.orchid).title('Close this ticket?', 'lock')
    .text('The channel will be deleted and a transcript saved.')
    .buttons(btn('ticket:closeyes', 'Close ticket', { style: ButtonStyle.Primary, emoji: 'lock' }), btn('ticket:closeno', 'Keep it open', { emoji: 'cross' })), { ephemeral: true }));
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
  const t = typeOf(ticket?.type) ?? { label: 'Ticket' };
  const iso = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
  return [
    `${config.brand} — ${isDev(ticket?.type) ? 'Dev Ticket: ' : ''}${t.label} #${pad(ticket?.number ?? 0)} (#${channel.name})`,
    `Opened by user ${ticket?.userId ?? '?'} at ${ticket ? iso(ticket.openedAt) : '?'} • transcript made ${iso(Date.now())}`,
    '-'.repeat(72),
    ...all.sort((a, b) => a.createdTimestamp - b.createdTimestamp).map((m) => `[${iso(m.createdTimestamp)}] ${m.author?.tag ?? m.author?.username ?? 'unknown'}${m.author?.bot ? ' [BOT]' : ''}: ${messageText(m)}${m.attachments?.size ? ` [files: ${m.attachments.map((a) => a.url).join(' ')}]` : ''}`),
  ].join('\n');
}

async function closeTicket(interaction, reason = null) {
  const channel = interaction.channel;
  const ticket = T().open[channel.id];
  if (!ticket) return reply(interaction, 'error', 'Not an open ticket', 'This channel is not an open ticket any more.');
  const closing = notice('info', 'Closing…', 'Saving the transcript — this channel will be deleted in a few seconds.');
  if (interaction.isButton()) await interaction.update(v2(closing));
  else await interaction.reply(v2(closing));
  const t = typeOf(ticket.type);
  const dev = isDev(ticket.type);
  const name = `transcript-${t.prefix}-${pad(ticket.number)}.txt`;
  const data = Buffer.from(await buildTranscript(channel, ticket), 'utf8');
  delete T().open[channel.id];
  save();

  await sendLog(null, logOf(ticket.type), logCard(logOf(ticket.type), `${kind(ticket.type)} #${pad(ticket.number)} Closed • ${t.label}`, 'lock')
    .text([
      `${e('staff')} **Opened by:** <@${ticket.userId}>`,
      `${e('crown')} **Closed by:** ${userLine(interaction.user)}${ticket.claimedBy ? ` • **claimed by** <@${ticket.claimedBy}>` : ''}`,
      `${e('clock')} **Open for:** ${dur(Date.now() - ticket.openedAt)}`,
      reason ? `${e('file')} **Reason:** ${clean(reason)}` : null,
    ])
    .file(name), { files: [{ name, data }] });

  const user = await interaction.client.users.fetch(ticket.userId).catch(() => null);
  await user?.send(v2(new Card(Colors.primary).title('Your ticket was closed', t.icon, interaction.guild.name)
    .text([`${e('ticket')} **${dev ? `Dev Ticket: ${t.label}` : t.label}** #${pad(ticket.number)}`, reason ? `${e('file')} **Reason:** ${clean(reason)}` : null, '-# Here is a copy of the conversation:'])
    .file(name), { files: [{ attachment: data, name }] })).catch(() => null);

  // then ask them to rate the help they got (credited to whoever claimed it, or the staff member who closed it).
  // Not for dev tickets: the ratings are for the staff team.
  if (!dev) {
    const staffId = ticket.claimedBy ?? (interaction.user.id !== ticket.userId ? interaction.user.id : null);
    const staffMember = staffId ? await interaction.guild.members.fetch(staffId).catch(() => null) : null;
    await askForFeedback(interaction.client, {
      user, guildId: interaction.guildId, number: ticket.number, ticketName: `${t.label} #${pad(ticket.number)}`, type: ticket.type,
      staffId, staffName: staffMember?.displayName ?? null, openedAt: ticket.openedAt,
    });
  }

  setTimeout(() => channel.delete(`Ticket closed by ${interaction.user.tag}`).catch(() => null), 5000);
  return null;
}

async function transcriptButton(interaction) {
  const ticket = T().open[interaction.channelId];
  if (!isStaff(interaction.member, ticket?.type, interaction.guild)) {
    return reply(interaction, 'error', isDev(ticket?.type) ? 'Developers only' : 'Staff only', `Only ${isDev(ticket?.type) ? 'the developers' : 'staff'} can download transcripts.`);
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const name = `transcript-${typeOf(ticket?.type)?.prefix ?? 'ticket'}-${pad(ticket?.number ?? 0)}.txt`;
  const data = Buffer.from(await buildTranscript(interaction.channel, ticket), 'utf8');
  return interaction.editReply(v2(new Card(Colors.light).title('Transcript so far', 'file').file(name), { files: [{ attachment: data, name }] }));
}

// ── Commands ──────────────────────────────────────────────────
// (no category option: each ticket type opens in its own category, made when needed and deleted when empty)
export const setupTicketOptions = (s) => s.setName('tickets').setDescription('Post the ticket panel (Select a category)')
  .addChannelOption((o) => o.setName('channel').setDescription('Where to post the ticket panel').setRequired(true).addChannelTypes(ChannelType.GuildText))
  .addRoleOption((o) => o.setName('staff_role').setDescription('Role that can see and handle tickets').setRequired(true));

export const setupDevTicketOptions = (s) => s.setName('devtickets').setDescription('Post the dev ticket panel (clothing, cars, guns, mapping, bots, server)')
  .addChannelOption((o) => o.setName('channel').setDescription('Where to post the dev ticket panel').setRequired(true).addChannelTypes(ChannelType.GuildText))
  .addRoleOption((o) => o.setName('dev_role').setDescription('Your development team: sees and handles every dev ticket').setRequired(true));

/** Who each dev ticket type goes to: its developer roles (found by name) and the dev team */
function devRoutes(guild) {
  const team = devTeam(guild);
  return Object.entries(DEV_TICKET_TYPES).map(([type, t]) => {
    const who = [...handlerRoles(guild, type).filter((id) => id !== team?.id).map((id) => `<@&${id}>`), team ? `<@&${team.id}>` : null].filter(Boolean);
    return `${e(t.icon)} **${t.label}** → ${who.join(' + ') || '*admins only*'}`;
  });
}

/**
 * The first start with dev tickets: their panel goes in a new 🎫・dev-tickets channel in your community server's
 * Development category, with the category's permissions (whoever sees the category can use the menu but not type).
 * Only once: after that /setup devtickets moves it.
 */
async function autoDevPanel(client) {
  const guild = mainGuild(client);
  const category = guild?.channels.cache.find((c) => c.type === ChannelType.GuildCategory && /development/i.test(c.name));
  if (!category) return null; // no Development category (yet): tried again on the next start
  const d = D();
  d.autoPosted = true; // only ever once, even if something below fails
  save();
  const channel = guild.channels.cache.find((c) => c.parentId === category.id && c.type === ChannelType.GuildText && /dev-tickets$/i.test(c.name))
    ?? await guild.channels.create({
      name: '🎫・dev-tickets',
      type: ChannelType.GuildText,
      parent: category.id,
      topic: 'Open a ticket with the developers: clothing, cars, guns, mapping, bots and the server',
      permissionOverwrites: category.permissionOverwrites.cache.map((o) => ({ id: o.id, type: o.type, allow: o.allow, deny: o.deny })),
      reason: 'The dev ticket panel',
    });
  d.roleId ??= devTeam(guild)?.id ?? null;
  const msg = await channel.send(v2(devTicketPanel()));
  Object.assign(d, { channelId: channel.id, messageId: msg.id });
  save();
  console.log(`[tickets] Posted the dev ticket panel in #${channel.name}${d.roleId ? '' : ' (no "Development team" role: only admins and the developer roles see dev tickets until /setup devtickets picks one)'}`);
  return channel;
}

export const commands = [
  new SlashCommandBuilder()
    .setName('ticket')
    .setDescription('Manage the ticket you are in')
    .setDefaultMemberPermissions(P.ManageMessages)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) => s.setName('add').setDescription('Add someone to this ticket')
      .addUserOption((o) => o.setName('user').setDescription('Who to add').setRequired(true)))
    .addSubcommand((s) => s.setName('remove').setDescription('Remove someone from this ticket')
      .addUserOption((o) => o.setName('user').setDescription('Who to remove').setRequired(true)))
    .addSubcommand((s) => s.setName('close').setDescription('Close this ticket')
      .addStringOption((o) => o.setName('reason').setDescription('Why it is being closed').setMaxLength(300))),
];

const inTicket = (interaction) => T().open[interaction.channelId];

export const onCommand = {
  'setup.tickets': async (interaction) => {
    const channel = interaction.options.getChannel('channel', true);
    const role = interaction.options.getRole('staff_role', true);
    if (role.id === interaction.guild.id || role.id === db.verify.roleId) {
      return reply(interaction, 'error', 'Pick a staff role', 'That role is given to regular members, so everyone could read every ticket.');
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const s = T();
    if (s.channelId && s.messageId) {
      const old = await interaction.client.channels.fetch(s.channelId).catch(() => null);
      await old?.messages.delete(s.messageId).catch(() => null);
    }
    Object.assign(s, { channelId: channel.id, staffRoleId: role.id });
    const msg = await channel.send(v2(ticketPanel()));
    s.messageId = msg.id;
    save();
    return interaction.editReply(v2(notice('ok', 'Ticket panel posted', [
      `${e('ticket')} ${channel} • staff: ${role}`,
      `${e('list')} Each type opens in its own category (like **${TICKET_TYPES.report.category}**), made when a ticket opens and deleted when its last ticket closes.`,
      tebexEnabled()
        ? `${e('coins')} Tebex is connected — donation tickets show the member's purchases.`
        : `${e('coins')} Add \`TEBEX_SECRET\` to .env so donation tickets can find Tebex purchases.`,
    ].join('\n'))));
  },
  'setup.devtickets': async (interaction) => {
    const channel = interaction.options.getChannel('channel', true);
    const role = interaction.options.getRole('dev_role', true);
    if (publicRoles(interaction.guild).has(role.id)) {
      return reply(interaction, 'error', 'Pick your dev team role', 'Regular members have that role (or can give it to themselves), so everyone could read every dev ticket.');
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const d = D();
    if (d.channelId && d.messageId) {
      const old = await interaction.client.channels.fetch(d.channelId).catch(() => null);
      await old?.messages.delete(d.messageId).catch(() => null);
    }
    Object.assign(d, { channelId: channel.id, roleId: role.id, autoPosted: true });
    const msg = await channel.send(v2(devTicketPanel()));
    d.messageId = msg.id;
    save();
    return interaction.editReply(v2(notice('ok', 'Dev ticket panel posted', [
      `${e('wrench')} ${channel} • dev team: ${role}`,
      ...devRoutes(interaction.guild),
      `-# Developer roles are found by name (like **Clothing Developer**). Dev tickets open in **${DEV_CATEGORY}** (made when one opens, deleted when the last one closes) and are logged in the staff Discord's 🛠️》dev-tickets.`,
    ].join('\n'))));
  },
  'ticket.add': async (interaction) => {
    if (!inTicket(interaction)) return reply(interaction, 'error', 'Not a ticket', 'Use this inside a ticket channel.');
    const user = interaction.options.getUser('user', true);
    await interaction.channel.permissionOverwrites.edit(user.id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true }, { reason: `Added by ${interaction.user.tag}` });
    return interaction.reply({ ...v2(notice('ok', 'Added to the ticket', `${user} can now see this ticket.`)), allowedMentions: { users: [user.id] } });
  },
  'ticket.remove': async (interaction) => {
    const ticket = inTicket(interaction);
    if (!ticket) return reply(interaction, 'error', 'Not a ticket', 'Use this inside a ticket channel.');
    const user = interaction.options.getUser('user', true);
    if (user.id === ticket.userId) return reply(interaction, 'error', 'That\'s the owner', 'Close the ticket instead of removing its owner.');
    await interaction.channel.permissionOverwrites.delete(user.id, `Removed by ${interaction.user.tag}`);
    return interaction.reply(v2(notice('ok', 'Removed from the ticket', `${user} can no longer see this ticket.`)));
  },
  'ticket.close': (interaction) => (inTicket(interaction)
    ? closeTicket(interaction, interaction.options.getString('reason'))
    : reply(interaction, 'error', 'Not a ticket', 'Use this inside a ticket channel.')),
};

export const onComponent = {
  ticket: (interaction, client, [what, type]) => {
    switch (what) {
      case 'open': return startOpen(interaction, interaction.values[0]);
      case 'new': return startOpen(interaction, type); // a button for one category, e.g. Female Verification on the vouch panel
      case 'product': {
        const value = interaction.values[0];
        return interaction.showModal(value === 'other' ? form('donation', { askTxn: true }) : form('donation', { productKey: value }));
      }
      case 'txn': return interaction.showModal(form('donation', { askTxn: true }));
      case 'nopurchase': return interaction.showModal(form('donation'));
      case 'claim': return claim(interaction);
      case 'close': return askClose(interaction);
      case 'closeyes': return closeTicket(interaction);
      case 'closeno': return interaction.update(v2(notice('info', 'Kept open', 'The ticket stays open.')));
      case 'transcript': return transcriptButton(interaction);
      default: return null;
    }
  },
  ticketform: onForm,
};

/**
 * On startup: re-render the ticket panels (emoji / brand changes), post the dev ticket panel the first time, and delete
 * ticket categories with no tickets left.
 */
export async function ready(client) {
  const s = T();
  if (s.channelId && s.messageId) {
    const channel = await client.channels.fetch(s.channelId).catch(() => null);
    await channel?.messages.edit(s.messageId, v2(ticketPanel())).catch(() => null);
  }
  if (D().channelId && D().messageId) {
    const channel = await client.channels.fetch(D().channelId).catch(() => null);
    await channel?.messages.edit(D().messageId, v2(devTicketPanel())).catch(() => null);
  } else if (!D().autoPosted) {
    await autoDevPanel(client).catch((err) => console.warn(`[tickets] Could not post the dev ticket panel: ${err.message}`));
  }
  for (const guild of client.guilds.cache.values()) {
    const ids = [...Object.values(managed()).flat(), ...(s.categoryId ? [s.categoryId] : [])];
    for (const id of ids) {
      if (guild.channels.cache.has(id)) await tidyCategory(guild, id);
    }
  }
  // tickets now open in one category per type; the single category older versions used is no longer needed
  if (s.categoryId && !client.guilds.cache.some((g) => g.channels.cache.has(s.categoryId))) {
    s.categoryId = null;
    save();
  }
}

export function register(client) {
  client.on(Events.ChannelDelete, (channel) => {
    if (channel.type === ChannelType.GuildCategory) {
      if (typeOfCategory(channel.id) || channel.id === T().categoryId) forgetCategory(channel.id);
      return;
    }
    // a ticket channel is gone (closed, or deleted by hand): its category goes too once it's empty
    if (channel.parentId && channel.guild) tidyCategory(channel.guild, channel.parentId).catch(() => null);
    // the dev ticket panel's channel was deleted: forget it (/setup devtickets posts it again)
    if (channel.id === D().channelId) {
      Object.assign(D(), { channelId: null, messageId: null });
      save();
    }
    // deleted by hand: forget it and log it
    const ticket = T().open[channel.id];
    if (!ticket) return;
    delete T().open[channel.id];
    save();
    sendLog(null, logOf(ticket.type), logCard(logOf(ticket.type), `${kind(ticket.type)} #${pad(ticket.number)} Deleted`, 'trash')
      .text(`${e('hash')} \`#${channel.name}\` was deleted without being closed (no transcript).`)).catch(() => null);
  });
}
