// Moderation: /warn /warnings /timeout /kick /ban /unban /purge /case /channel, and right-click a member →
// Apps → Moderate (warn, time out, kick or ban in two clicks). Every action gets a case number, a DM and a log.
import {
  ApplicationCommandType, ButtonStyle, ChannelType, ContextMenuCommandBuilder, InteractionContextType, LabelBuilder,
  MessageFlags, ModalBuilder, PermissionFlagsBits, SlashCommandBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { addCase, addWarning, db, save } from './store.js';
import { e } from './emojis.js';
import { logCard, sendLog } from './logs.js';
import {
  btn, Card, Colors, notice, reply, v2,
} from './ui.js';
import {
  avatar, clean, dur, parseDuration, trunc, ts, userLine,
} from './util.js';

const P = PermissionFlagsBits;
const base = (name, desc, perm) =>
  new SlashCommandBuilder().setName(name).setDescription(desc).setDefaultMemberPermissions(perm).setContexts(InteractionContextType.Guild);
const userOpt = (o) => o.setName('user').setDescription('Who').setRequired(true);
const reasonOpt = (o) => o.setName('reason').setDescription('Why (they see this in their DM)').setMaxLength(400);
const channelOpt = (o) => o.setName('channel').setDescription('Which channel (default: this one)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);

const MAX_TIMEOUT = 28 * 864e5;
const OFF = /^(off|none|remove|0|unmute|untimeout|no)$/i;
// what the /timeout duration box suggests
const TIMEOUTS = [
  ['60 seconds', '60s'], ['5 minutes', '5m'], ['10 minutes', '10m'], ['30 minutes', '30m'], ['1 hour', '1h'], ['6 hours', '6h'],
  ['12 hours', '12h'], ['1 day', '1d'], ['3 days', '3d'], ['1 week', '7d'], ['28 days (the longest)', '28d'], ['Remove their timeout', 'off'],
];
const SLOWMODES = [
  ['Off', 0], ['5 seconds', 5], ['10 seconds', 10], ['15 seconds', 15], ['30 seconds', 30], ['1 minute', 60], ['2 minutes', 120],
  ['5 minutes', 300], ['10 minutes', 600], ['15 minutes', 900], ['30 minutes', 1800], ['1 hour', 3600], ['2 hours', 7200], ['6 hours', 21600],
];

export const commands = [
  new ContextMenuCommandBuilder().setName('Moderate').setType(ApplicationCommandType.User)
    .setDefaultMemberPermissions(P.ModerateMembers).setContexts(InteractionContextType.Guild),
  base('warn', 'Warn a member (they get a DM)', P.ModerateMembers)
    .addUserOption(userOpt).addStringOption((o) => reasonOpt(o).setRequired(true)),
  base('warnings', 'See a member\'s warnings (and clear them)', P.ModerateMembers).addUserOption(userOpt),
  base('timeout', 'Time out a member, or take their timeout away', P.ModerateMembers)
    .addUserOption(userOpt)
    .addStringOption((o) => o.setName('duration').setDescription('Pick one, or type e.g. 10m, 2h, 1d (28d at most). "off" removes it')
      .setRequired(true).setAutocomplete(true).setMaxLength(20))
    .addStringOption(reasonOpt),
  base('kick', 'Kick a member (they get a DM)', P.KickMembers).addUserOption(userOpt).addStringOption(reasonOpt),
  base('ban', 'Ban someone, even if they already left', P.BanMembers)
    .addUserOption(userOpt)
    .addStringOption(reasonOpt)
    .addIntegerOption((o) => o.setName('delete_messages').setDescription('Also delete their recent messages')
      .addChoices({ name: 'Don\'t delete', value: 0 }, { name: 'Last hour', value: 3600 }, { name: 'Last 24 hours', value: 86400 }, { name: 'Last 7 days', value: 604800 })),
  base('unban', 'Unban someone', P.BanMembers)
    .addStringOption((o) => o.setName('user').setDescription('Start typing their name, or paste their ID').setRequired(true).setAutocomplete(true).setMaxLength(40))
    .addStringOption(reasonOpt),
  base('purge', 'Delete the last messages in this channel', P.ManageMessages)
    .addIntegerOption((o) => o.setName('amount').setDescription('How many (1-100)').setRequired(true).setMinValue(1).setMaxValue(100))
    .addUserOption((o) => o.setName('user').setDescription('Only delete messages from this person')),
  base('case', 'Look up a moderation case', P.ModerateMembers)
    .addIntegerOption((o) => o.setName('number').setDescription('Case number (or start typing a name)').setRequired(true).setMinValue(1).setAutocomplete(true)),
  base('channel', 'Lock, unlock or slow down a channel', P.ManageChannels)
    .addSubcommand((s) => s.setName('lock').setDescription('Stop members from talking in a channel').addChannelOption(channelOpt)
      .addStringOption((o) => o.setName('reason').setDescription('Shown in the channel').setMaxLength(400)))
    .addSubcommand((s) => s.setName('unlock').setDescription('Let members talk in a channel again').addChannelOption(channelOpt))
    .addSubcommand((s) => s.setName('slowmode').setDescription('Make members wait between messages')
      .addIntegerOption((o) => o.setName('delay').setDescription('Time between messages').setRequired(true).addChoices(...SLOWMODES.map(([name, value]) => ({ name, value }))))
      .addChannelOption(channelOpt)),
];

function hierarchyProblem(interaction, target, action) {
  const { guild, member: mod } = interaction;
  if (!target) return 'That user is not in this server.';
  if (target.id === mod.id) return 'You can\'t do that to yourself.';
  if (target.id === guild.ownerId) return 'You can\'t do that to the server owner.';
  if (target.id === guild.members.me.id) return 'Nice try.';
  if (mod.id !== guild.ownerId && target.roles.highest.position >= mod.roles.highest.position) return 'That member\'s top role is higher than or equal to yours.';
  if (action === 'kick' && !target.kickable) return 'I can\'t kick that member — move my role above theirs.';
  if (action === 'ban' && !target.bannable) return 'I can\'t ban that member — move my role above theirs.';
  if (action === 'timeout' && !target.moderatable) return 'I can\'t time out that member — move my role above theirs.';
  return null;
}

async function dm(user, guild, title, icon, lines) {
  const card = new Card(Colors.magenta).title(title, icon, guild.name).sep().text(lines);
  return user.send(v2(card)).then(() => true).catch(() => false);
}

// Which log channel a case goes to (anything else: 🛡️》mod-actions)
const CASE_LOGS = {
  Ban: 'mod_bans', Unban: 'mod_bans', Kick: 'mod_kicks', Timeout: 'mod_timeouts', 'Timeout Removed': 'mod_timeouts',
  Warn: 'mod_warns', 'Warnings Cleared': 'mod_warns',
};

/** Creates the case number now; call .log() after replying to the moderator. */
export function openCase(client, { type, icon, target, mod, reason, extra = [] }) {
  const id = addCase({ type, targetId: target.id, targetTag: target.tag, modId: mod.id, modTag: mod.tag, reason: reason ?? null, extra });
  const logType = CASE_LOGS[type] ?? 'moderation';
  const log = () => sendLog(client, logType, logCard(logType, `Case #${id} • ${type}`, icon)
    .section([
      `${e('staff')} **User:** ${userLine(target)}`,
      `${e('crown')} **Moderator:** ${userLine(mod)}`,
      `${e('file')} **Reason:** ${reason || '*No reason given*'}`,
    ], { thumbnail: avatar(target) })
    .text([...extra, `-# User ID ${target.id}`]));
  return { id, log };
}

// ── The actions (shared by the slash commands and the Moderate menu) ──
// DMs + Discord actions + logs can take longer than Discord's 3 second reply limit, so they defer first.
// ephemeral: only the moderator sees the answer (the Moderate menu); the slash commands answer in the channel.
const defer = (interaction, ephemeral) => interaction.deferReply(ephemeral ? { flags: MessageFlags.Ephemeral } : {});
const done = (interaction, title, icon, lines) => interaction.editReply(v2(new Card(Colors.light).title(title, icon).text(lines)));
const failDeferred = (interaction, title, body) => interaction.editReply(v2(notice('error', title, body)));
const banCache = new Map(); // guildId -> { at, list }

async function doWarn(interaction, client, { user, member, reason, ephemeral = false }) {
  const problem = member ? hierarchyProblem(interaction, member, 'warn') : null;
  if (problem) return reply(interaction, 'error', 'Can\'t warn', problem);
  if (!reason) return reply(interaction, 'error', 'Give a reason', 'Warnings need a reason, so they know what they did.');
  await defer(interaction, ephemeral);
  const total = addWarning(user.id, { reason, modId: interaction.user.id });
  const dmed = await dm(user, interaction.guild, 'You received a warning', 'warning', [`${e('file')} **Reason:** ${reason}`, `${e('list')} You now have **${total}** warning(s).`]);
  const c = openCase(client, { type: 'Warn', icon: 'warning', target: user, mod: interaction.user, reason, extra: [`${e('list')} **Total warnings:** ${total}`, `${e('mail')} **DM delivered:** ${dmed ? 'yes' : 'no'}`] });
  await done(interaction, `Warned ${user.username}`, 'warning', [`${e('file')} ${reason}`, `-# Case #${c.id} • ${total} warning(s) total${dmed ? '' : ' • couldn\'t DM them'}`]);
  await c.log();
}

async function doTimeout(interaction, client, { member, ms, reason, ephemeral = false }) {
  const problem = hierarchyProblem(interaction, member, 'timeout');
  if (problem) return reply(interaction, 'error', 'Can\'t time out', problem);
  if (!ms || ms > MAX_TIMEOUT) return reply(interaction, 'error', 'Check the duration', 'Use something like `10m`, `2h` or `1d` (28 days at most), or `off` to take a timeout away.');
  await defer(interaction, ephemeral);
  await member.timeout(ms, `${interaction.user.tag}: ${reason ?? 'no reason'}`);
  const dmed = await dm(member.user, interaction.guild, 'You were timed out', 'timeout', [`${e('clock')} **Duration:** ${dur(ms)} (until ${ts(Date.now() + ms, 'f')})`, `${e('file')} **Reason:** ${reason ?? 'No reason given'}`]);
  const c = openCase(client, { type: 'Timeout', icon: 'timeout', target: member.user, mod: interaction.user, reason, extra: [`${e('clock')} **Duration:** ${dur(ms)} • ends ${ts(Date.now() + ms)}`] });
  await done(interaction, `Timed out ${member.user.username}`, 'timeout', [`${e('clock')} ${dur(ms)} • ends ${ts(Date.now() + ms)}`, `-# Case #${c.id}${dmed ? '' : ' • couldn\'t DM them'}`]);
  await c.log();
}

async function doUntimeout(interaction, client, { member, reason, ephemeral = false }) {
  const problem = hierarchyProblem(interaction, member, 'timeout');
  if (problem) return reply(interaction, 'error', 'Can\'t do that', problem);
  if (!member.isCommunicationDisabled()) return reply(interaction, 'info', 'Not timed out', `${member} isn't timed out.`);
  await defer(interaction, ephemeral);
  await member.timeout(null, `${interaction.user.tag}: ${reason ?? 'no reason'}`);
  const c = openCase(client, { type: 'Timeout Removed', icon: 'unlock', target: member.user, mod: interaction.user, reason });
  await done(interaction, `Removed ${member.user.username}'s timeout`, 'unlock', `-# Case #${c.id}`);
  await c.log();
}

async function doKick(interaction, client, { member, reason, ephemeral = false }) {
  const problem = hierarchyProblem(interaction, member, 'kick');
  if (problem) return reply(interaction, 'error', 'Can\'t kick', problem);
  await defer(interaction, ephemeral);
  const dmed = await dm(member.user, interaction.guild, 'You were kicked', 'kick', [`${e('file')} **Reason:** ${reason ?? 'No reason given'}`]);
  await member.kick(`${interaction.user.tag}: ${reason ?? 'no reason'}`);
  const c = openCase(client, { type: 'Kick', icon: 'kick', target: member.user, mod: interaction.user, reason, extra: [`${e('mail')} **DM delivered:** ${dmed ? 'yes' : 'no'}`] });
  await done(interaction, `Kicked ${member.user.username}`, 'kick', `-# Case #${c.id}`);
  await c.log();
}

async function doBan(interaction, client, { user, member, reason, deleteSeconds = 0, ephemeral = false }) {
  if (member) {
    const problem = hierarchyProblem(interaction, member, 'ban');
    if (problem) return reply(interaction, 'error', 'Can\'t ban', problem);
  }
  await defer(interaction, ephemeral);
  const dmed = member ? await dm(user, interaction.guild, 'You were banned', 'hammer', [`${e('file')} **Reason:** ${reason ?? 'No reason given'}`]) : false;
  await interaction.guild.bans.create(user.id, { reason: `${interaction.user.tag}: ${reason ?? 'no reason'}`, deleteMessageSeconds: deleteSeconds });
  banCache.delete(interaction.guildId);
  const c = openCase(client, {
    type: 'Ban', icon: 'hammer', target: user, mod: interaction.user, reason,
    extra: [`${e('trash')} **Messages deleted:** ${deleteSeconds ? `last ${dur(deleteSeconds * 1000)}` : 'none'}`, `${e('mail')} **DM delivered:** ${dmed ? 'yes' : 'no'}`],
  });
  await done(interaction, `Banned ${user.username}`, 'hammer', `-# Case #${c.id}`);
  await c.log();
}

/** The server's bans (for /unban's suggestions), kept for a minute */
async function bansOf(guild) {
  const hit = banCache.get(guild.id);
  if (hit && Date.now() - hit.at < 60_000) return hit.list;
  let bans = null;
  try {
    bans = await guild.bans.fetch({ limit: 1000 });
  } catch {
    bans = null; // no Ban Members permission: you can still paste an ID
  }
  const list = bans ? [...bans.values()].map((b) => ({ id: b.user.id, name: b.user.username, display: b.user.globalName ?? null, reason: b.reason ?? null })) : [];
  banCache.set(guild.id, { at: Date.now(), list });
  return list;
}

async function unban(interaction, client) {
  const raw = interaction.options.getString('user', true).trim();
  const reason = interaction.options.getString('reason') ?? undefined;
  await defer(interaction);
  let id = /^(?:<@!?)?(\d{17,20})>?$/.exec(raw)?.[1];
  if (!id) {
    const q = raw.replace(/^@/, '').toLowerCase();
    const bans = await bansOf(interaction.guild);
    id = (bans.find((b) => b.name.toLowerCase() === q || b.display?.toLowerCase() === q) ?? bans.find((b) => b.name.toLowerCase().includes(q)))?.id;
  }
  const user = id ? await client.users.fetch(id).catch(() => null) : null;
  if (!user) return failDeferred(interaction, 'Who?', `No banned user matches \`${clean(trunc(raw, 40))}\`. Pick someone from the list that pops up while you type.`);
  const removed = await interaction.guild.bans.remove(user.id, `${interaction.user.tag}: ${reason ?? 'no reason'}`).then(() => true).catch(() => false);
  if (!removed) return failDeferred(interaction, 'Not banned', `${user} isn't banned.`);
  banCache.delete(interaction.guildId);
  const c = openCase(client, { type: 'Unban', icon: 'unlock', target: user, mod: interaction.user, reason });
  await done(interaction, `Unbanned ${user.username}`, 'unlock', `-# Case #${c.id}`);
  await c.log();
}

function warningsCard(user, note = null) {
  const list = db.warnings[user.id] ?? [];
  const card = new Card(Colors.orchid).title(`Warnings for ${clean(user.username)}`, 'warning', `${list.length} total`);
  if (note) card.text(note);
  if (!list.length) return card.text(`${e('check')} No warnings — squeaky clean.`);
  card.sep().text(list.slice(-20).reverse().map((w, i) =>
    `**#${list.length - i}** ${w.auto ? `${e('bolt')} ` : ''}${trunc(w.reason, 200)}\n-# by <@${w.modId}> • ${ts(w.at)}`).join('\n'));
  return card.buttons(btn(`mod:clearwarns:${user.id}`, `Clear all ${list.length}`, { emoji: 'trash' }));
}

async function purge(interaction, client) {
  const amount = interaction.options.getInteger('amount', true);
  const user = interaction.options.getUser('user');
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const fetched = await interaction.channel.messages.fetch({ limit: 100 });
  const picked = [...fetched.values()]
    .filter((m) => (!user || m.author?.id === user.id) && Date.now() - m.createdTimestamp < 14 * 864e5)
    .slice(0, amount);
  const deleted = await interaction.channel.bulkDelete(picked, true);
  await interaction.editReply(v2(notice('ok', 'Purged', `Deleted **${deleted.size}** message(s).${deleted.size < amount ? '\n-# Messages older than 14 days can\'t be bulk deleted.' : ''}`)));
  await sendLog(client, 'moderation', logCard('moderation', 'Messages Purged', 'trash').text([
    `${e('hash')} **Channel:** ${interaction.channel}`,
    `${e('list')} **Deleted:** ${deleted.size}${user ? ` from ${userLine(user)}` : ''}`,
    `${e('crown')} **Moderator:** ${userLine(interaction.user)}`,
    '-# A full transcript is in the message logs.',
  ]));
}

async function caseLookup(interaction) {
  const n = interaction.options.getInteger('number', true);
  const c = db.cases.find((x) => x.id === n);
  if (!c) return reply(interaction, 'error', 'Not found', `There's no case #${n}.`);
  await interaction.reply(v2(new Card(Colors.magenta).title(`Case #${c.id} • ${c.type}`, 'hammer').text([
    `${e('staff')} **User:** <@${c.targetId}> \`${c.targetTag ?? c.targetId}\``,
    `${e('crown')} **Moderator:** <@${c.modId}> \`${c.modTag ?? c.modId}\``,
    `${e('file')} **Reason:** ${c.reason || '*No reason given*'}`,
    ...(c.extra ?? []),
    `${e('clock')} ${ts(c.at, 'f')} (${ts(c.at)})`,
  ]), { ephemeral: true }));
}

async function lock(interaction, client, locked) {
  const channel = interaction.options.getChannel('channel') ?? interaction.channel;
  const reason = interaction.options.getString('reason') ?? undefined;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const card = new Card(locked ? Colors.magenta : Colors.light)
    .title(locked ? 'Channel Locked' : 'Channel Unlocked', locked ? 'lock' : 'unlock')
    .text(locked ? `Staff have locked this channel for now.${reason ? `\n${e('file')} **Reason:** ${reason}` : ''}` : 'You can chat again — welcome back!');
  const setLock = () => channel.permissionOverwrites.edit(interaction.guild.roles.everyone, {
    SendMessages: locked ? false : null,
    SendMessagesInThreads: locked ? false : null,
    CreatePublicThreads: locked ? false : null,
    AddReactions: locked ? false : null,
  }, { reason: `${interaction.user.tag}: ${reason ?? (locked ? 'lock' : 'unlock')}` });

  if (locked) {
    // post the notice first — once @everyone can't talk, the bot often can't either
    const notice_ = await channel.send(v2(card)).catch(() => null);
    try {
      await setLock();
    } catch (err) {
      await notice_?.delete().catch(() => null);
      throw err;
    }
  } else {
    await setLock();
    await channel.send(v2(card)).catch(() => null);
  }
  await interaction.editReply(v2(notice('ok', locked ? 'Locked' : 'Unlocked', `${channel} is now ${locked ? 'locked' : 'unlocked'}.`)));
  await sendLog(client, 'moderation', logCard('moderation', locked ? 'Channel Locked' : 'Channel Unlocked', locked ? 'lock' : 'unlock')
    .text([`${e('hash')} **Channel:** ${channel}`, `${e('crown')} **Moderator:** ${userLine(interaction.user)}`, reason ? `${e('file')} **Reason:** ${reason}` : null]));
}

async function slowmode(interaction) {
  const channel = interaction.options.getChannel('channel') ?? interaction.channel;
  const seconds = interaction.options.getInteger('delay', true);
  await channel.setRateLimitPerUser(seconds, `${interaction.user.tag}`);
  await reply(interaction, 'ok', 'Slowmode updated', `${channel}: ${seconds ? `one message every **${dur(seconds * 1000)}**` : 'slowmode **off**'}.`);
}

// ── Right-click a member → Apps → Moderate ──
const NEEDS = { warn: P.ModerateMembers, timeout: P.ModerateMembers, untimeout: P.ModerateMembers, kick: P.KickMembers, ban: P.BanMembers, warnings: P.ModerateMembers, clearwarns: P.ModerateMembers };
const VERBS = { warn: 'Warn', timeout: 'Time out', kick: 'Kick', ban: 'Ban' };

function moderateCard(interaction, user, member) {
  const warns = db.warnings[user.id] ?? [];
  const cases = db.cases.filter((c) => c.targetId === user.id).slice(-3).reverse();
  const until = member?.isCommunicationDisabled?.() ? member.communicationDisabledUntilTimestamp : null;
  const perms = interaction.memberPermissions;
  const card = new Card(Colors.primary).section([
    `## ${e('hammer')} ${clean(member?.displayName ?? user.globalName ?? user.username)}`,
    `${e('staff')} ${user} \`${user.username}\``,
    `${e('calendar')} Account made ${ts(user.createdTimestamp)}${member?.joinedTimestamp ? ` • joined ${ts(member.joinedTimestamp)}` : ' • **not in the server**'}`,
    `${e('warning')} **${warns.length}** warning(s)${until ? ` • ${e('timeout')} timed out until ${ts(until, 'f')}` : ''}`,
  ], { thumbnail: avatar(user) });
  if (cases.length) card.text(['**Last cases**', ...cases.map((c) => `-# #${c.id} **${c.type}** ${ts(c.at)} — ${clean(trunc(c.reason ?? 'no reason', 60))}`)]);
  const id = user.id;
  card.buttons(
    btn(`mod:ask:warn:${id}`, 'Warn', { emoji: 'warning' }),
    until
      ? btn(`mod:untimeout:${id}`, 'Remove timeout', { emoji: 'unlock' })
      : btn(`mod:ask:timeout:${id}`, 'Timeout', { emoji: 'timeout', disabled: !member }),
    btn(`mod:ask:kick:${id}`, 'Kick', { emoji: 'kick', disabled: !member || !perms?.has(P.KickMembers) }),
    btn(`mod:ask:ban:${id}`, 'Ban', { emoji: 'hammer', style: ButtonStyle.Danger, disabled: !perms?.has(P.BanMembers) }),
    btn(`mod:warnings:${id}`, 'Warnings', { emoji: 'list', disabled: !warns.length }),
  );
  return card.text('-# Every action gets a case number, a DM to them and a log.');
}

function actionForm(action, user) {
  const labels = [];
  if (action === 'timeout') {
    labels.push(new LabelBuilder().setLabel('How long').setDescription('e.g. 10m, 1h, 1d (28 days at most)')
      .setTextInputComponent(new TextInputBuilder().setCustomId('duration').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(20).setValue('10m')));
  }
  labels.push(new LabelBuilder().setLabel(action === 'warn' ? 'Reason' : 'Reason (optional)').setDescription('They see this in their DM')
    .setTextInputComponent(new TextInputBuilder().setCustomId('reason').setStyle(TextInputStyle.Paragraph).setRequired(action === 'warn').setMaxLength(400)));
  return new ModalBuilder().setCustomId(`mod:do:${action}:${user.id}`).setTitle(trunc(`${VERBS[action]} ${user.username}`, 45)).addLabelComponents(...labels);
}

async function onModComponent(interaction, client, [what, ...args]) {
  const action = what === 'ask' || what === 'do' ? args[0] : what;
  const id = what === 'ask' || what === 'do' ? args[1] : args[0];
  if (!NEEDS[action] || !interaction.memberPermissions?.has(NEEDS[action])) {
    return reply(interaction, 'error', 'No permission', 'You don\'t have the permission for that.');
  }
  const user = await client.users.fetch(id).catch(() => null);
  if (!user) return reply(interaction, 'error', 'Unknown user', 'I can\'t find that user any more.');
  const member = await interaction.guild.members.fetch(id).catch(() => null);
  if (what === 'ask') return interaction.showModal(actionForm(action, user));
  if (what === 'warnings') return interaction.reply(v2(warningsCard(user), { ephemeral: true }));
  if (what === 'untimeout') {
    if (!member) return reply(interaction, 'error', 'Not here', 'They\'re not in the server any more.');
    return doUntimeout(interaction, client, { member, reason: 'Removed from the Moderate menu', ephemeral: true });
  }
  if (what === 'clearwarns') {
    const count = db.warnings[id]?.length ?? 0;
    delete db.warnings[id];
    save();
    const c = openCase(client, { type: 'Warnings Cleared', icon: 'check', target: user, mod: interaction.user, reason: `Cleared ${count} warning(s)` });
    await interaction.update(v2(warningsCard(user, `${e('check')} Cleared **${count}** warning(s) • case #${c.id}`)));
    return c.log();
  }
  // what === 'do': the form was sent
  const reason = interaction.fields.getTextInputValue('reason')?.trim() || undefined;
  if (action === 'warn') return doWarn(interaction, client, { user, member, reason, ephemeral: true });
  if (action === 'ban') return doBan(interaction, client, { user, member, reason, ephemeral: true });
  if (!member) return reply(interaction, 'error', 'Not here', 'They\'re not in the server any more.');
  if (action === 'kick') return doKick(interaction, client, { member, reason, ephemeral: true });
  const text = interaction.fields.getTextInputValue('duration')?.trim() ?? '';
  if (OFF.test(text)) return doUntimeout(interaction, client, { member, reason, ephemeral: true });
  return doTimeout(interaction, client, { member, ms: parseDuration(text), reason, ephemeral: true });
}

// ── Slash commands ──
const target = (i) => ({ user: i.options.getUser('user', true), member: i.options.getMember('user'), reason: i.options.getString('reason') ?? undefined });

export const onCommand = {
  Moderate: async (interaction) => {
    const user = interaction.targetUser;
    const member = await interaction.guild.members.fetch(user.id).catch(() => null);
    return interaction.reply(v2(moderateCard(interaction, user, member), { ephemeral: true }));
  },
  warn: (i, c) => doWarn(i, c, target(i)),
  warnings: (i) => i.reply(v2(warningsCard(i.options.getUser('user', true)), { ephemeral: true })),
  timeout: (i, c) => {
    const { member, reason } = target(i);
    const text = i.options.getString('duration', true).trim();
    if (OFF.test(text)) return doUntimeout(i, c, { member, reason });
    return doTimeout(i, c, { member, ms: parseDuration(text), reason });
  },
  kick: (i, c) => doKick(i, c, target(i)),
  ban: (i, c) => doBan(i, c, { ...target(i), deleteSeconds: i.options.getInteger('delete_messages') ?? 0 }),
  unban,
  purge,
  case: caseLookup,
  'channel.lock': (i, c) => lock(i, c, true),
  'channel.unlock': (i, c) => lock(i, c, false),
  'channel.slowmode': slowmode,
};

export const onAutocomplete = {
  timeout: (i) => {
    const q = String(i.options.getFocused() ?? '').trim();
    const ms = q && !OFF.test(q) ? parseDuration(q) : 0;
    const typed = ms && ms <= MAX_TIMEOUT && !TIMEOUTS.some(([, v]) => v === q) ? [{ name: `${dur(ms)} (${q})`, value: q }] : [];
    const list = TIMEOUTS.filter(([name, v]) => !q || ms || name.toLowerCase().includes(q.toLowerCase()) || v.startsWith(q.toLowerCase()));
    return i.respond([...typed, ...list.map(([name, value]) => ({ name, value }))].slice(0, 25));
  },
  unban: async (i) => {
    const q = String(i.options.getFocused() ?? '').replace(/^@/, '').toLowerCase().trim();
    const list = (await bansOf(i.guild))
      .filter((b) => !q || b.name.toLowerCase().includes(q) || b.display?.toLowerCase().includes(q) || b.id.startsWith(q))
      .slice(0, 25);
    return i.respond(list.map((b) => ({ name: trunc(`${b.display ?? b.name} (@${b.name})${b.reason ? ` — ${b.reason}` : ''}`, 100), value: b.id })));
  },
  case: (i) => {
    const q = String(i.options.getFocused() ?? '').toLowerCase().trim();
    const list = db.cases.slice(-300).reverse()
      .filter((c) => !q || String(c.id).startsWith(q) || (c.targetTag ?? '').toLowerCase().includes(q) || c.type.toLowerCase().includes(q))
      .slice(0, 25);
    return i.respond(list.map((c) => ({ name: trunc(`#${c.id} ${c.type} — ${c.targetTag ?? c.targetId}${c.reason ? `: ${c.reason}` : ''}`, 100), value: c.id })));
  },
};

export const onComponent = { mod: onModComponent };
