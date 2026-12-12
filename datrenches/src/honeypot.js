// Honeypot channel: nobody should ever post here. Compromised accounts / spam bots blast every
// channel they can see, so anything posted here gets the author removed automatically.
import {
  ChannelType, Events, InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder,
} from 'discord.js';
import { db, save } from './store.js';
import { e } from './emojis.js';
import { logCard, sendLog } from './logs.js';
import { markBotDeleted } from './discordLogs.js';
import { Card, Colors, notice, reply, v2 } from './ui.js';
import { avatar, dur, quote, trunc, ts, userLine } from './util.js';

const ACTIONS = {
  kick: { warning: 'kicked', past: 'Kicked' },
  softban: { warning: 'kicked and your messages wiped', past: 'Softbanned (kicked + messages wiped)' },
  ban: { warning: 'permanently banned', past: 'Banned' },
};

export const commands = [
  new SlashCommandBuilder()
    .setName('honeypot')
    .setDescription('Trap compromised and spam accounts with a honeypot channel')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) => s.setName('setup').setDescription('Create (or choose) the honeypot channel and post the warning panel')
      .addChannelOption((o) => o.setName('channel').setDescription('Existing channel to use — leave empty to keep the current one or create one').addChannelTypes(ChannelType.GuildText))
      .addStringOption((o) => o.setName('action').setDescription('What happens to accounts that post there (default: kick)')
        .addChoices({ name: 'Kick', value: 'kick' }, { name: 'Softban (kick + delete their messages)', value: 'softban' }, { name: 'Ban', value: 'ban' })))
    .addSubcommand((s) => s.setName('disable').setDescription('Turn the honeypot off (the channel is kept)'))
    .addSubcommand((s) => s.setName('stats').setDescription('How many accounts the honeypot has caught')),
];

export function panel() {
  const h = db.honeypot;
  return new Card(Colors.primary)
    .text(`## ${e('warning')} Honeypot Channel\n${e('shield')} **This is a honeypot channel.**`)
    .sep()
    .text(`If you type or send **anything** in this channel you will be **${ACTIONS[h.action]?.warning ?? 'kicked'}**.`)
    .sep()
    .text(`${e('noentry')} Do not message here for any reason\n${e('staff')} Staff will never ask you to post in this channel`)
    .sep()
    .text(`This channel exists to catch compromised accounts that send spam.\n-# ${e('trap')} Accounts caught so far: **${h.caught}**`);
}

let panelTimer = null;
function refreshPanel(client) {
  clearTimeout(panelTimer);
  panelTimer = setTimeout(async () => {
    const h = db.honeypot;
    if (!h.channelId || !h.messageId) return;
    const channel = await client.channels.fetch(h.channelId).catch(() => null);
    const msg = await channel?.messages.fetch(h.messageId).catch(() => null);
    await msg?.edit(v2(panel())).catch(() => null);
  }, 5000);
}

export function register(client) {
  client.on(Events.MessageCreate, (msg) => onMessage(client, msg).catch((err) => console.warn('[honeypot]', err.message)));
}

const busy = new Set();

async function purgeRecent(guild, userId, minutes) {
  const since = Date.now() - minutes * 60_000;
  let total = 0;
  for (const channel of guild.channels.cache.values()) {
    if (!channel.isTextBased?.() || !channel.messages?.cache?.size) continue;
    const ids = channel.messages.cache.filter((m) => m.author?.id === userId && m.createdTimestamp > since).map((m) => m.id);
    if (!ids.length) continue;
    ids.forEach((id) => markBotDeleted(id, 'Honeypot cleanup'));
    const res = await channel.bulkDelete(ids, true).catch(() => null);
    total += res?.size ?? 0;
  }
  return total;
}

