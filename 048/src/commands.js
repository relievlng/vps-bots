// Slash command definitions and handlers.
const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
  MessageFlags,
  InteractionContextType,
  EmbedBuilder,
} = require('discord.js');
const { searchPins } = require('./pinterest');
const autopost = require('./autopost');
const store = require('./store');
const verify = require('./verify');
const autosetup = require('./autosetup');
const { buildDossier } = require('./dossier');
const { log, buildMessage, CATEGORIES } = require('./logger');
const { e } = require('./emojis');

const definitions = [
  new SlashCommandBuilder()
    .setName('setup')
    .setDescription('Configure the bot for this server')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) => s
      .setName('logs')
      .setDescription('Create the private log channels (or repair them)')
      .addRoleOption((o) => o
        .setName('staff_role').setDescription('Role that can read the log channels (admins always can)'))
      .addChannelOption((o) => o
        .setName('single_channel').setDescription('Send every log to this one channel instead of separate ones')
        .addChannelTypes(ChannelType.GuildText)))
    .addSubcommand((s) => s
      .setName('verify')
      .setDescription('Post the verification panel and set the verified role')
      .addChannelOption((o) => o
        .setName('channel').setDescription('Where to post the Verify button').setRequired(true)
        .addChannelTypes(ChannelType.GuildText))
      .addRoleOption((o) => o
        .setName('role').setDescription('Role given when someone verifies').setRequired(true))
      .addRoleOption((o) => o
        .setName('unverified_role').setDescription('Optional role given on join and removed on verify'))
      .addBooleanOption((o) => o
        .setName('captcha').setDescription('Ask a simple math question before verifying (default: on)'))),

  new SlashCommandBuilder()
    .setName('whois')
    .setDescription('Pull everything about a member')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .setContexts(InteractionContextType.Guild)
    .addUserOption((o) => o.setName('user').setDescription('Who to look up').setRequired(true)),

  new SlashCommandBuilder()
    .setName('verify')
    .setDescription('Manually verify a member')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
    .setContexts(InteractionContextType.Guild)
    .addUserOption((o) => o.setName('user').setDescription('Member to verify').setRequired(true)),

  new SlashCommandBuilder()
    .setName('unverify')
    .setDescription("Remove a member's verification")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
    .setContexts(InteractionContextType.Guild)
    .addUserOption((o) => o.setName('user').setDescription('Member to unverify').setRequired(true)),

  new SlashCommandBuilder()
    .setName('config')
    .setDescription("Show this server's bot settings")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild),

  new SlashCommandBuilder()
    .setName('huss')
    .setDescription('huss huss huss'),

  new SlashCommandBuilder()
    .setName('pfp')
    .setDescription('Get a random profile picture from Pinterest')
    .addStringOption((o) => o.setName('search').setDescription('What to search for (e.g. anime, dark, aesthetic)').setRequired(false)),

  new SlashCommandBuilder()
    .setName('banner')
    .setDescription('Get a random banner from Pinterest')
    .addStringOption((o) => o.setName('search').setDescription('What to search for (e.g. aesthetic, dark, anime)').setRequired(false)),

  new SlashCommandBuilder()
    .setName('autopost')
    .setDescription('Automatically post pfps or banners from Pinterest')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) => s
      .setName('start')
      .setDescription('Start auto-posting pfps or banners to a channel')
      .addStringOption((o) => o.setName('type').setDescription('What to post').setRequired(true)
        .addChoices({ name: 'pfp', value: 'pfp' }, { name: 'banner', value: 'banner' }))
      .addChannelOption((o) => o.setName('channel').setDescription('Channel to post in').setRequired(true)
        .addChannelTypes(ChannelType.GuildText))
      .addIntegerOption((o) => o.setName('interval').setDescription('Minutes between posts (default: 5)').setMinValue(1).setMaxValue(1440).setRequired(false)))
    .addSubcommand((s) => s
      .setName('stop')
      .setDescription('Stop auto-posting pfps or banners')
      .addStringOption((o) => o.setName('type').setDescription('What to stop').setRequired(true)
        .addChoices({ name: 'pfp', value: 'pfp' }, { name: 'banner', value: 'banner' }))),

  new SlashCommandBuilder()
    .setName('ban')
    .setDescription('Ban a member')
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers)
    .setContexts(InteractionContextType.Guild)
    .addUserOption((o) => o.setName('user').setDescription('Who to ban').setRequired(true))
    .addStringOption((o) => o.setName('reason').setDescription('Reason').setRequired(false))
    .addIntegerOption((o) => o.setName('delete_days').setDescription('Delete message history (days, 0–7)').setMinValue(0).setMaxValue(7).setRequired(false)),

  new SlashCommandBuilder()
    .setName('kick')
    .setDescription('Kick a member')
    .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers)
    .setContexts(InteractionContextType.Guild)
    .addUserOption((o) => o.setName('user').setDescription('Who to kick').setRequired(true))
    .addStringOption((o) => o.setName('reason').setDescription('Reason').setRequired(false)),

  new SlashCommandBuilder()
    .setName('timeout')
    .setDescription('Timeout a member')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .setContexts(InteractionContextType.Guild)
    .addUserOption((o) => o.setName('user').setDescription('Who to timeout').setRequired(true))
    .addIntegerOption((o) => o.setName('minutes').setDescription('Duration in minutes (max 40320 = 28 days)').setMinValue(1).setMaxValue(40320).setRequired(true))
    .addStringOption((o) => o.setName('reason').setDescription('Reason').setRequired(false)),

  new SlashCommandBuilder()
    .setName('untimeout')
    .setDescription('Remove a timeout from a member')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .setContexts(InteractionContextType.Guild)
    .addUserOption((o) => o.setName('user').setDescription('Who to un-timeout').setRequired(true)),

  new SlashCommandBuilder()
    .setName('warn')
    .setDescription('Warn a member (DMs them and logs it)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .setContexts(InteractionContextType.Guild)
    .addUserOption((o) => o.setName('user').setDescription('Who to warn').setRequired(true))
    .addStringOption((o) => o.setName('reason').setDescription('Reason').setRequired(true)),

  new SlashCommandBuilder()
    .setName('purge')
    .setDescription('Delete messages from this channel')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .setContexts(InteractionContextType.Guild)
    .addIntegerOption((o) => o.setName('amount').setDescription('How many messages to delete (1–100)').setMinValue(1).setMaxValue(100).setRequired(true))
    .addUserOption((o) => o.setName('user').setDescription('Only delete messages from this user').setRequired(false)),

  new SlashCommandBuilder()
    .setName('slowmode')
    .setDescription('Set slowmode in this channel')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
    .setContexts(InteractionContextType.Guild)
    .addIntegerOption((o) => o.setName('seconds').setDescription('Slowmode delay in seconds (0 = off)').setMinValue(0).setMaxValue(21600).setRequired(true)),

  new SlashCommandBuilder()
    .setName('lock')
    .setDescription('Prevent @everyone from sending messages in this channel')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
    .setContexts(InteractionContextType.Guild)
    .addStringOption((o) => o.setName('reason').setDescription('Reason').setRequired(false)),

  new SlashCommandBuilder()
    .setName('unlock')
    .setDescription('Restore @everyone messaging in this channel')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
    .setContexts(InteractionContextType.Guild),
].map((c) => c.toJSON());

