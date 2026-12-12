// Reaction roles (main bot): react to a message to get a role, remove your reaction to drop it.
//   /reactionroles create  — post a purple panel (title, description, mode)
//   /reactionroles add     — add a role + emoji to the panel (or to ANY message, with its link)
//   /reactionroles remove  — take a role off again • /reactionroles list
// Modes: normal • unique (one role from the panel at a time) • add-only (removing the reaction keeps the role).
// Safety: roles with staff permissions are refused, and staff can only hand out roles below their own top role.
import {
  ChannelType, Events, InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder,
} from 'discord.js';
import { db, save } from './store.js';
import { e } from './emojis.js';
import { logCard, sendLog } from './logs.js';
import {
  Card, Colors, notice, reply, v2,
} from './ui.js';
import { clean, prettyPerm, trunc } from './util.js';

const RR = () => db.reactionRoles;
const MAX_REACTIONS = 20; // Discord allows 20 different reactions on one message
const MODES = { normal: 'Normal', unique: 'Only one role at a time', add: 'Add only (keep the role)' };
// a reaction must never hand out one of these
const DANGEROUS = ['Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'ManageWebhooks', 'ManageMessages', 'ManageNicknames',
  'BanMembers', 'KickMembers', 'ModerateMembers', 'MentionEveryone', 'ViewAuditLog', 'ManageGuildExpressions', 'ManageEvents', 'ManageThreads']
  .filter((p) => PermissionFlagsBits[p] !== undefined);
let client = null;

// Unicode emoji are compared without the "emoji style" character (❤ and ❤️ are the same reaction)
const norm = (s) => String(s ?? '').replace(/️/g, '');
const keyOf = (emoji) => emoji?.id ?? norm(emoji?.name);

/** A single emoji typed into the command: a custom one (<:name:id>) or a normal one (🎮). null if it isn't one. */
export function parseEmoji(text) {
  const raw = String(text ?? '').trim();
  const custom = /^<(a?):(\w{2,32}):(\d{17,20})>$/.exec(raw);
  if (custom) return { key: custom[3], text: raw, react: raw };
  const graphemes = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(raw)];
  if (graphemes.length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u.test(raw)) return { key: norm(raw), text: raw, react: raw };
  return null;
}

const DEFAULT_TITLE = 'Pick Your Roles';
const HOW = {
  normal: 'Click a reaction below to get that role. Click it again to remove it.',
  unique: 'Click a reaction below to pick one. You can only have one of these roles at a time.',
  add: 'Click a reaction below to get that role. You keep it even if you remove your reaction.',
};