async function onMessage(client, msg) {
  const h = db.honeypot;
  if (!h.channelId || msg.channelId !== h.channelId || !msg.guild) return;
  if (msg.author.id === client.user.id || msg.id === h.messageId) return;

  markBotDeleted(msg.id, 'Honeypot');
  await msg.delete().catch(() => null);
  if (msg.webhookId || msg.system) return;

  const member = msg.member ?? (await msg.guild.members.fetch(msg.author.id).catch(() => null));
  if (!member) return;

  if (member.permissions.has(PermissionFlagsBits.ManageGuild)) {
    const n = await msg.channel.send({
      ...v2(new Card(Colors.light).text(`${e('shield')} ${msg.author} you're staff, so the honeypot ignored you — your message was just removed.`)),
      allowedMentions: { users: [msg.author.id] },
    }).catch(() => null);
    if (n) setTimeout(() => n.delete().catch(() => null), 6000);
    return;
  }

  if (busy.has(member.id)) return; // a spam bot usually fires several messages at once
  busy.add(member.id);
  setTimeout(() => busy.delete(member.id), 30_000);

  const guild = msg.guild;
  const action = ACTIONS[h.action] ? h.action : 'kick';
  const roles = member.roles.cache.filter((r) => r.id !== guild.id).map(String);

  // DM first — after the kick we may not share a server any more
  const dmCard = new Card(Colors.magenta)
    .title(`Removed from ${guild.name}`, 'trap')
    .text('Your account sent a message in our **honeypot channel** — a channel nobody is supposed to post in. This almost always means an account has been **compromised** and is sending spam.')
    .sep()
    .text([
      '**Secure your account:**',
      `${e('key')} Change your password (this logs out other sessions)`,
      `${e('shieldcheck')} Turn on two-factor authentication`,
      `${e('sliders')} User Settings → Authorized Apps: remove anything you don't recognise`,
      `${e('warning')} Never run scripts or "verify" links that people send you`,
    ])
    .sep()
    .text(action === 'ban'
      ? `You were **banned**. If this was a mistake, contact the ${guild.name} staff.`
      : `You were **${ACTIONS[action].warning}**. Once your account is secure you're welcome to rejoin.`);
  const dmed = await member.send(v2(dmCard)).then(() => true).catch(() => false);

  const reason = `Honeypot: posted in #${msg.channel.name}`;
  let ok = true;
  let error = null;
  let purged = 0;
  try {
    if (action === 'kick') {
      purged = await purgeRecent(guild, member.id, 60);
      await member.kick(reason);
    } else {
      await guild.bans.create(member.id, { reason, deleteMessageSeconds: action === 'softban' ? 86_400 : 604_800 });
      if (action === 'softban') await guild.bans.remove(member.id, 'Honeypot softban — unbanned so they can rejoin');
    }
  } catch (err) {
    ok = false;
    error = err.message;
  }

  h.caught += 1;
  save();
  refreshPanel(client);

  const attachments = msg.attachments.size ? `\n${e('file')} **Attachments:** ${msg.attachments.map((a) => trunc(a.name, 40)).join(', ')}` : '';
  const looksSpammy = /https?:\/\/|discord\.gg|@everyone|@here/i.test(msg.content ?? '');
  await sendLog(client, 'honeypot', logCard('honeypot', ok ? `Honeypot • ${ACTIONS[action].past}` : 'Honeypot • Action Failed', ok ? 'trap' : 'warning')
    .section([
      `${e('staff')} **User:** ${userLine(msg.author)}${msg.author.bot ? ' `BOT`' : ''}`,
      `${e('calendar')} **Account age:** ${dur(Date.now() - msg.author.createdTimestamp)} • **Joined:** ${member.joinedAt ? ts(member.joinedAt) : '?'}`,
      `${e('tag')} **Roles:** ${roles.length ? trunc(roles.join(' '), 400) : '*none*'}`,
    ], { thumbnail: avatar(msg.author) })
    .sep()
    .text(`**What they sent**${looksSpammy ? ` ${e('warning')} *contains links/mass pings*` : ''}\n${quote(msg.content || '(no text)', 1200)}${attachments}`)
    .sep()
    .text([
      `${e('bolt')} **Action:** ${ok ? ACTIONS[action].past : `failed — ${error} (check my role is above theirs)`}`,
      action === 'kick' ? `${e('trash')} **Recent messages cleaned up:** ${purged}` : `${e('trash')} Discord removed their recent messages with the ban`,
      `${e('mail')} **DM delivered:** ${dmed ? 'yes' : 'no (DMs closed)'}`,
      `${e('trap')} **Total caught:** ${h.caught}`,
      `-# User ID ${msg.author.id}`,
    ]));
}