async function handle(interaction) {
  switch (interaction.commandName) {
    case 'setup':
      return interaction.options.getSubcommand() === 'logs' ? setupLogs(interaction) : setupVerify(interaction);
    case 'whois':
      return whois(interaction);
    case 'verify':
      return manualVerify(interaction);
    case 'unverify':
      return manualUnverify(interaction);
    case 'config':
      return showConfig(interaction);
    case 'huss':
      return interaction.reply('huss huss huss');
    case 'pfp':
      return pinterestCmd(interaction, 'pfp');
    case 'banner':
      return pinterestCmd(interaction, 'banner');
    case 'autopost':
      return autopostCmd(interaction);
    case 'ban':
      return modBan(interaction);
    case 'kick':
      return modKick(interaction);
    case 'timeout':
      return modTimeout(interaction);
    case 'untimeout':
      return modUntimeout(interaction);
    case 'warn':
      return modWarn(interaction);
    case 'purge':
      return modPurge(interaction);
    case 'slowmode':
      return modSlowmode(interaction);
    case 'lock':
      return modLock(interaction);
    case 'unlock':
      return modUnlock(interaction);
  }
}

function modReason(interaction) {
  const r = interaction.options.getString('reason')?.trim() || 'No reason given';
  return `${r} — by ${interaction.user.tag}`;
}

