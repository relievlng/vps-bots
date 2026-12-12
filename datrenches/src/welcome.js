// Welcome message (main bot): greets every new member in your welcome channel and sends them to the rules
// (a button straight to the rules message, then to the verify panel), says who invited them, and DMs them the
// same buttons (people can't see channels they aren't allowed in yet, but a DM always reaches them).
// /setup welcome turns it on and picks the channel.
import {
  ChannelType, Events, PermissionFlagsBits,
} from 'discord.js';
import { config } from './config.js';
import { db, save } from './store.js';
import { e } from './emojis.js';
import { joinInfo } from './invites.js';
import { rulesLink } from './rules.js';
import {
  brandName, Card, Colors, linkBtn, notice, reply, v2,
} from './ui.js';
import { avatar, clean } from './util.js';

const W = () => db.welcome;
const inMainGuild = (guild) => !config.guildId || guild?.id === config.guildId;

function verifyLink(guildId) {
  const v = db.verify;
  if (!v.channelId) return null;
  return { channelId: v.channelId, url: `https://discord.com/channels/${guildId}/${v.channelId}${v.messageId ? `/${v.messageId}` : ''}` };
}

const ordinal = (n) => {
  const v = n % 100;
  return `${n}${['th', 'st', 'nd', 'rd'][(v - 20) % 10] || ['th', 'st', 'nd', 'rd'][v] || 'th'}`;
};

/** Your own welcome line with {user} {name} {server} {count} {rules} filled in */
function fill(template, member) {
  const rules = rulesLink(member.guild.id);
  const values = {
    user: `<@${member.id}>`,
    name: clean(member.displayName ?? member.user.username),
    server: clean(brandName()),
    count: String(member.guild.memberCount ?? ''),
    rules: rules ? `<#${rules.channelId}>` : 'the rules',
  };
  return template.replace(/\{(user|name|server|count|rules)\}/gi, (m, k) => values[k.toLowerCase()]);
}

function buttons(card, guildId) {
  const rules = rulesLink(guildId);
  const verify = verifyLink(guildId);
  return card.buttons(
    rules ? linkBtn(rules.url, 'Read the rules', 'file') : null,
    verify && verify.channelId !== rules?.channelId ? linkBtn(verify.url, 'Verify', 'shieldcheck') : null,
  );
}