async function setup(interaction) {
  const guild = interaction.guild;
  const me = guild.members.me;
  const action = interaction.options.getString('action') ?? db.honeypot.action ?? 'kick';
  // changing only the action keeps the honeypot channel you have
  let channel = interaction.options.getChannel('channel') ?? (db.honeypot.channelId ? guild.channels.cache.get(db.honeypot.channelId) ?? null : null);
  const need = [PermissionFlagsBits.ManageMessages, action === 'kick' ? PermissionFlagsBits.KickMembers : PermissionFlagsBits.BanMembers];
  if (!channel) need.push(PermissionFlagsBits.ManageChannels);
  if (!me.permissions.has(need)) {
    return reply(interaction, 'error', 'Missing permissions', `I need **Manage Messages**, **${action === 'kick' ? 'Kick' : 'Ban'} Members**${channel ? '' : ' and **Manage Channels**'}.`);
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  if (channel) {
    // Safety: never turn a normal chat channel into a kick trap
    const recent = await channel.messages.fetch({ limit: 30 }).catch(() => null);
    const people = recent ? recent.filter((m) => !m.author?.bot && !m.system && m.id !== db.honeypot.messageId).size : 0;
    if (people > 0) {
      return interaction.editReply(v2(notice('error', 'Pick an empty channel', `${channel} already has normal chat in it — anyone typing there would get **${ACTIONS[action].warning}**.\nLeave \`channel\` empty and I'll create a dedicated #honeypot channel instead.`)));
    }
  }

  if (!channel) {
    channel = await guild.channels.create({
      name: 'honeypot',
      type: ChannelType.GuildText,
      topic: 'Do NOT post here. Anything sent in this channel gets you removed automatically.',
      position: 0,
      reason: `Honeypot setup by ${interaction.user.tag}`,
    });
  }
  const h = db.honeypot;
  if (h.channelId && h.messageId) {
    const oldChannel = await interaction.client.channels.fetch(h.channelId).catch(() => null);
    await oldChannel?.messages.delete(h.messageId).catch(() => null);
  }
  h.channelId = channel.id;
  h.action = action;
  const msg = await channel.send(v2(panel()));
  h.messageId = msg.id;
  save();
  await interaction.editReply(v2(notice('ok', 'Honeypot armed', [
    `${e('trap')} Channel: ${channel}`,
    `${e('bolt')} Action: **${ACTIONS[action].past}**`,
    `${e('shield')} Staff with **Manage Server** are ignored (their message is just deleted).`,
    '-# Tip: keep the channel near the top of the list and visible to everyone — spam bots post in the first channels they see.',
  ].join('\n'))));
}

const stats = () => [
  `${e('trap')} **Caught:** ${db.honeypot.caught} account(s)`,
  `${e('hash')} **Channel:** ${db.honeypot.channelId ? `<#${db.honeypot.channelId}>` : '*not set up*'}`,
  `${e('bolt')} **Action:** ${ACTIONS[db.honeypot.action]?.past ?? 'Kick'}`,
].join('\n');

export const onCommand = {
  'honeypot.setup': setup,
  'honeypot.disable': (i) => {
    db.honeypot.channelId = null;
    db.honeypot.messageId = null;
    save();
    return reply(i, 'ok', 'Honeypot disabled', 'The channel was kept — delete it yourself if you don\'t need it.');
  },
  'honeypot.stats': (i) => reply(i, 'info', 'Honeypot stats', stats()),
};