async function modBan(interaction) {
  const user = interaction.options.getUser('user', true);
  const days = interaction.options.getInteger('delete_days') ?? 0;
  const reason = modReason(interaction);
  const member = await interaction.guild.members.fetch(user.id).catch(() => null);
  if (member) {
    if (member.id === interaction.user.id) return reply(interaction, "You can't ban yourself.");
    if (member.id === interaction.guild.ownerId) return reply(interaction, "You can't ban the server owner.");
    if (!member.bannable) return reply(interaction, "I can't ban them — their role is above mine.");
    if (interaction.user.id !== interaction.guild.ownerId &&
        interaction.member.roles.highest.comparePositionTo(member.roles.highest) <= 0) {
      return reply(interaction, 'That member has a role equal to or higher than yours.');
    }
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    await interaction.guild.members.ban(user.id, { deleteMessageDays: days, reason });
    await log(interaction.guild, 'moderation', {
      icon: 'ban', title: 'Member banned', color: 'red', user,
      fields: [
        { name: 'Moderator', value: `${interaction.user}`, inline: true },
        { name: 'Reason', value: interaction.options.getString('reason') || 'No reason given' },
      ],
    });
    return interaction.editReply(`${e('ban')} Banned **${user.tag}**.`);
  } catch (err) {
    return interaction.editReply(`Failed: ${err.message}`);
  }
}

async function modKick(interaction) {
  const user = interaction.options.getUser('user', true);
  const reason = modReason(interaction);
  const member = await interaction.guild.members.fetch(user.id).catch(() => null);
  if (!member) return reply(interaction, "That user isn't in this server.");
  if (member.id === interaction.user.id) return reply(interaction, "You can't kick yourself.");
  if (!member.kickable) return reply(interaction, "I can't kick them — their role is above mine.");
  if (interaction.user.id !== interaction.guild.ownerId &&
      interaction.member.roles.highest.comparePositionTo(member.roles.highest) <= 0) {
    return reply(interaction, 'That member has a role equal to or higher than yours.');
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    await member.kick(reason);
    await log(interaction.guild, 'moderation', {
      icon: 'kick', title: 'Member kicked', color: 'orange', user,
      fields: [
        { name: 'Moderator', value: `${interaction.user}`, inline: true },
        { name: 'Reason', value: interaction.options.getString('reason') || 'No reason given' },
      ],
    });
    return interaction.editReply(`${e('kick')} Kicked **${user.tag}**.`);
  } catch (err) {
    return interaction.editReply(`Failed: ${err.message}`);
  }
}

async function modTimeout(interaction) {
  const user = interaction.options.getUser('user', true);
  const minutes = interaction.options.getInteger('minutes', true);
  const reason = modReason(interaction);
  const member = await interaction.guild.members.fetch(user.id).catch(() => null);
  if (!member) return reply(interaction, "That user isn't in this server.");
  if (!member.moderatable) return reply(interaction, "I can't timeout them — their role is above mine.");
  if (interaction.user.id !== interaction.guild.ownerId &&
      interaction.member.roles.highest.comparePositionTo(member.roles.highest) <= 0) {
    return reply(interaction, 'That member has a role equal to or higher than yours.');
  }
  try {
    await member.timeout(minutes * 60_000, reason);
    const { duration } = require('./util');
    await log(interaction.guild, 'moderation', {
      icon: 'timeout', title: 'Member timed out', color: 'yellow', user,
      fields: [
        { name: 'Moderator', value: `${interaction.user}`, inline: true },
        { name: 'Duration', value: duration(minutes * 60_000), inline: true },
        { name: 'Reason', value: interaction.options.getString('reason') || 'No reason given' },
      ],
    });
    return reply(interaction, `${e('timeout')} Timed out **${user.tag}** for ${duration(minutes * 60_000)}.`);
  } catch (err) {
    return reply(interaction, `Failed: ${err.message}`);
  }
}

