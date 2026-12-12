// /faction → Setup (faction bot, Manage Server): who counts as faction staff, the roles the bot hands out (gang leaders,
// gang members, verified), the strikes channel, where the three panels go (gang applications, faction support, verify),
// the tiers (how many members each allows), the strike limit, how many map blocks a gang may hold (blocks.js), and
// whether gangs get a voice channel. "Quick setup" makes
// whatever is missing: the Gang Leader and Faction Verified roles, a 「🏴」Factions category with ✅》verify,
// 📝》gang-applications, 🎫》faction-support and ⚠️》gang-strikes, and the panels in them. "Server layout"
// (src/faction/layout.js) builds the whole faction server instead.
import {
  ButtonStyle, ChannelSelectMenuBuilder, ChannelType, LabelBuilder, MessageFlags, ModalBuilder, PermissionFlagsBits,
  RoleSelectMenuBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { save } from '../store.js';
import { e, withEmojiSet } from '../emojis.js';
import { logCard } from '../logs.js';
import {
  btn, Card, Red, reply, v2,
} from '../ui.js';
import {
  clean, trunc, ts, userLine,
} from '../util.js';
import {
  allGangs, F, field, flog, hasMembersIntent, levels, staffRoles,
} from './common.js';
import {
  rulesCard, strikesInfoCard, tiersCard, welcomeCard,
} from './cards.js';
import { applyPanel, supportPanel, ticketCategoryIds } from './tickets.js';
import { verifyPanel } from './verify.js';
import { blockLimit, blocksPanel } from './blocks.js';

const P = PermissionFlagsBits;
const FACTION_CATEGORY = '「🏴」Factions';
const STRIKES_CHANNEL = '⚠️》gang-strikes';
// Roles the bot hands out must not carry staff permissions
const DANGEROUS = {
  Administrator: P.Administrator, 'Manage Server': P.ManageGuild, 'Manage Roles': P.ManageRoles, 'Manage Channels': P.ManageChannels,
  'Ban Members': P.BanMembers, 'Kick Members': P.KickMembers, 'Manage Messages': P.ManageMessages, 'Timeout Members': P.ModerateMembers,
  'Mention @everyone': P.MentionEveryone,
};

// ── Panels ────────────────────────────────────────────────────
// The three panels with buttons, and the info cards the server layout posts (info: not in the setup's channel menus)
export const PANELS = {
  apply: { name: 'gang applications', channel: '📝》gang-applications', slot: () => F().tickets.apply, build: () => applyPanel() },
  support: { name: 'faction support', channel: '🎫》faction-support', slot: () => F().tickets.support, build: () => supportPanel() },
  verify: { name: 'verify', channel: '✅》verify', slot: () => F().verify, build: () => verifyPanel() },
  welcome: { name: 'welcome card', slot: () => cardSlot('welcome'), build: () => welcomeCard(), info: true },
  rules: { name: 'faction rules card', slot: () => cardSlot('rules'), build: () => rulesCard(), info: true },
  tiers: { name: 'gang tiers card', slot: () => cardSlot('tiers'), build: () => tiersCard(), info: true },
  strikes: { name: 'strike system card', slot: () => cardSlot('strikes'), build: () => strikesInfoCard(), info: true },
  blocks: { name: 'live blocks map', slot: () => cardSlot('blocks'), build: () => blocksPanel(), info: true },
};
function cardSlot(key) {
  const layout = (F().layout ??= {});
  const cards = (layout.cards ??= {});
  return (cards[key] ??= { channelId: null, messageId: null });
}

const canPost = (guild, ch) => !!ch?.isTextBased?.() && !!ch.permissionsFor?.(guild.members.me)?.has?.([P.ViewChannel, P.SendMessages]);

/** Posts a panel in a channel (and deletes the one posted before). Returns false when the bot can't post there. */
export async function postPanel(client, key, channelId) {
  const p = PANELS[key];
  const ch = await client.channels.fetch(channelId).catch(() => null);
  if (!ch?.send) return false;
  const msg = await ch.send(v2(p.build())).catch(() => null);
  if (!msg) return false;
  const s = p.slot();
  if (s.channelId && s.messageId) {
    const old = await client.channels.fetch(s.channelId).catch(() => null);
    await old?.messages?.delete(s.messageId).catch(() => null);
  }
  Object.assign(s, { channelId: ch.id, messageId: msg.id });
  save();
  return true;
}

async function removePanel(client, key) {
  const s = PANELS[key].slot();
  if (s.channelId && s.messageId) {
    const ch = await client.channels.fetch(s.channelId).catch(() => null);
    await ch?.messages?.delete(s.messageId).catch(() => null);
  }
  Object.assign(s, { channelId: null, messageId: null });
  save();
}

/** Re-renders a posted panel (new tiers, emojis, …). Returns false when it isn't up any more. */
export async function refreshPanel(client, key, { upload = true } = {}) {
  const s = PANELS[key].slot();
  if (!s.channelId || !s.messageId) return false;
  const ch = await client.channels.fetch(s.channelId).catch(() => null);
  return !!(await ch?.messages?.edit(s.messageId, v2(PANELS[key].build(), { upload })).catch(() => null));
}

// The faction bot's client, kept for the main bot: /setup rules (a main-bot command) changes the rules links, and the
// faction rules card shows them, so the faction bot re-renders it right away instead of at its next restart.
let factionClient = null;
export function register(client) {
  factionClient = client;
}

/** Re-renders the faction rules card (red, with the faction bot) after the rules links changed. False when it isn't up. */
export const refreshRulesCard = async () => (factionClient ? withEmojiSet('faction', () => refreshPanel(factionClient, 'rules')) : false);

// ── Keeping roles and access right when the setup changes ─────
const STAFF_TEXT = {
  ViewChannel: true, SendMessages: true, SendMessagesInThreads: true, ReadMessageHistory: true, AttachFiles: true, EmbedLinks: true,
  AddReactions: true, ManageThreads: true, ManageMessages: true,
};
const STAFF_VOICE = {
  ViewChannel: true, Connect: true, Speak: true, Stream: true, UseVAD: true, MoveMembers: true,
};
const STAFF_TICKET = {
  ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true, EmbedLinks: true, ManageMessages: true,
};
const STAFF_VIEW = { ViewChannel: true };

/** The staff roles changed: let the new ones into every gang's channels, voice channel and faction ticket, and the old ones out */
export async function syncStaffAccess(guild, before, after) {
  const added = after.filter((id) => !before.includes(id));
  const removed = before.filter((id) => !after.includes(id));
  if (!added.length && !removed.length) return 0;
  const targets = [
    ...(F().gangCategoryIds ?? []).map((id) => [id, STAFF_VIEW]),
    ...allGangs().flatMap((g) => [
      [g.categoryId, STAFF_TEXT], ...Object.values(g.channels ?? {}).map((id) => [id, STAFF_TEXT]),
      [g.forumId, STAFF_TEXT], [g.voiceId, STAFF_VOICE],
    ]),
    ...ticketCategoryIds().map((id) => [id, STAFF_VIEW]),
    ...Object.keys(F().tickets.open).map((id) => [id, STAFF_TICKET]),
  ];
  let failed = 0;
  for (const [id, perms] of targets) {
    const ch = id ? guild.channels.cache.get(id) : null;
    if (!ch?.permissionOverwrites) continue;
    for (const roleId of added) await ch.permissionOverwrites.edit(roleId, perms, { reason: 'Faction staff role added' }).catch(() => { failed += 1; });
    for (const roleId of removed) await ch.permissionOverwrites.delete(roleId, 'Faction staff role removed').catch(() => { failed += 1; });
  }
  return failed;
}

/** The Gang Leader role changed: every current leader gets the new one instead of the old one. Returns the failures. */
export async function moveLeaderRole(guild, from, to) {
  let failed = 0;
  for (const gang of allGangs()) {
    const member = gang.leaderId ? await guild.members.fetch(gang.leaderId).catch(() => null) : null;
    if (!member) continue;
    if (from && from !== to && member.roles.cache.has(from)) await member.roles.remove(from, 'The Gang Leader role changed').catch(() => { failed += 1; });
    if (to && !member.roles.cache.has(to)) await member.roles.add(to, 'Gang leader').catch(() => { failed += 1; });
  }
  return failed;
}

/** The gang member role changed: everyone in a gang gets the new one instead of the old one. Returns the failures. */
export async function moveMemberRole(guild, from, to) {
  let failed = 0;
  for (const id of new Set(allGangs().flatMap((g) => g.members))) {
    const member = await guild.members.fetch(id).catch(() => null);
    if (!member) continue;
    if (from && from !== to && member.roles.cache.has(from)) await member.roles.remove(from, 'The gang member role changed').catch(() => { failed += 1; });
    if (to && !member.roles.cache.has(to)) await member.roles.add(to, 'Gang member').catch(() => { failed += 1; });
  }
  return failed;
}

/** Why the bot can't hand this role out (null = it can) */
export function handOutProblem(guild, role) {
  if (!role) return 'That role doesn\'t exist any more.';
  if (role.id === guild.id || role.managed) return 'Pick a normal role (not @everyone or a bot\'s own role).';
  const bad = Object.entries(DANGEROUS).filter(([, p]) => role.permissions?.has?.(p)).map(([name]) => name);
  if (bad.length) return `**${clean(role.name)}** has staff permissions (${bad.slice(0, 3).join(', ')}). I hand this role out, so pick one without them.`;
  if (role.editable === false) return `Move my role above **${clean(role.name)}** in Server Settings → Roles, so I can give it out.`;
  return null;
}

// ── The setup card ────────────────────────────────────────────
function roleSelect(guild, id, placeholder, current, max) {
  const menu = new RoleSelectMenuBuilder().setCustomId(id).setPlaceholder(placeholder).setMinValues(0).setMaxValues(max);
  const ids = current.filter((r) => r && guild.roles.cache.has(r)).slice(0, max);
  if (ids.length) menu.setDefaultRoles(...ids);
  return menu;
}

function channelSelect(guild, id, placeholder, current) {
  const menu = new ChannelSelectMenuBuilder().setCustomId(id).setPlaceholder(placeholder).setChannelTypes(ChannelType.GuildText)
    .setMinValues(0).setMaxValues(1);
  if (current && guild.channels.cache.has(current)) menu.setDefaultChannels(current);
  return menu;
}

const panelAt = (key) => {
  const s = PANELS[key].slot();
  return s.channelId && s.messageId ? `<#${s.channelId}>` : '*not posted*';
};

export function setupCard(guild, note = null) {
  const f = F();
  const staff = staffRoles(guild);
  const card = new Card().title('Faction setup', 'sliders', `${allGangs().length} gang(s) • ${Object.keys(f.tickets.open).length} open faction ticket(s)`);
  if (note) card.text(note);
  card.text([
    `${e('staff')} **Faction staff:** ${staff.length ? staff.map((id) => `<@&${id}>`).join(' ') : '*only people with Manage Server*'}`,
    `${e('crown')} **Gang leaders get:** ${f.leaderRoleId ? `<@&${f.leaderRoleId}>` : '*no role*'} • ${e('users')} **Gang members get:** ${f.memberRoleId ? `<@&${f.memberRoleId}>` : '*no role*'} • ${e('shieldcheck')} **Verified role:** ${f.verify.roleId ? `<@&${f.verify.roleId}>` : '*not set*'}`,
    `${e('levelup')} **Tiers:** ${levels().map((t) => `${clean(t.name)} (${t.cap})`).join(' • ')}`,
    `${e('warning')} **Strike limit:** ${f.strikeLimit} • ${f.strikeDays ? `strikes count for ${f.strikeDays} days` : 'strikes never expire'} • posted in ${f.strikesChannelId ? `<#${f.strikesChannelId}>` : '*no channel*'}`,
    `${e('map')} **Gang blocks:** ${blockLimit() ? `up to ${blockLimit()} per gang` : 'no limit per gang'} • live map ${panelAt('blocks')}`,
    `${e('file')} **Panels:** applications ${panelAt('apply')} • support ${panelAt('support')} • verify ${panelAt('verify')}`,
    f.layout?.builtAt ? `${e('hash')} **Server layout:** built ${ts(f.layout.builtAt, 'R')}${f.layout.builtBy ? ` by <@${f.layout.builtBy}>` : ''}` : null,
    !hasMembersIntent(guild.client)
      ? `${e('warning')} **Server Members Intent is off** for this bot, so I don't notice members leaving the server or gang roles changed by hand. Turn it on in the Discord Developer Portal (my app ${e('arrow')} Bot ${e('arrow')} Server Members Intent), press **Save Changes**, then restart the bots.`
      : null,
    '-# Faction logs go to 「🔒」Faction Logs in your staff Discord (the staff bot makes the channels).',
  ].filter(Boolean));
  card.buttons(
    btn('flayout:preview', 'Server layout', { style: ButtonStyle.Danger, emoji: 'hash' }),
    btn('fsetup:quick', 'Quick setup', { emoji: 'sparkle' }),
    btn('fsetup:limits', 'Tiers, strikes & blocks', { emoji: 'sliders' }),
    btn('fsetup:voice', `Gang voice: ${f.voice ? 'on' : 'off'}`, { emoji: 'voice' }),
    btn('fsetup:nick', `Nicknames: ${f.verify.nickname ? 'on' : 'off'}`, { emoji: 'id' }),
  );
  card.text(`-# **Server layout** builds every faction channel like a full faction server. **Quick setup** only makes the roles and the bot's own channels.`);
  card.sep();
  card.text(`${e('staff')} **Faction staff roles.** They see every gang's channels and the faction tickets, and can use \`/faction\`:`);
  card.select(roleSelect(guild, 'fsetup:staff', 'Pick the faction staff roles', f.staffRoleIds ?? [], 10));
  card.text(`${e('crown')} **Gang leader role.** Every gang's leader gets it:`);
  card.select(roleSelect(guild, 'fsetup:leader', 'Pick the Gang Leader role', [f.leaderRoleId], 1));
  card.text(`${e('users')} **Gang member role.** Everyone in a gang gets it (for gang-only channels):`);
  card.select(roleSelect(guild, 'fsetup:mrole', 'Pick the gang member role', [f.memberRoleId], 1));
  card.text(`${e('shieldcheck')} **Verified role.** The verify panel gives it, and gang applications need it:`);
  card.select(roleSelect(guild, 'fsetup:vrole', 'Pick the verified role', [f.verify.roleId], 1));
  card.text(`${e('warning')} **Strikes channel.** Every strike is posted here:`);
  card.select(channelSelect(guild, 'fsetup:strikes', 'Pick the strikes channel', f.strikesChannelId));
  card.text(`${e('flag')} **Gang applications panel:**`);
  card.select(channelSelect(guild, 'fsetup:apply', 'Pick where the application panel goes', f.tickets.apply.channelId));
  card.text(`${e('ticket')} **Faction support panel** (reports, appeals, management):`);
  card.select(channelSelect(guild, 'fsetup:support', 'Pick where the support panel goes', f.tickets.support.channelId));
  card.text(`${e('shieldcheck')} **Verify panel:**`);
  card.select(channelSelect(guild, 'fsetup:verify', 'Pick where the verify panel goes', f.verify.channelId));
  card.buttons(btn('gang:staff', 'Back', { emoji: 'staff' }));
  return card;
}

// ── Quick setup ───────────────────────────────────────────────
/** Makes whatever is missing. Returns the lines for the setup card. */
async function quickSetup(i, client) {
  const guild = i.guild;
  const f = F();
  if (!guild.members.me?.permissions.has([P.ManageRoles, P.ManageChannels])) {
    return `${e('warning')} I need **Manage Roles** and **Manage Channels** for the quick setup.`;
  }
  const reason = `Faction quick setup by ${i.user.tag}`;
  const done = [];
  const failed = [];
  if (!f.leaderRoleId || !guild.roles.cache.has(f.leaderRoleId)) {
    const role = await guild.roles.create({ name: 'Gang Leader', colors: { primaryColor: Red.crimson }, permissions: [], reason })
      .catch((err) => { failed.push(`the Gang Leader role (${err.message})`); return null; });
    if (role) {
      f.leaderRoleId = role.id;
      save();
      await moveLeaderRole(guild, null, role.id);
      done.push(`${e('crown')} Made ${role} for gang leaders${allGangs().some((g) => g.leaderId) ? ' and gave it to every leader' : ''}`);
    }
  }
  if (!f.verify.roleId || !guild.roles.cache.has(f.verify.roleId)) {
    const role = await guild.roles.create({ name: 'Faction Verified', colors: { primaryColor: Red.light }, permissions: [], reason })
      .catch((err) => { failed.push(`the Faction Verified role (${err.message})`); return null; });
    if (role) {
      f.verify.roleId = role.id;
      save();
      done.push(`${e('shieldcheck')} Made ${role}: the verify panel gives it`);
    }
  }

  // the channels go in one 「🏴」Factions category; everyone can read them, only the bot posts
  let category = null;
  const factionCategory = async () => {
    category ??= guild.channels.cache.get(f.setupCategoryId ?? '')
      ?? guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && c.name === FACTION_CATEGORY)
      ?? await guild.channels.create({ name: FACTION_CATEGORY, type: ChannelType.GuildCategory, reason });
    if (f.setupCategoryId !== category.id) {
      f.setupCategoryId = category.id;
      save();
    }
    return category;
  };
  const readOnly = [
    {
      id: guild.roles.everyone.id,
      allow: [P.ViewChannel, P.ReadMessageHistory],
      deny: [P.SendMessages, P.SendMessagesInThreads, P.CreatePublicThreads, P.CreatePrivateThreads, P.AddReactions],
    },
    { id: guild.members.me.id, allow: [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.AttachFiles, P.ReadMessageHistory, P.ManageMessages] },
  ];
  const makeChannel = async (name) => {
    try {
      const parent = await factionCategory();
      return await guild.channels.create({
        name, type: ChannelType.GuildText, parent: parent.id, permissionOverwrites: readOnly, reason,
      });
    } catch (err) {
      failed.push(`#${name} (${err.message})`);
      return null;
    }
  };
  for (const key of ['verify', 'apply', 'support']) {
    if (await refreshPanel(client, key)) continue; // already up
    const s = PANELS[key].slot();
    const ch = (s.channelId && guild.channels.cache.get(s.channelId)) || await makeChannel(PANELS[key].channel);
    if (!ch) continue;
    if (await postPanel(client, key, ch.id)) done.push(`${e('file')} Posted the ${PANELS[key].name} panel in ${ch}`);
    else failed.push(`the ${PANELS[key].name} panel in ${ch} (I can't post there)`);
  }
  if (!f.strikesChannelId || !guild.channels.cache.has(f.strikesChannelId)) {
    const ch = await makeChannel(STRIKES_CHANNEL);
    if (ch) {
      f.strikesChannelId = ch.id;
      save();
      done.push(`${e('warning')} Strikes are posted in ${ch}`);
    }
  }
  if (done.length) {
    flog('faction_setup', logCard('faction_setup', 'Faction Quick Setup', 'sparkle').text([
      `${e('staff')} **By:** ${userLine(i.user)}`,
      ...done,
      ...failed.map((x) => `${e('warning')} Couldn't make ${x}`),
    ]));
  }
  return [
    done.length ? `${e('sparkle')} **Quick setup done.**` : `${e('check')} Everything was already set up.`,
    ...done,
    ...failed.map((x) => `${e('warning')} Couldn't make ${x}`),
    staffRoles(guild).length ? null : `${e('staff')} **Now pick your faction staff roles below.** Until then only people with Manage Server count as faction staff.`,
  ].filter(Boolean).join('\n');
}