/** The welcome card posted in your welcome channel. info = how they joined (from invite tracking) */
export function welcomeCard(member, info = null) {
  const guildId = member.guild.id;
  const rules = rulesLink(guildId);
  const verify = verifyLink(guildId);
  const card = new Card(Colors.primary).banner().section([
    `## ${e('heart')} Welcome to ${clean(brandName())}!`,
    W().message ? fill(W().message, member) : `Hey <@${member.id}>, welcome to the city! You're our **${ordinal(member.guild.memberCount ?? 1)}** member.`,
  ], { thumbnail: avatar(member.user) });
  const steps = [rules ? `${e('file')} **Start here:** read the rules in <#${rules.channelId}>` : `${e('file')} **Start here:** read the rules before you jump in`];
  if (verify) {
    steps.push(verify.channelId === rules?.channelId
      ? `${e('shieldcheck')} Then press **Verify** under them to unlock the server`
      : `${e('shieldcheck')} Then verify in <#${verify.channelId}> to unlock the server`);
  }
  if (info?.kind === 'invite' && info.inviterId && info.inviterId !== member.id) {
    steps.push(`${e('invite')} Invited by <@${info.inviterId}>${info.total != null ? ` (they've invited **${info.total}** ${info.total === 1 ? 'person' : 'people'})` : ''}`);
  }
  card.sep().text(steps);
  return buttons(card, guildId);
}

/** The DM version: same buttons, no pings */
export function welcomeDm(member) {
  const rules = rulesLink(member.guild.id);
  const verify = verifyLink(member.guild.id);
  const card = new Card(Colors.primary).banner().title(`Welcome to ${clean(brandName())}!`, 'heart').text([
    `Thanks for joining, **${clean(member.displayName ?? member.user.username)}**!`,
    rules ? 'Start with the rules: they keep the city fun for everyone.' : 'Read the rules in the server before you jump in.',
    verify ? 'Then press **Verify** to unlock the rest of the server.' : null,
  ]);
  return buttons(card, member.guild.id);
}

async function greet(client, member) {
  const w = W();
  if (!w.enabled || member.user.bot || !inMainGuild(member.guild)) return;
  const info = await joinInfo(member).catch(() => null);
  if (w.channelId) {
    const channel = await client.channels.fetch(w.channelId).catch(() => null);
    if (channel?.isTextBased?.()) {
      await channel.send({ ...v2(welcomeCard(member, info)), allowedMentions: { users: [member.id] } })
        .catch((err) => console.warn(`[welcome] Could not post in #${channel.name}: ${err.message}`));
    }
  }
  if (w.dm) await member.send(v2(welcomeDm(member))).catch(() => null); // their DMs are closed
}

export function register(client) {
  client.on(Events.GuildMemberAdd, (member) => greet(client, member).catch((err) => console.warn(`[welcome] ${err.message}`)));
}

// /setup welcome is part of the /setup command (see setup.js)
export const setupWelcomeOptions = (s) => s.setName('welcome').setDescription('Greet new members and send them to the rules')
  .addChannelOption((o) => o.setName('channel').setDescription('Where to welcome people').setRequired(true).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
  .addBooleanOption((o) => o.setName('dm').setDescription('Also DM them the welcome with the rules button (default: yes)'))
  .addStringOption((o) => o.setName('message').setDescription('Your own welcome line: {user} {name} {server} {count} {rules} — "default" resets').setMaxLength(300))
  .addBooleanOption((o) => o.setName('enabled').setDescription('False turns welcome messages off'));

async function setupWelcome(interaction) {
  const o = interaction.options;
  const channel = o.getChannel('channel', true);
  const w = W();
  if (o.getBoolean('enabled') === false) {
    w.enabled = false;
    save();
    return reply(interaction, 'ok', 'Welcome messages off', 'New members won\'t be greeted. Run `/setup welcome` again to turn them back on.');
  }
  const me = interaction.guild.members.me;
  if (me && channel.permissionsFor?.(me) && !channel.permissionsFor(me).has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
    return reply(interaction, 'error', 'I can\'t post there', `Let me see and send messages in ${channel} first.`);
  }
  const message = o.getString('message');
  Object.assign(w, {
    enabled: true,
    channelId: channel.id,
    dm: o.getBoolean('dm') ?? w.dm ?? true,
    message: message === null ? w.message : /^(default|reset|off)$/i.test(message.trim()) ? null : message.trim(),
  });
  save();
  const rules = rulesLink(interaction.guildId);
  const everyone = interaction.guild.roles.everyone;
  const visible = channel.permissionsFor?.(everyone)?.has(PermissionFlagsBits.ViewChannel) !== false;
  const notes = [
    `${e('hash')} New members are greeted in ${channel}${w.dm ? ' and by DM' : ''}.`,
    rules ? `${e('file')} **Read the rules** takes them to <#${rules.channelId}>.` : `${e('warning')} Post your rules with \`/setup rules\` so the welcome can send people there.`,
    visible ? null : `${e('warning')} New members can't see ${channel} yet, so only the DM reaches them. Let @everyone view it (read-only) if you want them to see the welcome there.`,
    rules?.channelId === channel.id ? `${e('info')} That's your rules channel, so welcomes will pile up under the rules. A separate #welcome channel looks cleaner.` : null,
    `-# Here's a preview with you as the new member:`,
  ];
  return interaction.reply(v2([notice('ok', 'Welcome messages on', notes.filter(Boolean).join('\n')), welcomeCard(interaction.member)], { ephemeral: true }));
}

export const onCommand = { 'setup.welcome': setupWelcome };