async function modUntimeout(interaction) {
  const user = interaction.options.getUser('user', true);
  const member = await interaction.guild.members.fetch(user.id).catch(() => null);
  if (!member) return reply(interaction, "That user isn't in this server.");
  try {
    await member.timeout(null);
    return reply(interaction, `✅ Removed timeout from **${user.tag}**.`);
  } catch (err) {
    return reply(interaction, `Failed: ${err.message}`);
  }
}

async function modWarn(interaction) {
  const user = interaction.options.getUser('user', true);
  const reason = interaction.options.getString('reason', true).trim();
  const member = await interaction.guild.members.fetch(user.id).catch(() => null);
  if (!member) return reply(interaction, "That user isn't in this server.");
  const dmSent = await user.send(
    `⚠️ You have been warned in **${interaction.guild.name}**.\n**Reason:** ${reason}`
  ).then(() => true).catch(() => false);
  await log(interaction.guild, 'moderation', {
    icon: 'warn', title: 'Member warned', color: 'yellow', user,
    fields: [
      { name: 'Moderator', value: `${interaction.user}`, inline: true },
      { name: 'DM sent', value: dmSent ? 'Yes' : 'No (DMs closed)', inline: true },
      { name: 'Reason', value: reason },
    ],
  });
  return reply(interaction, `⚠️ Warned **${user.tag}**.${dmSent ? ' They were DM\'d.' : ' (Could not DM them.)'}`);
}

async function modPurge(interaction) {
  const amount = interaction.options.getInteger('amount', true);
  const filterUser = interaction.options.getUser('user');
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    let messages = await interaction.channel.messages.fetch({ limit: filterUser ? 100 : amount });
    if (filterUser) messages = messages.filter((m) => m.author.id === filterUser.id).first(amount);
    const deleted = await interaction.channel.bulkDelete(messages, true);
    return interaction.editReply(`🗑️ Deleted **${deleted.size}** message${deleted.size !== 1 ? 's' : ''}${filterUser ? ` from **${filterUser.tag}**` : ''}.`);
  } catch (err) {
    return interaction.editReply(`Failed: ${err.message}`);
  }
}

async function modSlowmode(interaction) {
  const seconds = interaction.options.getInteger('seconds', true);
  try {
    await interaction.channel.setRateLimitPerUser(seconds);
    return reply(interaction, seconds === 0 ? '✅ Slowmode disabled.' : `✅ Slowmode set to **${seconds}s**.`);
  } catch (err) {
    return reply(interaction, `Failed: ${err.message}`);
  }
}

async function modLock(interaction) {
  const reason = interaction.options.getString('reason')?.trim() || 'Channel locked by moderator';
  try {
    await interaction.channel.permissionOverwrites.edit(interaction.guild.roles.everyone, {
      SendMessages: false,
    }, { reason });
    return reply(interaction, `🔒 Locked **${interaction.channel.name}**.`);
  } catch (err) {
    return reply(interaction, `Failed: ${err.message}`);
  }
}

async function modUnlock(interaction) {
  try {
    await interaction.channel.permissionOverwrites.edit(interaction.guild.roles.everyone, {
      SendMessages: null,
    });
    return reply(interaction, `🔓 Unlocked **${interaction.channel.name}**.`);
  } catch (err) {
    return reply(interaction, `Failed: ${err.message}`);
  }
}

function canPost(channel, me) {
  return channel.permissionsFor(me)?.has([
    PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks,
  ]);
}