// ── Tiers, strikes & blocks ───────────────────────────────────
function limitsForm() {
  const f = F();
  return new ModalBuilder().setCustomId('fsetup:limitsave').setTitle('Tiers, strikes & blocks').addLabelComponents(
    new LabelBuilder().setLabel('Tiers: one per line, name = max members').setDescription('New gangs start at the first one. Up to 10 tiers.')
      .setTextInputComponent(new TextInputBuilder().setCustomId('tiers').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(500)
        .setValue(levels().map((t) => `${t.name} = ${t.cap}`).join('\n'))),
    new LabelBuilder().setLabel('Strike limit').setDescription('At this many active strikes, faction staff get an alert (1 to 20)')
      .setTextInputComponent(new TextInputBuilder().setCustomId('limit').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(2)
        .setValue(String(f.strikeLimit))),
    new LabelBuilder().setLabel('Strikes expire after (days)').setDescription('0 = strikes never expire (up to 365)')
      .setTextInputComponent(new TextInputBuilder().setCustomId('days').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(3)
        .setValue(String(f.strikeDays ?? 0))),
    new LabelBuilder().setLabel('Blocks per gang').setDescription('How many map blocks (150 m each) a gang may hold. 0 = no limit (up to 500)')
      .setTextInputComponent(new TextInputBuilder().setCustomId('blocks').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(3)
        .setValue(String(blockLimit()))),
  );
}