/** The panel the bot posts (for panels made with /reactionroles create): banner, then each role on its own big line */
export function panelCard(p) {
  const card = new Card(Colors.primary);
  if (p.banner !== false) card.banner();
  card.text([
    `## ${e('smile')} ${p.title || DEFAULT_TITLE}`,
    p.description || 'Choose the roles you want by reacting to this message.',
  ]);
  card.sep();
  card.text(p.roles.length
    ? p.roles.map((r) => `### ${r.emojiText} <@&${r.roleId}>${r.label ? `\n-# ${r.label}` : ''}`).join('\n')
    : `-# ${e('info')} No roles yet. Staff add them with \`/reactionroles add\`.`);
  card.sep();
  return card.text(`-# ${e('arrow')} ${HOW[p.mode] ?? HOW.normal}`);
}

/** Why this role can't be a reaction role (or null if it's fine) */
function roleProblem(interaction, role) {
  const guild = interaction.guild;
  if (role.id === guild.id || role.managed) return 'Pick a normal role (not @everyone or a role that belongs to a bot).';
  const bad = DANGEROUS.filter((p) => role.permissions?.has?.(p));
  if (bad.length) return `**${clean(role.name)}** has staff permissions (${bad.slice(0, 4).map(prettyPerm).join(', ')}). Reaction roles can't hand those out.`;
  if (role.editable === false) return `Move my role above **${clean(role.name)}** in Server Settings → Roles, so I can give it out.`;
  const top = interaction.member?.roles?.highest?.position;
  if (guild.ownerId !== interaction.user.id && top != null && role.position >= top) return 'You can only use roles below your own highest role.';
  return null;
}

/** The message a command points at: a panel picked from the list, a message link, or the newest panel in this channel */
async function target(interaction) {
  const o = interaction.options;
  const panelId = o.getString('panel');
  const linkText = o.getString('message')?.trim();
  let channelId;
  let messageId;
  if (panelId && RR()[panelId]?.guildId === interaction.guildId) {
    messageId = panelId;
    channelId = RR()[panelId].channelId;
  } else if (linkText) {
    const m = /channels\/(\d+)\/(\d+)\/(\d+)/.exec(linkText);
    if (m) {
      if (m[1] !== interaction.guildId) return { error: 'That message is in a different server.' };
      [, , channelId, messageId] = m;
    } else if (/^\d{17,20}$/.test(linkText)) {
      channelId = interaction.channelId;
      messageId = linkText;
    } else {
      return { error: 'Give a message link (right-click the message → Copy Message Link).' };
    }
  } else {
    const newest = Object.entries(RR()).filter(([, p]) => p.own && p.channelId === interaction.channelId)
      .sort((a, b) => (b[1].createdAt ?? 0) - (a[1].createdAt ?? 0))[0];
    if (!newest) return { error: 'Make a panel first with `/reactionroles create` (or pick one, or give a message link).' };
    [messageId] = newest;
    channelId = newest[1].channelId;
  }
  const channel = await interaction.client.channels.fetch(channelId).catch(() => null);
  const message = await channel?.messages?.fetch(messageId).catch(() => null);
  if (!message) return { error: 'I couldn\'t find that message. Check the link, and that I can see that channel.' };
  return { channel, message };
}

async function onReaction(reaction, user, added) {
  if (user.bot || !client) return;
  const p = RR()[reaction.message?.id];
  if (!p) return;
  const entry = p.roles.find((r) => r.emoji === keyOf(reaction.emoji));
  if (!entry) {
    if (added && p.own) await reaction.users?.remove(user.id).catch(() => null); // keep the bot's own panels tidy
    return;
  }
  const guild = reaction.message.guild ?? client.guilds.cache.get(p.guildId);
  const member = await guild?.members.fetch(user.id).catch(() => null);
  if (!member) return;
  if (!added) {
    if (p.mode !== 'add' && member.roles.cache.has(entry.roleId)) await member.roles.remove(entry.roleId, 'Reaction role removed').catch(() => null);
    return;
  }
  if (p.mode === 'unique') {
    for (const other of p.roles.filter((r) => r.roleId !== entry.roleId)) {
      if (member.roles.cache.has(other.roleId)) await member.roles.remove(other.roleId, 'Reaction role: only one allowed').catch(() => null);
      const theirs = reaction.message.reactions?.cache?.find((x) => keyOf(x.emoji) === other.emoji);
      await theirs?.users.remove(user.id).catch(() => null);
    }
  }
  if (member.roles.cache.has(entry.roleId)) return;
  try {
    await member.roles.add(entry.roleId, 'Reaction role');
  } catch (err) {
    await warnOnce(entry, guild, err);
  }
}

const warned = new Map(); // roleId -> last warning (so a broken role doesn't flood the logs)
async function warnOnce(entry, guild, err) {
  if (Date.now() - (warned.get(entry.roleId) ?? 0) < 600_000) return;
  warned.set(entry.roleId, Date.now());
  await sendLog(client, 'bot_settings', logCard('bot_settings', 'Reaction Role Failed', 'warning').text([
    `${e('tag')} I couldn't give <@&${entry.roleId}> to someone who reacted with ${entry.emojiText}.`,
    `${e('info')} Move my role above it in Server Settings → Roles. (${clean(trunc(err.message, 120))})`,
  ]));
}

function forget(messageId) {
  if (!RR()[messageId]) return;
  delete RR()[messageId];
  save();
}

export function register(c) {
  client = c;
  const on = (added) => (reaction, user) => onReaction(reaction, user, added).catch((err) => console.warn(`[reactionroles] ${err.message}`));
  c.on(Events.MessageReactionAdd, on(true));
  c.on(Events.MessageReactionRemove, on(false));
  c.on(Events.MessageDelete, (msg) => forget(msg.id));
  c.on(Events.MessageBulkDelete, (messages) => messages.forEach((m) => forget(m.id)));
  c.on(Events.GuildRoleDelete, async (role) => {
    for (const [messageId, p] of Object.entries(RR())) {
      if (!p.roles.some((r) => r.roleId === role.id)) continue;
      p.roles = p.roles.filter((r) => r.roleId !== role.id);
      save();
      if (p.own) await redraw(c, messageId, p);
    }
  });
}

async function redraw(c, messageId, p) {
  const channel = await c.channels.fetch(p.channelId).catch(() => null);
  await channel?.messages.edit(messageId, v2(panelCard(p))).catch(() => null);
}

/** On startup the posted panels are redrawn, so they pick up layout and branding changes */
export async function ready(c) {
  client = c;
  for (const [messageId, p] of Object.entries(RR())) if (p.own) await redraw(c, messageId, p);
}

// ── Commands ──────────────────────────────────────────────────
const panelOption = (o) => o.setName('panel').setDescription('Which panel (default: the newest one in this channel)').setAutocomplete(true);
const messageOption = (o) => o.setName('message').setDescription('Or: the link of any message to use instead of a panel').setMaxLength(200);

export const commands = [
  new SlashCommandBuilder()
    .setName('reactionroles')
    .setDescription('Panels where members react to get a role')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) => s.setName('create').setDescription('Post a reaction role panel')
      .addStringOption((o) => o.setName('title').setDescription(`Panel title (default: ${DEFAULT_TITLE})`).setMaxLength(80))
      .addStringOption((o) => o.setName('description').setDescription('Text under the title').setMaxLength(1000))
      .addStringOption((o) => o.setName('mode').setDescription('How the roles work (default: normal)')
        .addChoices(...Object.entries(MODES).map(([value, name]) => ({ name, value }))))
      .addChannelOption((o) => o.setName('channel').setDescription('Where to post it (default: here)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
      .addBooleanOption((o) => o.setName('banner').setDescription('Show the Da Trenches banner at the top (default: yes)')))
    .addSubcommand((s) => s.setName('edit').setDescription('Change a panel\'s title, text, mode or banner (the roles stay)')
      .addStringOption(panelOption)
      .addStringOption((o) => o.setName('title').setDescription('New title').setMaxLength(80))
      .addStringOption((o) => o.setName('description').setDescription('New text under the title ("none" removes it)').setMaxLength(1000))
      .addStringOption((o) => o.setName('mode').setDescription('How the roles work')
        .addChoices(...Object.entries(MODES).map(([value, name]) => ({ name, value }))))
      .addBooleanOption((o) => o.setName('banner').setDescription('Show the Da Trenches banner at the top')))
    .addSubcommand((s) => s.setName('add').setDescription('Add a role + emoji to a panel (or to any message)')
      .addRoleOption((o) => o.setName('role').setDescription('The role people get').setRequired(true))
      .addStringOption((o) => o.setName('emoji').setDescription('The emoji to react with, e.g. 🎮').setRequired(true).setMaxLength(64))
      .addStringOption(panelOption)
      .addStringOption(messageOption)
      .addStringOption((o) => o.setName('label').setDescription('Short note shown next to the role on the panel').setMaxLength(80)))
    .addSubcommand((s) => s.setName('remove').setDescription('Take a role off a panel (or message)')
      .addRoleOption((o) => o.setName('role').setDescription('The role to take off').setRequired(true))
      .addStringOption(panelOption)
      .addStringOption(messageOption))
    .addSubcommand((s) => s.setName('list').setDescription('Every reaction role message')),
];

export const onAutocomplete = {
  reactionroles: async (interaction) => {
    const typed = String(interaction.options.getFocused() ?? '').toLowerCase();
    const list = Object.entries(RR())
      .filter(([, p]) => p.guildId === interaction.guildId && p.own && (p.title ?? '').toLowerCase().includes(typed))
      .sort((a, b) => (b[1].createdAt ?? 0) - (a[1].createdAt ?? 0)).slice(0, 25)
      .map(([id, p]) => ({ name: trunc(`${p.title} (#${interaction.guild?.channels.cache.get(p.channelId)?.name ?? 'channel'})`, 100), value: id }));
    return interaction.respond(list);
  },
};

export const onCommand = {
  'reactionroles.create': async (interaction) => {
    const o = interaction.options;
    const channel = o.getChannel('channel') ?? interaction.channel;
    if (!channel?.isTextBased?.()) return reply(interaction, 'error', 'Pick a text channel', 'Panels can only be posted in text channels.');
    const p = {
      guildId: interaction.guildId, channelId: channel.id, own: true, title: o.getString('title')?.trim() || DEFAULT_TITLE,
      description: o.getString('description')?.trim() || null, mode: o.getString('mode') ?? 'normal', roles: [], createdAt: Date.now(),
      banner: o.getBoolean('banner') ?? true,
    };
    let msg;
    try {
      msg = await channel.send(v2(panelCard(p)));
    } catch (err) {
      return reply(interaction, 'error', 'Couldn\'t post the panel', `Check that I can send messages in ${channel}.\n-# ${err.message}`);
    }
    RR()[msg.id] = p;
    save();
    return reply(interaction, 'ok', 'Panel posted', `${channel} • mode: **${MODES[p.mode]}**\nNow add roles: \`/reactionroles add role:@Role emoji:🎮\`${channel.id === interaction.channelId ? '' : ' (pick this panel in the "panel" option)'}.`);
  },

  'reactionroles.add': async (interaction, c) => {
    client ??= c;
    const role = interaction.options.getRole('role', true);
    const emoji = parseEmoji(interaction.options.getString('emoji', true));
    if (!emoji) return reply(interaction, 'error', 'That isn\'t one emoji', 'Use a single emoji, like 🎮, or a custom emoji from this server.');
    const problem = roleProblem(interaction, role);
    if (problem) return reply(interaction, 'error', 'Can\'t use that role', problem);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const fail = (text) => interaction.editReply(v2(notice('error', 'Not added', text)));
    const t = await target(interaction);
    if (t.error) return fail(t.error);
    const { message } = t;
    const existing = RR()[message.id];
    const p = existing ?? {
      guildId: interaction.guildId, channelId: message.channelId ?? t.channel.id, own: false, title: null, description: null, mode: 'normal', roles: [], createdAt: Date.now(),
    };
    if (p.roles.some((r) => r.roleId === role.id)) return fail(`${role} is already on that message.`);
    const clash = p.roles.find((r) => r.emoji === emoji.key);
    if (clash) return fail(`${emoji.text} is already used for <@&${clash.roleId}> on that message.`);
    if (p.roles.length >= MAX_REACTIONS) return fail(`A message can have ${MAX_REACTIONS} different reactions at most. Make another panel.`);
    try {
      await message.react(emoji.react);
    } catch {
      return fail(`I couldn't react with ${emoji.text}. A custom emoji has to be from a server I'm in.`);
    }
    p.roles.push({ emoji: emoji.key, emojiText: emoji.text, roleId: role.id, label: interaction.options.getString('label')?.trim() || null });
    RR()[message.id] = p;
    save();
    if (p.own) await message.edit(v2(panelCard(p))).catch(() => null);
    await sendLog(c, 'bot_settings', logCard('bot_settings', 'Reaction Role Added', 'smile').text([
      `${emoji.text} ${e('arrow')} ${role} on ${message.url ?? 'a message'}`,
      `${e('crown')} **By:** <@${interaction.user.id}>`,
    ]));
    return interaction.editReply(v2(notice('ok', 'Reaction role added', `Reacting with ${emoji.text} now gives ${role}.${p.own ? '' : `\n-# On ${message.url ?? 'that message'}`}`)));
  },

  'reactionroles.edit': async (interaction, c) => {
    client ??= c;
    const o = interaction.options;
    const title = o.getString('title');
    const description = o.getString('description');
    const mode = o.getString('mode');
    const banner = o.getBoolean('banner');
    if (title === null && description === null && mode === null && banner === null) return reply(interaction, 'warn', 'Nothing to change', 'Give a new `title`, `description`, `mode` or `banner`.');
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const t = await target(interaction);
    if (t.error) return interaction.editReply(v2(notice('error', 'Not changed', t.error)));
    const p = RR()[t.message.id];
    if (!p?.own) return interaction.editReply(v2(notice('error', 'Not changed', 'Only panels made with `/reactionroles create` can be edited.')));
    if (title !== null) p.title = title.trim() || DEFAULT_TITLE;
    if (description !== null) p.description = /^(none|off|-)$/i.test(description.trim()) ? null : description.trim() || null;
    if (mode !== null) p.mode = mode;
    if (banner !== null) p.banner = banner;
    save();
    await t.message.edit(v2(panelCard(p))).catch(() => null);
    const what = [title !== null && 'title', description !== null && 'text', mode !== null && 'mode', banner !== null && (banner ? 'banner on' : 'banner off')].filter(Boolean).join(', ');
    return interaction.editReply(v2(notice('ok', 'Panel updated', `${t.message.url ?? 'The panel'}: ${what}. The roles and reactions are unchanged.`)));
  },

  'reactionroles.remove': async (interaction, c) => {
    client ??= c;
    const role = interaction.options.getRole('role', true);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const t = await target(interaction);
    if (t.error) return interaction.editReply(v2(notice('error', 'Not removed', t.error)));
    const { message } = t;
    const p = RR()[message.id];
    const entry = p?.roles.find((r) => r.roleId === role.id);
    if (!entry) return interaction.editReply(v2(notice('warn', 'Not on that message', `${role} isn't a reaction role there.`)));
    p.roles = p.roles.filter((r) => r !== entry);
    if (!p.roles.length && !p.own) delete RR()[message.id];
    save();
    // take the reaction off the message (everyone's needs Manage Messages; otherwise just mine)
    const reaction = message.reactions?.cache?.find((x) => keyOf(x.emoji) === entry.emoji);
    await (reaction?.remove?.() ?? Promise.resolve()).catch(() => reaction?.users?.remove(c.user.id).catch(() => null));
    if (p.own) await message.edit(v2(panelCard(p))).catch(() => null);
    return interaction.editReply(v2(notice('ok', 'Reaction role removed', `${entry.emojiText} no longer gives ${role}. People who have the role keep it.`)));
  },

  'reactionroles.list': (interaction) => {
    const list = Object.entries(RR()).filter(([, p]) => p.guildId === interaction.guildId);
    const lines = list.map(([id, p]) => {
      const url = `https://discord.com/channels/${p.guildId}/${p.channelId}/${id}`;
      const roles = p.roles.map((r) => `${r.emojiText} <@&${r.roleId}>`).join(' • ') || '*no roles yet*';
      return `${e('smile')} [${clean(trunc(p.title ?? 'Message', 50))}](${url}) in <#${p.channelId}> — ${MODES[p.mode] ?? 'Normal'}\n${roles}`;
    });
    return interaction.reply(v2(new Card(Colors.primary).title('Reaction Roles', 'smile', `${list.length} message${list.length === 1 ? '' : 's'}`).sep()
      .text(lines.length ? lines.join('\n\n') : 'None yet. Start with `/reactionroles create`.'), { ephemeral: true }));
  },
};