async function setupLogs(interaction) {
  const single = interaction.options.getChannel('single_channel');
  const staffRole = interaction.options.getRole('staff_role');

  if (single) {
    if (!canPost(single, interaction.guild.members.me)) {
      return reply(interaction, `I need **View Channel**, **Send Messages** and **Embed Links** in ${single}.`);
    }
    store.set(interaction.guild.id, { logChannelId: single.id, logChannels: null });
    await log(interaction.guild, 'server', {
      icon: 'logs', title: 'Logging enabled', color: 'green', user: interaction.user,
      description: 'Every log will be posted in this channel.',
    });
    return reply(interaction, `${e('verified')} All logs will now go to ${single}.`);
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await autosetup.ensureLogChannels(interaction.guild, { staffRoleId: staffRole?.id });
  if (result.error) return interaction.editReply(result.error);

  const list = Object.entries(result.logChannels).map(([key, id]) => `<#${id}> — ${CATEGORIES[key].topic}`).join('\n');
  await log(interaction.guild, 'server', {
    icon: 'logs', title: 'Log channels ready', color: 'green', user: interaction.user,
    description: staffRole ? `${staffRole} can now read the logs.` : 'Only admins can see these channels.',
  });
  return interaction.editReply({
    content: `${e('verified')} Logs are set up in **${result.category.name}**${result.created.length ? ` (${result.created.length} channel(s) created)` : ''}:\n${list}`,
    allowedMentions: { parse: [] },
  });
}

async function setupVerify(interaction) {
  const channel = interaction.options.getChannel('channel', true);
  const role = interaction.options.getRole('role', true);
  const unverifiedRole = interaction.options.getRole('unverified_role');
  const captcha = interaction.options.getBoolean('captcha') ?? true;

  for (const r of [role, unverifiedRole].filter(Boolean)) {
    if (r.managed || r.id === interaction.guild.id) {
      return reply(interaction, `${r} can't be used — pick a normal role.`);
    }
    if (!r.editable) {
      return reply(interaction, `I can't manage ${r}. Drag my bot role above it in **Server Settings → Roles**, then try again.`);
    }
  }
  if (!canPost(channel, interaction.guild.members.me)) {
    return reply(interaction, `I need **View Channel**, **Send Messages** and **Embed Links** in ${channel}.`);
  }

  // Delete old verify panel if one exists
  const oldCfg = store.get(interaction.guild.id);
  if (oldCfg.verifyPanelChannelId && oldCfg.verifyPanelMsgId) {
    try {
      const oldCh = interaction.guild.channels.cache.get(oldCfg.verifyPanelChannelId);
      if (oldCh?.isTextBased()) {
        const oldMsg = await oldCh.messages.fetch(oldCfg.verifyPanelMsgId).catch(() => null);
        if (oldMsg?.deletable) await oldMsg.delete().catch(() => {});
      }
    } catch { /* old panel already gone */ }
  }

  store.set(interaction.guild.id, {
    verifiedRoleId: role.id,
    unverifiedRoleId: unverifiedRole?.id ?? null,
    captcha,
  });
  const panelMsg = await channel.send(verify.buildPanel(interaction.guild));
  store.set(interaction.guild.id, { verifyPanelChannelId: channel.id, verifyPanelMsgId: panelMsg.id });

  await log(interaction.guild, 'verification', {
    icon: 'shield',
    title: 'Verification set up',
    color: 'blue',
    user: interaction.user,
    fields: [
      { icon: 'channel', name: 'Panel', value: `${channel}`, inline: true },
      { icon: 'verified', name: 'Verified role', value: `${role}`, inline: true },
      { icon: 'roles', name: 'Unverified role', value: unverifiedRole ? `${unverifiedRole}` : 'None', inline: true },
      { icon: 'lock', name: 'Captcha', value: captcha ? 'On' : 'Off', inline: true },
    ],
  });

  return reply(interaction,
    `${e('verified')} Verification panel posted in ${channel}. Members who verify get ${role}.\n` +
    'Tip: hide your other channels from @everyone and allow them for the verified role, so new members only see the verify channel.');
}

async function whois(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const user = interaction.options.getUser('user', true);
  const card = await buildDossier(interaction.guild, user.id, { icon: 'info', title: `Who is ${user.username}?` });
  const message = buildMessage(card);
  return interaction.editReply({ ...message, flags: MessageFlags.IsComponentsV2 });
}

async function manualVerify(interaction) {
  const member = await interaction.guild.members.fetch(interaction.options.getUser('user', true).id).catch(() => null);
  if (!member) return reply(interaction, "That user isn't in this server.");
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const error = await verify.grantVerified(member, { by: interaction.user, method: 'Manual' });
  return interaction.editReply({ content: error ?? `${e('verified')} ${member} is now verified.`, allowedMentions: { parse: [] } });
}

async function manualUnverify(interaction) {
  const member = await interaction.guild.members.fetch(interaction.options.getUser('user', true).id).catch(() => null);
  if (!member) return reply(interaction, "That user isn't in this server.");
  const error = await verify.revokeVerified(member, { by: interaction.user });
  return reply(interaction, error ?? `${e('verified')} Removed verification from ${member}.`);
}

async function showConfig(interaction) {
  const cfg = store.get(interaction.guild.id);
  const fmt = (id, prefix) => (id ? `${prefix}${id}>` : 'Not set');
  const logLines = cfg.logChannels
    ? Object.entries(cfg.logChannels).map(([key, id]) => `${CATEGORIES[key]?.name ?? key}: <#${id}>`).join('\n')
    : cfg.logChannelId ? `Everything: <#${cfg.logChannelId}>` : 'Not set — run `/setup logs`';

  const message = buildMessage({
    icon: 'server',
    title: 'Bot settings',
    color: 'blue',
    fields: [
      { icon: 'logs', name: 'Log channels', value: logLines },
      { icon: 'people', name: 'Staff role (can read logs)', value: fmt(cfg.staffRoleId, '<@&'), inline: true },
      { icon: 'verified', name: 'Verified role', value: fmt(cfg.verifiedRoleId, '<@&'), inline: true },
      { icon: 'roles', name: 'Unverified role', value: fmt(cfg.unverifiedRoleId, '<@&'), inline: true },
      { icon: 'lock', name: 'Captcha', value: cfg.captcha ? 'On' : 'Off', inline: true },
    ],
    footer: `Server ID: ${interaction.guild.id}`,
  });
  return interaction.reply({ ...message, flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
}

function reply(interaction, content) {
  return interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}

async function autopostCmd(interaction) {
  const sub = interaction.options.getSubcommand();
  const type = interaction.options.getString('type');
  if (sub === 'start') {
    const channel = interaction.options.getChannel('channel');
    const interval = interaction.options.getInteger('interval') ?? 5;
    autopost.enable(interaction.client, interaction.guild.id, type, channel.id, interval);
    return interaction.reply({
      embeds: [new EmbedBuilder()
        .setColor(0x57F287)
        .setTitle('✅ Auto-post started')
        .addFields(
          { name: 'Type', value: type, inline: true },
          { name: 'Channel', value: `${channel}`, inline: true },
          { name: 'Interval', value: `every ${interval} min`, inline: true },
        )],
      flags: MessageFlags.Ephemeral,
    });
  } else {
    autopost.disable(interaction.guild.id, type);
    return interaction.reply({
      embeds: [new EmbedBuilder()
        .setColor(0xED4245)
        .setTitle('🛑 Auto-post stopped')
        .addFields({ name: 'Type', value: type, inline: true })],
      flags: MessageFlags.Ephemeral,
    });
  }
}

async function pinterestCmd(interaction, type) {
  const raw = interaction.options.getString('search') ?? '';
  const defaults = { pfp: 'aesthetic pfp', banner: 'black and white banner aesthetic' };
  const query = raw ? `${raw} ${type}` : defaults[type];
  await interaction.deferReply();
  try {
    const urls = await searchPins(query);
    if (!urls.length) return interaction.editReply('No results found on Pinterest for that search.');
    const url = urls[Math.floor(Math.random() * urls.length)];
    await interaction.editReply(url);
  } catch (err) {
    console.error('[pinterest]', err.message);
    await interaction.editReply('Could not reach Pinterest right now. Try again in a moment.');
  }
}

module.exports = { definitions, handle };