/** "Tier 1 = 6" per line -> { tiers: [{ name, cap }] } or { error } */
export function parseTiers(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return { error: 'Add at least one tier, like `Tier 1 = 6`.' };
  if (lines.length > 10) return { error: 'You can have up to 10 tiers.' };
  const tiers = [];
  for (const line of lines) {
    const m = /^(.+?)\s*[=:]\s*(\d{1,3})$/.exec(line);
    const name = m?.[1].trim();
    if (!m || !name || name.length > 32) return { error: `I can't read \`${clean(trunc(line, 60))}\`. Write each tier like \`Tier 1 = 6\` (names up to 32 characters).` };
    const cap = Number(m[2]);
    if (cap < 1 || cap > 250) return { error: `**${clean(name)}**: a tier allows 1 to 250 members.` };
    if (tiers.length && cap < tiers.at(-1).cap) return { error: `**${clean(name)}** allows fewer members than the tier before it. Each tier should allow at least as many.` };
    tiers.push({ name, cap });
  }
  return { tiers };
}

// ── Routing ───────────────────────────────────────────────────
async function onSetup(i, client, [what]) {
  if (!i.memberPermissions?.has(P.ManageGuild)) return reply(i, 'error', 'No permission', 'You need **Manage Server** to change the faction setup.');
  const f = F();
  const guild = i.guild;
  const show = (note) => v2(setupCard(guild, Array.isArray(note) ? note.filter(Boolean).join('\n') : note));
  switch (what) {
    case 'open': { // the Setup button on /faction
      const fresh = !f.tickets.apply.messageId && !f.tickets.support.messageId && !f.verify.messageId;
      const note = fresh
        ? `${e('sparkle')} **New here?** Press **Server layout** to build every faction channel with the panels in them, or **Quick setup** for just the roles and the bot's own channels. Then check the roles below.`
        : null;
      return i.message?.flags?.has?.(MessageFlags.Ephemeral) ? i.update(show(note)) : i.reply(v2(setupCard(guild, note), { ephemeral: true }));
    }
    case 'staff': {
      const picked = [...new Set((i.values ?? []).filter((id) => id !== guild.id))];
      const handedOut = picked.find((id) => id === f.verify.roleId || id === f.leaderRoleId || id === f.memberRoleId || allGangs().some((g) => g.roleId === id));
      if (handedOut) return i.update(show(`${e('warning')} <@&${handedOut}> is a role the bot hands out, so everyone with it would be faction staff. Pick staff-only roles.`));
      await i.deferUpdate();
      const before = [...(f.staffRoleIds ?? [])];
      f.staffRoleIds = picked;
      save();
      const failed = await syncStaffAccess(guild, before, picked);
      return i.editReply(show([
        picked.length ? `${e('check')} Faction staff: ${picked.map((id) => `<@&${id}>`).join(' ')}. They can see every gang's channels and the faction tickets.` : `${e('minus')} No faction staff roles: only people with Manage Server count as faction staff.`,
        failed ? `${e('warning')} I couldn't update ${failed} channel permission(s). Check that I have **Manage Roles**.` : null,
      ]));
    }
    case 'leader': {
      const id = i.values?.[0] ?? null;
      const problem = id ? handOutProblem(guild, guild.roles.cache.get(id)) : null;
      if (problem) return i.update(show(`${e('warning')} ${problem}`));
      if (id && (id === f.verify.roleId || id === f.memberRoleId || f.staffRoleIds.includes(id))) return i.update(show(`${e('warning')} Pick a role that only gang leaders get.`));
      await i.deferUpdate();
      const old = f.leaderRoleId;
      f.leaderRoleId = id;
      save();
      const failed = await moveLeaderRole(guild, old, id);
      return i.editReply(show([
        id ? `${e('check')} Gang leaders get <@&${id}> now${allGangs().some((g) => g.leaderId) ? ', and every current leader has it' : ''}.` : `${e('minus')} Gang leaders don't get a role any more.`,
        failed ? `${e('warning')} I couldn't change ${failed} member role(s). Move my role above it.` : null,
      ]));
    }
    case 'mrole': {
      const id = i.values?.[0] ?? null;
      const problem = id ? handOutProblem(guild, guild.roles.cache.get(id)) : null;
      if (problem) return i.update(show(`${e('warning')} ${problem}`));
      if (id && (id === f.verify.roleId || id === f.leaderRoleId || f.staffRoleIds.includes(id) || allGangs().some((g) => g.roleId === id))) {
        return i.update(show(`${e('warning')} Pick a role only gang members get (not the verified, leader, staff or a gang's own role).`));
      }
      await i.deferUpdate();
      const old = f.memberRoleId;
      f.memberRoleId = id;
      save();
      const failed = await moveMemberRole(guild, old, id);
      return i.editReply(show([
        id ? `${e('check')} Everyone in a gang gets <@&${id}> now${allGangs().some((g) => g.members.length) ? ', and every current gang member has it' : ''}.` : `${e('minus')} Gang members don't get a role any more.`,
        failed ? `${e('warning')} I couldn't change ${failed} member role(s). Move my role above it.` : null,
      ]));
    }
    case 'vrole': {
      const id = i.values?.[0] ?? null;
      const problem = id ? handOutProblem(guild, guild.roles.cache.get(id)) : null;
      if (problem) return i.update(show(`${e('warning')} ${problem}`));
      if (id && (id === f.leaderRoleId || id === f.memberRoleId || f.staffRoleIds.includes(id))) return i.update(show(`${e('warning')} Pick a role that every verified member can have.`));
      f.verify.roleId = id;
      save();
      return i.update(show(id
        ? `${e('check')} The verify panel gives <@&${id}>, and gang applications need it.`
        : `${e('minus')} No verified role: the Verify button doesn't work, and anyone can apply for a gang.`));
    }
    case 'strikes': {
      const id = i.values?.[0] ?? null;
      if (id && !canPost(guild, guild.channels.cache.get(id))) return i.update(show(`${e('warning')} I can't post in <#${id}>: give me **View Channel** and **Send Messages** there.`));
      f.strikesChannelId = id;
      save();
      return i.update(show(id ? `${e('check')} New strikes are posted in <#${id}>.` : `${e('minus')} No strikes channel: strikes only go to the gang's own strikes channel and the faction logs.`));
    }
    case 'apply':
    case 'support':
    case 'verify': {
      const id = i.values?.[0] ?? null;
      const p = PANELS[what];
      await i.deferUpdate(); // posting a panel (with its banner) can take a moment
      if (!id) {
        await removePanel(client, what);
        return i.editReply(show(`${e('minus')} The ${p.name} panel is taken down.`));
      }
      const ok = await postPanel(client, what, id);
      return i.editReply(show(ok ? `${e('check')} The ${p.name} panel is posted in <#${id}>.` : `${e('warning')} I couldn't post in <#${id}>: give me **View Channel** and **Send Messages** there.`));
    }
    case 'quick': {
      await i.deferUpdate();
      return i.editReply(show(await quickSetup(i, client)));
    }
    case 'limits':
      return i.showModal(limitsForm());
    case 'limitsave': {
      const parsed = parseTiers(field(i, 'tiers'));
      const limit = Number(field(i, 'limit'));
      const days = Number(field(i, 'days') ?? 0);
      const blocks = Number(field(i, 'blocks') ?? blockLimit());
      const errors = [
        parsed.error,
        !Number.isInteger(limit) || limit < 1 || limit > 20 ? 'The strike limit is a number from 1 to 20.' : null,
        !Number.isInteger(days) || days < 0 || days > 365 ? 'Strikes expire after 0 (never) to 365 days.' : null,
        !Number.isInteger(blocks) || blocks < 0 || blocks > 500 ? 'Blocks per gang is a number from 0 (no limit) to 500.' : null,
      ].filter(Boolean);
      if (errors.length) return i.update(show(errors.map((x) => `${e('warning')} ${x}`)));
      f.levels = parsed.tiers;
      f.strikeLimit = limit;
      f.strikeDays = days;
      f.blockLimit = blocks;
      for (const gang of allGangs()) if (gang.level > f.levels.length) gang.level = f.levels.length;
      save();
      const over = blocks ? allGangs().filter((g) => (g.blocks?.length ?? 0) > blocks).length : 0;
      await i.update(show([
        `${e('check')} Saved: ${f.levels.length} tier(s), strike limit ${limit}, ${days ? `strikes count for ${days} days` : 'strikes never expire'}, ${blocks ? `up to ${blocks} blocks per gang` : 'no limit on blocks'}.`,
        over ? `${e('info')} ${over} gang(s) hold more blocks than that. They keep them, but can't pick more until they're under it.` : null,
      ]));
      for (const key of ['apply', 'tiers', 'strikes', 'blocks']) await refreshPanel(client, key); // they list the tiers, strikes and block limit
      return null;
    }
    case 'voice':
      f.voice = !f.voice;
      save();
      await i.update(show(f.voice ? `${e('voice')} New gangs get a voice channel.` : `${e('voice')} New gangs don't get a voice channel. Gangs that have one keep it.`));
      await refreshPanel(client, 'apply');
      return null;
    case 'nick':
      f.verify.nickname = !f.verify.nickname;
      save();
      await i.update(show(f.verify.nickname ? `${e('id')} Verifying sets the member's nickname to their character's name.` : `${e('id')} Verifying doesn't change nicknames any more.`));
      await refreshPanel(client, 'verify');
      return null;
    default:
      return i.update(show());
  }
}

export const onComponent = { fsetup: onSetup };

/** On startup: re-render the panels (new emojis, tiers, …) */
export async function ready(client) {
  for (const key of Object.keys(PANELS)) await refreshPanel(client, key);
}
