// Very detailed Discord server logs: messages, members, moderation, voice, channels, roles,
// permission overwrites, invites (with invite tracking), emojis, threads, webhooks, server settings.
import {
  AuditLogEvent, ChannelType, Events, OverwriteType, PermissionsBitField,
} from 'discord.js';
import { config } from './config.js';
import { db, save } from './store.js';
import { e } from './emojis.js';
import { inviteLine, joinInfo } from './invites.js';
import {
  isLogChannel, logCard, logsBotUserId, sendLog, userButtons,
} from './logs.js';
import { recordsForDiscord } from './staff.js';
import { linkBtn } from './ui.js';
import {
  avatar, byLine, clean, dur, findAudit, prettyPerm, quote, size, trunc, ts, userLine,
} from './util.js';

// Messages our own AutoMod / honeypot removed, so the delete log can say so
const botDeleted = new Map();
export function markBotDeleted(id, reason) {
  botDeleted.set(id, reason);
  setTimeout(() => botDeleted.delete(id), 120_000);
}

const voiceJoins = new Map(); // guildId:userId -> timestamp

const DANGEROUS = ['Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'ManageWebhooks', 'BanMembers', 'KickMembers', 'MentionEveryone', 'ModerateMembers'];
const CHANNEL_TYPES = {
  [ChannelType.GuildText]: 'Text', [ChannelType.GuildVoice]: 'Voice', [ChannelType.GuildCategory]: 'Category',
  [ChannelType.GuildAnnouncement]: 'Announcement', [ChannelType.GuildStageVoice]: 'Stage', [ChannelType.GuildForum]: 'Forum',
  [ChannelType.GuildMedia]: 'Media',
};

// Changes made by either of our own bots (e.g. the staff bot creating its log channels) aren't logged as server changes
const isSelf = (entry, client) => !!entry?.executorId && (entry.executorId === client.user.id || entry.executorId === logsBotUserId());
const fail = (name) => (err) => console.warn(`[logs:${name}] ${err?.message ?? err}`);
const inMainGuild = (guild) => !config.guildId || guild?.id === config.guildId;
const plural = (n, word) => `${n} ${word}${Number(n) === 1 ? '' : 's'}`;
const ordinal = (n) => {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`;
};

/** "account 3y old • in the server 2mo • 2 warnings" about someone who posted or left */
function aboutMember(user, member) {
  const age = Date.now() - user.createdTimestamp;
  const warns = db.warnings?.[user.id]?.length ?? 0;
  const cases = (db.cases ?? []).filter((c) => c.targetId === user.id).length;
  return [
    `account ${dur(age, 1)} old${age < 7 * 864e5 ? ` ${e('warning')} **new**` : ''}`,
    member?.joinedTimestamp ? `in the server ${dur(Date.now() - member.joinedTimestamp, 1)}` : null,
    warns ? `${e('warning')} ${plural(warns, 'warning')}` : null,
    cases ? `${plural(cases, 'case')}` : null,
  ].filter(Boolean).join(' • ');
}

/** The FiveM accounts that joined with this Discord linked (one line, or null) */
function fivemLine(userId) {
  const list = recordsForDiscord(userId);
  if (!list.length) return null;
  const r = list[0];
  const banned = list.some((x) => (x.actions ?? []).some((a) => a.type === 'ban' && !a.revoked));
  return `${e('gamepad')} **FiveM:** \`${clean(trunc(r.names?.[0] ?? '?', 28))}\` • ${dur(r.playtimeMs ?? 0)} played • ${r.online ? 'in-game now' : `seen ${ts(r.lastSeen ?? r.firstSeen)}`}${list.length > 1 ? ` • ${list.length} accounts` : ''}${banned ? ` • ${e('hammer')} **banned in-game**` : ''}`;
}

/** Joins and leaves of the community server (db.members), so a rejoin shows how often and when they left */
function memberSeen(userId, what) {
  const all = (db.members ??= {});
  const now = Date.now();
  const before = all[userId] ? { ...all[userId] } : null;
  const m = (all[userId] ??= { joins: 0, leaves: 0, firstJoin: now });
  if (what === 'join') {
    m.joins += 1;
    m.lastJoin = now;
  } else {
    m.leaves += 1;
    m.lastLeave = now;
  }
  const ids = Object.keys(all);
  if (ids.length > 50_000) {
    ids.sort((a, b) => (all[a].lastJoin ?? all[a].lastLeave ?? 0) - (all[b].lastJoin ?? all[b].lastLeave ?? 0))
      .slice(0, ids.length - 50_000).forEach((id) => delete all[id]);
  }
  save();
  return { before, now: m };
}

/** " • with @a, @b +3 more" — who else is in a voice channel (leaving: who is still there) */
function voiceCompany(channel, memberId, { leaving = false } = {}) {
  const others = [...(channel?.members?.values?.() ?? [])].filter((m) => m.id !== memberId && !m.user?.bot);
  if (!others.length) return leaving ? ' • nobody is left in it' : ' • alone';
  const shown = others.slice(0, 6).map((m) => `<@${m.id}>`);
  return ` • ${leaving ? 'still there:' : 'with'} ${shown.join(', ')}${others.length > 6 ? ` +${others.length - 6} more` : ''}`;
}

export function register(client) {
  const on = (event, name, fn) => client.on(event, (...args) => fn(client, ...args).catch(fail(name)));
  on(Events.MessageDelete, 'messageDelete', onMessageDelete);
  on(Events.MessageBulkDelete, 'bulkDelete', onBulkDelete);
  on(Events.MessageUpdate, 'messageUpdate', onMessageUpdate);
  on(Events.GuildMemberAdd, 'memberAdd', onMemberAdd);
  on(Events.GuildMemberRemove, 'memberRemove', onMemberRemove);
  on(Events.GuildMemberUpdate, 'memberUpdate', onMemberUpdate);
  on(Events.UserUpdate, 'userUpdate', onUserUpdate);
  on(Events.GuildBanAdd, 'banAdd', onBanAdd);
  on(Events.GuildBanRemove, 'banRemove', onBanRemove);
  on(Events.VoiceStateUpdate, 'voice', onVoice);
  on(Events.ChannelCreate, 'channelCreate', (c, ch) => onChannelCreateDelete(c, ch, true));
  on(Events.ChannelDelete, 'channelDelete', (c, ch) => onChannelCreateDelete(c, ch, false));
  on(Events.ChannelUpdate, 'channelUpdate', onChannelUpdate);
  on(Events.GuildRoleCreate, 'roleCreate', (c, r) => onRoleCreateDelete(c, r, true));
  on(Events.GuildRoleDelete, 'roleDelete', (c, r) => onRoleCreateDelete(c, r, false));
  on(Events.GuildRoleUpdate, 'roleUpdate', onRoleUpdate);
  on(Events.GuildUpdate, 'guildUpdate', onGuildUpdate);
  on(Events.GuildEmojiCreate, 'emojiCreate', (c, em) => onEmoji(c, em, true));
  on(Events.GuildEmojiDelete, 'emojiDelete', (c, em) => onEmoji(c, em, false));
  on(Events.InviteCreate, 'inviteCreate', onInviteCreate);
  on(Events.InviteDelete, 'inviteDelete', onInviteDelete);
  on(Events.ThreadCreate, 'threadCreate', (c, th, isNew) => (isNew ? onThread(c, th, true) : Promise.resolve()));
  on(Events.ThreadDelete, 'threadDelete', (c, th) => onThread(c, th, false));
  on(Events.WebhooksUpdate ?? 'webhooksUpdate', 'webhooks', onWebhooks);
}

async function prepareGuild(guild) {
  if (!inMainGuild(guild)) return;
  // Load every member so nickname/role/timeout changes can be compared for everyone, not just
  // people the bot happened to see recently.
  await guild.members.fetch().catch((err) => console.warn(`[logs] Could not load members of ${guild.name}: ${err.message}`));
  // (invites are loaded by invites.js)
}

export async function ready(client) {
  for (const guild of client.guilds.cache.values()) await prepareGuild(guild);
  // servers the bot is invited to later get the same treatment straight away
  client.on(Events.GuildCreate, (guild) => prepareGuild(guild).catch(fail('guildCreate')));
}

// ── Messages ──────────────────────────────────────────────────
async function onMessageDelete(client, msg) {
  if (!msg.guild || !inMainGuild(msg.guild) || isLogChannel(msg.channelId)) return;
  if (msg.author?.id === client.user.id) return;
  if (msg.partial || !msg.author) {
    const card = logCard('messages', 'Message Deleted', 'trash');
    card.text([
      `${e('hash')} **Channel:** <#${msg.channelId}>`,
      `${e('info')} This message was sent before the bot started, so its content wasn't cached.`,
      `-# Message ID ${msg.id}`,
    ]);
    return sendLog(client, 'messages', card);
  }
  let by = botDeleted.has(msg.id) ? `${e('bolt')} ${botDeleted.get(msg.id)}` : null;
  let entry = null;
  if (!by) {
    entry = await findAudit(msg.guild, AuditLogEvent.MessageDelete, {
      target: msg.author.id,
      match: (en) => en.extra?.channel?.id === msg.channelId,
    });
    by = entry ? byLine(entry) : 'The author themselves (or a bot)';
  }
  // a ping deleted soon after by the person who sent it: the pinged people got a notification with no message (ghost ping)
  const member = msg.member ?? msg.guild.members?.cache?.get(msg.author.id) ?? null;
  const pinged = [
    ...[...(msg.mentions?.users?.values() ?? [])].filter((u) => !u.bot && u.id !== msg.author.id).map(String),
    ...[...(msg.mentions?.roles?.values() ?? [])].map(String),
    msg.mentions?.everyone ? '@everyone' : null,
  ].filter(Boolean);
  const lifetime = Date.now() - msg.createdTimestamp;
  const ghost = !!pinged.length && !botDeleted.has(msg.id) && !entry && !msg.author.bot && lifetime < 120_000;
  const type = ghost ? 'ghost_pings' : 'messages';
  const card = logCard(type, ghost ? 'Ghost Ping' : 'Message Deleted', ghost ? 'ping' : 'trash');
  card.section([
    `${e('staff')} **Author:** ${userLine(msg.author)}${msg.author.bot ? ' `BOT`' : ''}`,
    `${e('hash')} **Channel:** ${msg.channel} \`#${msg.channel?.name}\``,
    `${e('trash')} **Deleted by:** ${by}`,
    `-# ${aboutMember(msg.author, member)}`,
  ], { thumbnail: avatar(msg.author) });
  if (ghost) {
    card.text(`${e('warning')} **Ghost ping:** they pinged ${trunc(pinged.join(' '), 400)} and deleted it **${dur(lifetime)}** later, so the ping arrived with no message.`);
  }
  card.sep().text(`**Content**\n${quote(msg.content || '(no text)', 1500)}`);
  const extra = [];
  if (msg.attachments.size) {
    extra.push(`${e('file')} **Attachments (${msg.attachments.size})**\n${msg.attachments.map((a) => `> [${trunc(a.name, 60)}](${a.proxyURL}) • ${size(a.size)}`).join('\n')}`);
  }
  if (msg.stickers.size) extra.push(`${e('sparkle')} **Stickers:** ${msg.stickers.map((s) => s.name).join(', ')}`);
  if (msg.reference?.messageId) extra.push(`${e('link')} **Was replying to:** https://discord.com/channels/${msg.guildId}/${msg.reference.channelId}/${msg.reference.messageId}`);
  if (msg.embeds.length) extra.push(`${e('file')} **Embeds:** ${msg.embeds.length}`);
  if (msg.mentions.users.size || msg.mentions.roles.size || msg.mentions.everyone) {
    extra.push(`${e('users')} **Mentioned:** ${[...msg.mentions.users.values(), ...msg.mentions.roles.values()].join(' ') || ''}${msg.mentions.everyone ? ' @everyone' : ''}`);
  }
  if (extra.length) card.sep().text(extra.join('\n'));
  card.sep().text(`-# ${e('clock')} Sent ${ts(msg.createdAt, 'f')} • existed for ${dur(Date.now() - msg.createdTimestamp)}\n-# User ID ${msg.author.id} • Message ID ${msg.id}`);
  card.buttons(...userButtons(msg.author.id));
  await sendLog(client, type, card);
}

async function onBulkDelete(client, messages, channel) {
  if (!channel.guild || !inMainGuild(channel.guild) || isLogChannel(channel.id)) return;
  const sorted = [...messages.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const transcript = [
    `Bulk delete in #${channel.name} (${channel.id}) — ${channel.guild.name}`,
    `Logged ${new Date().toISOString()} • ${messages.size} messages`,
    '-'.repeat(72),
    ...sorted.map((m) => (m.partial || !m.author
      ? `[uncached] message ${m.id}`
      : `[${new Date(m.createdTimestamp).toISOString().replace('T', ' ').slice(0, 19)}] ${m.author.tag} (${m.author.id}): ${m.content ?? ''}${m.attachments.size ? ` [files: ${m.attachments.map((a) => a.url).join(' ')}]` : ''}`)),
  ].join('\n');

  const auto = sorted.map((m) => botDeleted.get(m.id)).find(Boolean);
  const entry = auto ? null : await findAudit(channel.guild, AuditLogEvent.MessageBulkDelete, { target: channel.id });
  const authors = new Map();
  for (const m of sorted) if (m.author) authors.set(m.author.id, (authors.get(m.author.id) ?? 0) + 1);
  const top = [...authors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([id, n]) => `> <@${id}> — ${n} message${n === 1 ? '' : 's'}`);

  const card = logCard('message_bulk', 'Bulk Delete', 'trash')
    .text([
      `${e('hash')} **Channel:** ${channel} \`#${channel.name}\``,
      `${e('list')} **Messages removed:** ${messages.size}`,
      `${e('staff')} **By:** ${auto ? `${e('bolt')} ${auto}` : entry ? byLine(entry) : '*Unknown*'}`,
    ])
    .sep()
    .text(`**Authors**\n${top.join('\n') || '*unknown (messages were not cached)*'}`)
    .sep()
    .text(`${e('file')} Full transcript:`)
    .file('transcript.txt');
  await sendLog(client, 'message_bulk', card, { files: [{ name: 'transcript.txt', data: Buffer.from(transcript, 'utf8') }] });
}

async function onMessageUpdate(client, oldMsg, newMsg) {
  if (!newMsg.guild || !inMainGuild(newMsg.guild) || newMsg.webhookId || isLogChannel(newMsg.channelId)) return;
  if (newMsg.partial) newMsg = await newMsg.fetch().catch(() => null);
  if (!newMsg || newMsg.author?.bot) return;
  if (oldMsg.partial) {
    // We don't know the old text; only log if this was a real recent edit (not a pin/embed update)
    if (!newMsg.editedTimestamp || Date.now() - newMsg.editedTimestamp > 10_000) return;
  } else if (oldMsg.content === newMsg.content) {
    return;
  }
  // pings the edit took out: those people got a notification for text that's gone now (a ghost ping by editing)
  const pingsIn = (m) => new Set([...(m.mentions?.users?.keys() ?? []), ...[...(m.mentions?.roles?.keys() ?? [])].map((id) => `&${id}`)]);
  const removed = oldMsg.partial ? [] : [...pingsIn(oldMsg)].filter((id) => !pingsIn(newMsg).has(id) && id !== newMsg.author.id);
  const member = newMsg.member ?? newMsg.guild.members?.cache?.get(newMsg.author.id) ?? null;
  const type = removed.length ? 'ghost_pings' : 'message_edits'; // an edit that took a ping out is a ghost ping
  const card = logCard(type, removed.length ? 'Ghost Ping (edited out)' : 'Message Edited', removed.length ? 'ping' : 'pencil')
    .section([
      `${e('staff')} **Author:** ${userLine(newMsg.author)}`,
      `${e('hash')} **Channel:** ${newMsg.channel} \`#${newMsg.channel.name}\``,
      `${e('clock')} **Edited** ${ts(newMsg.editedAt ?? Date.now())} • sent ${ts(newMsg.createdAt)}`,
      `-# ${aboutMember(newMsg.author, member)}`,
    ], { thumbnail: avatar(newMsg.author) })
    .sep()
    .text(`**Before**\n${oldMsg.partial ? '*Not cached — unknown*' : quote(oldMsg.content || '(no text)', 900)}`)
    .text(`**After**\n${quote(newMsg.content || '(no text)', 900)}`);
  if (removed.length) card.text(`${e('warning')} **Ghost ping:** the edit took out a ping to ${removed.slice(0, 10).map((id) => `<@${id}>`).join(' ')}`);
  // no custom emoji on the link button: webhooks the bot didn't create may not be allowed to use it
  card.buttons(linkBtn(newMsg.url, 'Jump to message'), ...userButtons(newMsg.author.id))
    .text(`-# User ID ${newMsg.author.id} • Message ID ${newMsg.id}`);
  await sendLog(client, type, card);
}

// ── Members ───────────────────────────────────────────────────
async function onMemberAdd(client, member) {
  if (!inMainGuild(member.guild)) return;
  const invite = inviteLine(await joinInfo(member));
  const age = Date.now() - member.user.createdTimestamp;
  const { before: seen, now: counts } = memberSeen(member.id, 'join');
  const flags = [];
  if (age < 7 * 864e5) flags.push(`${e('warning')} **New account** — created only ${dur(age)} ago`);
  if (!member.user.avatar) flags.push(`${e('info')} No profile picture`);
  if (seen?.joins) {
    flags.push(`${e('restart')} **Rejoined** — their ${ordinal(counts.joins)} time joining${seen.lastLeave ? ` • left ${ts(seen.lastLeave)} (gone ${dur(Date.now() - seen.lastLeave, 1)})` : ''}`);
  }
  const warns = db.warnings?.[member.id]?.length ?? 0;
  const cases = (db.cases ?? []).filter((c) => c.targetId === member.id);
  if (warns || cases.length) {
    flags.push(`${e('hammer')} **History here:** ${plural(warns, 'warning')}${cases.length ? ` • ${plural(cases.length, 'case')}, last: **${clean(cases.at(-1).type)}** ${ts(cases.at(-1).at)}` : ''}`);
  }
  if (member.user.bot) {
    const entry = await findAudit(member.guild, AuditLogEvent.BotAdd, { target: member.id });
    flags.push(`${e('bolt')} **A bot was added** by ${byLine(entry)}`);
  }
  const type = member.user.bot ? 'server_webhooks' : 'members'; // a bot joining is a change to the server
  const card = logCard(type, member.user.bot ? 'Bot Added' : seen?.joins ? 'Member Rejoined' : 'Member Joined', member.user.bot ? 'robot' : 'join')
    .section([
      `${e('staff')} ${userLine(member.user)}`,
      `${e('calendar')} **Account created:** ${ts(member.user.createdAt, 'D')} (${ts(member.user.createdAt)})`,
      `${e('users')} **Member #${member.guild.memberCount}**`,
    ], { thumbnail: avatar(member.user) })
    .sep()
    .text([`${e('link')} **Invite used:** ${invite}`, fivemLine(member.id)]);
  if (flags.length) card.sep().text(flags.join('\n'));
  card.buttons(...userButtons(member.id));
  card.text(`-# User ID ${member.id}`);
  await sendLog(client, type, card);
}

async function onMemberRemove(client, member) {
  if (member.id === client.user.id || !inMainGuild(member.guild)) return;
  const kick = await findAudit(member.guild, AuditLogEvent.MemberKick, { target: member.id });
  const roles = member.roles?.cache
    ?.filter((r) => r.id !== member.guild.id)
    .sort((a, b) => b.position - a.position)
    .map((r) => `${r}`) ?? [];
  const { now: counts } = memberSeen(member.id, 'leave');
  const stayed = member.joinedTimestamp ? Date.now() - member.joinedTimestamp : null;
  const card = logCard('member_leaves', kick ? 'Member Kicked' : 'Member Left', 'leave')
    .section([
      `${e('staff')} ${userLine(member.user)}`,
      `${e('clock')} **Joined:** ${member.joinedAt ? `${ts(member.joinedAt, 'D')} — stayed ${dur(stayed)}` : '*unknown*'}`,
      `${e('users')} **Members now:** ${member.guild.memberCount}`,
    ], { thumbnail: avatar(member.user) })
    .sep()
    .text(`${e('tag')} **Roles (${roles.length}):** ${roles.length ? trunc(roles.join(' '), 1200) : '*none*'}`);
  const invitedBy = db.invites?.joins?.[member.id]?.inviterId;
  const warns = db.warnings?.[member.id]?.length ?? 0;
  card.text([
    invitedBy ? `${e('invite')} **Invited by:** <@${invitedBy}>` : null,
    stayed != null && stayed < 10 * 60_000 && !member.user.bot ? `${e('warning')} **Left within ${dur(stayed)}** of joining` : null,
    counts.leaves > 1 ? `${e('restart')} **Left ${counts.leaves} times** since the logs started (joined ${counts.joins})` : null,
    warns ? `${e('hammer')} Had **${plural(warns, 'warning')}** here` : null,
    fivemLine(member.id),
  ]);
  if (kick) card.sep().text(`${e('kick')} **Kicked by:** ${byLine(kick)}\n${e('file')} **Reason:** ${kick.reason ?? '*none given*'}`);
  card.buttons(...userButtons(member.id));
  card.text(`-# User ID ${member.id}`);
  await sendLog(client, 'member_leaves', card);

  if (kick && !isSelf(kick, client)) {
    await sendLog(client, 'mod_kicks', logCard('mod_kicks', 'Member Kicked', 'kick')
      .section([
        `${e('staff')} **User:** ${userLine(member.user)}`,
        `${e('crown')} **By:** ${byLine(kick)}`,
        `${e('file')} **Reason:** ${kick.reason ?? '*none given*'}`,
      ], { thumbnail: avatar(member.user) })
      .buttons(...userButtons(member.id))
      .text(`-# Done outside the bot • User ID ${member.id}`));
  }
}

async function onMemberUpdate(client, oldM, newM) {
  if (oldM.partial || !inMainGuild(newM.guild)) return;
  const guild = newM.guild;

  if (oldM.nickname !== newM.nickname) {
    const entry = await findAudit(guild, AuditLogEvent.MemberUpdate, { target: newM.id });
    await sendLog(client, 'member_names', logCard('member_names', 'Nickname Changed', 'pencil')
      .section([
        `${e('staff')} ${userLine(newM.user)}`,
        `**Before:** ${oldM.nickname ? `\`${oldM.nickname}\`` : '*none*'}`,
        `**After:** ${newM.nickname ? `\`${newM.nickname}\`` : '*none*'}`,
      ], { thumbnail: avatar(newM) })
      .text(`${e('crown')} **Changed by:** ${entry ? byLine(entry) : 'themselves'}\n-# User ID ${newM.id}`));
  }

  const added = newM.roles.cache.filter((r) => !oldM.roles.cache.has(r.id));
  const removed = oldM.roles.cache.filter((r) => !newM.roles.cache.has(r.id));
  if (added.size || removed.size) {
    const entry = await findAudit(guild, AuditLogEvent.MemberRoleUpdate, { target: newM.id });
    const dangerous = added.filter((r) => DANGEROUS.some((p) => r.permissions.has(p)));
    const card = logCard('member_roles', 'Roles Updated', 'tag')
      .section([
        `${e('staff')} ${userLine(newM.user)}`,
        added.size ? `${e('plus')} **Added:** ${added.map(String).join(' ')}` : null,
        removed.size ? `${e('minus')} **Removed:** ${removed.map(String).join(' ')}` : null,
      ], { thumbnail: avatar(newM) })
      .text(`${e('crown')} **By:** ${byLine(entry)}`);
    if (dangerous.size) card.sep().text(`${e('warning')} **Heads up:** ${dangerous.map(String).join(' ')} ${dangerous.size === 1 ? 'has' : 'have'} staff-level permissions.`);
    if (dangerous.size) card.buttons(...userButtons(newM.id));
    card.text(`-# User ID ${newM.id}`);
    await sendLog(client, 'member_roles', card);
  }

  const oldT = oldM.communicationDisabledUntilTimestamp ?? 0;
  const newT = newM.communicationDisabledUntilTimestamp ?? 0;
  if (oldT !== newT && (newT > Date.now() || oldT > Date.now())) {
    const entry = await findAudit(guild, AuditLogEvent.MemberUpdate, { target: newM.id });
    if (!isSelf(entry, client)) {
      const on = newT > Date.now();
      await sendLog(client, 'mod_timeouts', logCard('mod_timeouts', on ? 'Member Timed Out' : 'Timeout Removed', 'timeout')
        .section([
          `${e('staff')} **User:** ${userLine(newM.user)}`,
          on ? `${e('clock')} **Until:** ${ts(newT, 'f')} (${ts(newT)})` : `${e('unlock')} Can talk again`,
          `${e('crown')} **By:** ${byLine(entry)}`,
        ], { thumbnail: avatar(newM) })
        .text(`${e('file')} **Reason:** ${entry?.reason ?? '*none given*'}`)
        .buttons(...userButtons(newM.id))
        .text(`-# Done outside the bot • User ID ${newM.id}`));
    }
  }

  if (!oldM.premiumSince && newM.premiumSince) {
    await sendLog(client, 'boosts', logCard('boosts', 'Server Boosted!', 'sparkle')
      .section([`${e('staff')} ${userLine(newM.user)}`, `${e('heart')} The server now has **${guild.premiumSubscriptionCount ?? '?'}** boosts`], { thumbnail: avatar(newM) }));
  } else if (oldM.premiumSince && !newM.premiumSince) {
    await sendLog(client, 'boosts', logCard('boosts', 'Boost Ended', 'sparkle')
      .text(`${e('staff')} ${userLine(newM.user)} stopped boosting (boosted since ${ts(oldM.premiumSince, 'D')}).`));
  }

  if (oldM.avatar !== newM.avatar) {
    await sendLog(client, 'member_names', logCard('member_names', 'Server Avatar Changed', 'staff')
      .text(`${e('staff')} ${userLine(newM.user)}\n-# Left: old • Right: new`)
      .gallery([oldM.avatarURL({ extension: 'png', size: 256 }) ?? oldM.user.displayAvatarURL({ extension: 'png' }), avatar(newM)]));
  }
}

async function onUserUpdate(client, oldU, newU) {
  if (oldU.partial || newU.bot) return;
  const guild = client.guilds.cache.find((g) => inMainGuild(g) && g.members.cache.has(newU.id));
  if (!guild) return;
  const changes = [];
  if (oldU.username !== newU.username) changes.push(`**Username:** \`${oldU.username}\` ${e('arrow')} \`${newU.username}\``);
  if (oldU.globalName !== newU.globalName) changes.push(`**Display name:** \`${oldU.globalName ?? 'none'}\` ${e('arrow')} \`${newU.globalName ?? 'none'}\``);
  const avatarChanged = oldU.avatar !== newU.avatar;
  if (!changes.length && !avatarChanged) return;
  const card = logCard('member_names', 'Profile Updated', 'pencil').text([`${e('staff')} ${userLine(newU)}`, ...changes]);
  if (avatarChanged) card.text('-# Avatar changed — left: old • right: new').gallery([oldU.displayAvatarURL({ extension: 'png', size: 256 }), avatar(newU)]);
  card.text(`-# User ID ${newU.id}`);
  await sendLog(client, 'member_names', card);
}

async function onBanAdd(client, ban) {
  if (!inMainGuild(ban.guild)) return;
  const entry = await findAudit(ban.guild, AuditLogEvent.MemberBanAdd, { target: ban.user.id });
  if (isSelf(entry, client)) return; // our own commands / honeypot log these with more detail
  await sendLog(client, 'mod_bans', logCard('mod_bans', 'Member Banned', 'hammer')
    .section([
      `${e('staff')} **User:** ${userLine(ban.user)}`,
      `${e('crown')} **By:** ${byLine(entry)}`,
      `${e('file')} **Reason:** ${entry?.reason ?? ban.reason ?? '*none given*'}`,
    ], { thumbnail: avatar(ban.user) })
    .text(fivemLine(ban.user.id))
    .buttons(...userButtons(ban.user.id))
    .text(`-# Done outside the bot • User ID ${ban.user.id}`));
}

async function onBanRemove(client, ban) {
  if (!inMainGuild(ban.guild)) return;
  const entry = await findAudit(ban.guild, AuditLogEvent.MemberBanRemove, { target: ban.user.id });
  if (isSelf(entry, client)) return;
  await sendLog(client, 'mod_bans', logCard('mod_bans', 'Member Unbanned', 'unlock')
    .section([`${e('staff')} **User:** ${userLine(ban.user)}`, `${e('crown')} **By:** ${byLine(entry)}`, `${e('file')} **Reason:** ${entry?.reason ?? '*none given*'}`], { thumbnail: avatar(ban.user) })
    .text(`-# User ID ${ban.user.id}`));
}

// ── Voice ─────────────────────────────────────────────────────
async function onVoice(client, o, n) {
  const member = n.member ?? o.member;
  if (!member || member.user.bot || !inMainGuild(n.guild)) return;
  const key = `${n.guild.id}:${member.id}`;
  const lines = [];
  let title = 'Voice Update';
  let icon = 'voice';
  // where it goes: joining and leaving → voice, switching → voice_moves, staff muting / moving them → voice_mod,
  // going live or a camera → voice_streams
  let type = 'voice';
  if (!o.channelId && n.channelId) {
    voiceJoins.set(key, Date.now());
    title = 'Joined Voice';
    icon = 'join';
    lines.push(`${e('voice')} ${n.channel} \`${n.channel?.name}\` • ${n.channel?.members?.size ?? '?'} in channel${voiceCompany(n.channel, member.id)}`);
  } else if (o.channelId && !n.channelId) {
    const since = voiceJoins.get(key);
    voiceJoins.delete(key);
    title = 'Left Voice';
    icon = 'leave';
    lines.push(`${e('voice')} ${o.channel} \`${o.channel?.name}\` • was there for **${since ? dur(Date.now() - since) : 'unknown'}**${voiceCompany(o.channel, member.id, { leaving: true })}`);
  } else if (o.channelId !== n.channelId) {
    // moved by someone else (a mod dragging them) shows in the audit log
    const moved = await findAudit(n.guild, AuditLogEvent.MemberMove, { match: (en) => en.extra?.channel?.id === n.channelId });
    const byStaff = moved && moved.executorId !== member.id;
    title = byStaff ? 'Moved to Another Voice Channel' : 'Switched Voice Channel';
    icon = 'arrow';
    type = byStaff ? 'voice_mod' : 'voice_moves';
    lines.push(`${e('voice')} ${o.channel} ${e('arrow')} ${n.channel}${voiceCompany(n.channel, member.id)}`);
    if (byStaff) lines.push(`${e('crown')} **Moved by** ${byLine(moved)}`);
  }
  if (o.channelId && n.channelId) {
    const muted = o.serverMute !== n.serverMute;
    const deafened = o.serverDeaf !== n.serverDeaf;
    if (muted) lines.push(`${e('noentry')} **${n.serverMute ? 'Server muted' : 'Server unmuted'}**`);
    if (deafened) lines.push(`${e('noentry')} **${n.serverDeaf ? 'Server deafened' : 'Server undeafened'}**`);
    if (o.streaming !== n.streaming) lines.push(`${e('sparkle')} ${n.streaming ? 'Started streaming' : 'Stopped streaming'} in ${n.channel}`);
    if (o.selfVideo !== n.selfVideo) lines.push(`${e('sparkle')} Camera ${n.selfVideo ? 'on' : 'off'} in ${n.channel}`);
    if (o.channelId === n.channelId && lines.length) {
      if (muted || deafened) {
        type = 'voice_mod';
        title = muted && deafened ? 'Server Muted / Deafened' : muted ? (n.serverMute ? 'Server Muted' : 'Server Unmuted') : (n.serverDeaf ? 'Server Deafened' : 'Server Undeafened');
        icon = 'noentry';
      } else {
        type = 'voice_streams';
        title = o.streaming !== n.streaming ? (n.streaming ? 'Went Live' : 'Stopped Streaming') : `Camera ${n.selfVideo ? 'On' : 'Off'}`;
        icon = 'camera';
      }
    } else if (muted || deafened) {
      type = 'voice_mod';
    }
    if ((muted || deafened) && type === 'voice_mod') {
      const entry = await findAudit(n.guild, AuditLogEvent.MemberUpdate, { target: member.id });
      if (entry && entry.executorId !== member.id) lines.push(`${e('crown')} **By** ${byLine(entry)}`);
    }
  }
  if (!lines.length) return;
  await sendLog(client, type, logCard(type, title, icon)
    .section([`${e('staff')} ${userLine(member.user)}`, ...lines], { thumbnail: avatar(member) })
    .text(`-# User ID ${member.id}`));
}

// ── Channels / roles / server ─────────────────────────────────
async function onChannelCreateDelete(client, ch, created) {
  if (!ch.guild || !inMainGuild(ch.guild)) return;
  const entry = await findAudit(ch.guild, created ? AuditLogEvent.ChannelCreate : AuditLogEvent.ChannelDelete, { target: ch.id });
  if (isSelf(entry, client)) return;
  await sendLog(client, 'server_channels', logCard('server_channels', created ? 'Channel Created' : 'Channel Deleted', created ? 'plus' : 'trash')
    .text([
      `${e('hash')} **Channel:** ${created ? `${ch} ` : ''}\`${ch.name}\` (${CHANNEL_TYPES[ch.type] ?? 'Other'})`,
      ch.parent ? `${e('list')} **Category:** ${ch.parent.name}` : null,
      `${e('crown')} **By:** ${byLine(entry)}`,
      `-# Channel ID ${ch.id}`,
    ]));
}

function overwriteDiff(o, n) {
  const out = [];
  const before = o.permissionOverwrites?.cache;
  const after = n.permissionOverwrites?.cache;
  if (!before || !after) return out;
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(id);
    const b = after.get(id);
    if (a && b && a.allow.bitfield === b.allow.bitfield && a.deny.bitfield === b.deny.bitfield) continue;
    const who = id === n.guild.id ? '@everyone' : (b ?? a).type === OverwriteType.Role ? `<@&${id}>` : `<@${id}>`;
    if (!b) {
      out.push(`${e('minus')} Removed overrides for ${who}`);
      continue;
    }
    const empty = new PermissionsBitField();
    const allowA = a?.allow ?? empty;
    const denyA = a?.deny ?? empty;
    const allowed = b.allow.toArray(false).filter((p) => !allowA.has(p, false));
    const denied = b.deny.toArray(false).filter((p) => !denyA.has(p, false));
    const reset = [...allowA.toArray(false), ...denyA.toArray(false)].filter((p) => !b.allow.has(p, false) && !b.deny.has(p, false));
    let line = `${a ? e('pencil') : e('plus')} ${who}`;
    if (allowed.length) line += `\n> ${e('check')} ${allowed.map(prettyPerm).join(', ')}`;
    if (denied.length) line += `\n> ${e('cross')} ${denied.map(prettyPerm).join(', ')}`;
    if (reset.length) line += `\n> ${e('minus')} reset: ${reset.map(prettyPerm).join(', ')}`;
    out.push(line);
  }
  return out;
}

async function onChannelUpdate(client, o, n) {
  if (!n.guild || !inMainGuild(n.guild)) return;
  const changes = [];
  const arrow = ` ${e('arrow')} `;
  if (o.name !== n.name) changes.push(`**Name:** \`${o.name}\`${arrow}\`${n.name}\``);
  if ((o.topic ?? '') !== (n.topic ?? '')) changes.push(`**Topic:** ${o.topic ? `\`${trunc(o.topic, 200)}\`` : '*none*'}${arrow}${n.topic ? `\`${trunc(n.topic, 200)}\`` : '*none*'}`);
  if (o.nsfw !== n.nsfw) changes.push(`**Age-restricted:** ${o.nsfw ? 'yes' : 'no'}${arrow}${n.nsfw ? 'yes' : 'no'}`);
  if (o.rateLimitPerUser !== n.rateLimitPerUser) changes.push(`**Slowmode:** ${o.rateLimitPerUser ?? 0}s${arrow}${n.rateLimitPerUser ?? 0}s`);
  if (o.parentId !== n.parentId) changes.push(`**Category:** ${o.parent?.name ?? '*none*'}${arrow}${n.parent?.name ?? '*none*'}`);
  if (o.bitrate !== n.bitrate) changes.push(`**Bitrate:** ${o.bitrate / 1000}kbps${arrow}${n.bitrate / 1000}kbps`);
  if (o.userLimit !== n.userLimit) changes.push(`**User limit:** ${o.userLimit || '∞'}${arrow}${n.userLimit || '∞'}`);
  const perms = overwriteDiff(o, n);
  if (!changes.length && !perms.length) return; // position-only changes are ignored
  const entry = await findAudit(n.guild, [
    AuditLogEvent.ChannelUpdate, AuditLogEvent.ChannelOverwriteCreate, AuditLogEvent.ChannelOverwriteUpdate, AuditLogEvent.ChannelOverwriteDelete,
  ], { target: n.id });
  if (isSelf(entry, client)) return;
  const card = logCard('server_channels', 'Channel Updated', 'pencil').text(`${e('hash')} ${n} \`#${n.name}\`\n${e('crown')} **By:** ${byLine(entry)}`);
  if (changes.length) card.sep().text(changes.join('\n'));
  if (perms.length) card.sep().text(`**Permission overrides**\n${perms.join('\n')}`);
  card.text(`-# Channel ID ${n.id}`);
  await sendLog(client, 'server_channels', card);
}

async function onRoleCreateDelete(client, role, created) {
  if (!inMainGuild(role.guild)) return;
  const entry = await findAudit(role.guild, created ? AuditLogEvent.RoleCreate : AuditLogEvent.RoleDelete, { target: role.id });
  await sendLog(client, 'server_roles', logCard('server_roles', created ? 'Role Created' : 'Role Deleted', created ? 'plus' : 'trash')
    .text([
      `${e('tag')} **Role:** ${created ? `${role} ` : ''}\`${role.name}\` • ${role.hexColor}`,
      `${e('crown')} **By:** ${byLine(entry)}`,
      !created && role.members?.size ? `${e('users')} Had ${role.members.size} member(s)` : null,
      `-# Role ID ${role.id}`,
    ]));
}

async function onRoleUpdate(client, o, n) {
  if (!inMainGuild(n.guild)) return;
  const arrow = ` ${e('arrow')} `;
  const changes = [];
  if (o.name !== n.name) changes.push(`**Name:** \`${o.name}\`${arrow}\`${n.name}\``);
  if (o.hexColor !== n.hexColor) changes.push(`**Colour:** \`${o.hexColor}\`${arrow}\`${n.hexColor}\``);
  if (o.hoist !== n.hoist) changes.push(`**Shown separately:** ${o.hoist ? 'yes' : 'no'}${arrow}${n.hoist ? 'yes' : 'no'}`);
  if (o.mentionable !== n.mentionable) changes.push(`**Mentionable:** ${o.mentionable ? 'yes' : 'no'}${arrow}${n.mentionable ? 'yes' : 'no'}`);
  if (o.icon !== n.icon || o.unicodeEmoji !== n.unicodeEmoji) changes.push('**Role icon changed**');
  const granted = n.permissions.toArray(false).filter((p) => !o.permissions.has(p, false));
  const revoked = o.permissions.toArray(false).filter((p) => !n.permissions.has(p, false));
  if (!changes.length && !granted.length && !revoked.length) return; // position shuffles
  const entry = await findAudit(n.guild, AuditLogEvent.RoleUpdate, { target: n.id });
  const card = logCard('server_roles', 'Role Updated', 'tag').text(`${e('tag')} ${n} \`${n.name}\`\n${e('crown')} **By:** ${byLine(entry)}`);
  if (changes.length) card.sep().text(changes.join('\n'));
  if (granted.length || revoked.length) {
    card.sep().text([
      '**Permissions**',
      granted.length ? `${e('check')} ${granted.map(prettyPerm).join(', ')}` : null,
      revoked.length ? `${e('cross')} ${revoked.map(prettyPerm).join(', ')}` : null,
    ]);
  }
  const risky = granted.filter((p) => DANGEROUS.includes(p));
  if (risky.length) card.sep().text(`${e('warning')} **Dangerous permission${risky.length > 1 ? 's' : ''} granted:** ${risky.map(prettyPerm).join(', ')} — ${n.members.size} member(s) have this role.`);
  card.text(`-# Role ID ${n.id}`);
  await sendLog(client, 'server_roles', card);
}

async function onGuildUpdate(client, o, n) {
  if (!inMainGuild(n)) return;
  const arrow = ` ${e('arrow')} `;
  const changes = [];
  if (o.name !== n.name) changes.push(`**Name:** \`${o.name}\`${arrow}\`${n.name}\``);
  if (o.icon !== n.icon) changes.push('**Server icon changed**');
  if (o.banner !== n.banner) changes.push('**Server banner changed**');
  if (o.vanityURLCode !== n.vanityURLCode) changes.push(`**Vanity URL:** \`${o.vanityURLCode ?? 'none'}\`${arrow}\`${n.vanityURLCode ?? 'none'}\``);
  if (o.verificationLevel !== n.verificationLevel) changes.push(`**Verification level:** ${o.verificationLevel}${arrow}${n.verificationLevel}`);
  if (o.explicitContentFilter !== n.explicitContentFilter) changes.push(`**Explicit media filter:** ${o.explicitContentFilter}${arrow}${n.explicitContentFilter}`);
  if (o.ownerId !== n.ownerId) changes.push(`${e('crown')} **Ownership transferred:** <@${o.ownerId}>${arrow}<@${n.ownerId}>`);
  if (!changes.length) return;
  const entry = await findAudit(n, AuditLogEvent.GuildUpdate);
  const card = logCard('server', 'Server Settings Changed', 'sliders').text([...changes, `${e('crown')} **By:** ${byLine(entry)}`]);
  if (o.icon !== n.icon) card.gallery([n.iconURL({ extension: 'png', size: 256 })]);
  await sendLog(client, 'server', card);
}

async function onEmoji(client, emoji, created) {
  if (!inMainGuild(emoji.guild)) return;
  const entry = await findAudit(emoji.guild, created ? AuditLogEvent.EmojiCreate : AuditLogEvent.EmojiDelete, { target: emoji.id });
  await sendLog(client, 'server_emojis', logCard('server_emojis', created ? 'Emoji Added' : 'Emoji Removed', created ? 'plus' : 'trash')
    .section([`${e('sparkle')} **Name:** \`:${emoji.name}:\`${emoji.animated ? ' (animated)' : ''}`, `${e('crown')} **By:** ${byLine(entry)}`, `-# Emoji ID ${emoji.id}`], { thumbnail: emoji.imageURL({ extension: 'png' }) }));
}

// ── Invites (who used which invite is worked out in invites.js) ──
async function onInviteCreate(client, invite) {
  if (!invite.guild || !inMainGuild(invite.guild)) return;
  await sendLog(client, 'server_invites', logCard('server_invites', 'Invite Created', 'link').text([
    `${e('link')} **Code:** \`${invite.code}\` → <#${invite.channelId}>`,
    `${e('staff')} **By:** ${invite.inviter ? userLine(invite.inviter) : '*unknown*'}`,
    `${e('users')} **Max uses:** ${invite.maxUses || '∞'} • ${e('clock')} **Expires:** ${invite.expiresTimestamp ? ts(invite.expiresTimestamp) : 'never'}${invite.temporary ? ' • temporary membership' : ''}`,
  ]));
}

async function onInviteDelete(client, invite) {
  if (!invite.guild || !inMainGuild(invite.guild)) return;
  await sendLog(client, 'server_invites', logCard('server_invites', 'Invite Deleted', 'trash').text(`${e('link')} \`${invite.code}\` in <#${invite.channelId}>`));
}

// ── Threads / webhooks ────────────────────────────────────────
async function onThread(client, thread, created) {
  if (!inMainGuild(thread.guild)) return;
  await sendLog(client, 'server_threads', logCard('server_threads', created ? 'Thread Created' : 'Thread Deleted', created ? 'chat' : 'trash').text([
    `${e('chat')} **Thread:** ${created ? `${thread} ` : ''}\`${thread.name}\``,
    `${e('hash')} **In:** <#${thread.parentId}>`,
    thread.ownerId ? `${e('staff')} **Owner:** <@${thread.ownerId}>` : null,
    `-# Thread ID ${thread.id}`,
  ]));
}

async function onWebhooks(client, channel) {
  if (!channel.guild || !inMainGuild(channel.guild)) return;
  const entry = await findAudit(channel.guild, [AuditLogEvent.WebhookCreate, AuditLogEvent.WebhookUpdate, AuditLogEvent.WebhookDelete]);
  if (!entry || isSelf(entry, client)) return;
  const what = { [AuditLogEvent.WebhookCreate]: 'Created', [AuditLogEvent.WebhookUpdate]: 'Updated', [AuditLogEvent.WebhookDelete]: 'Deleted' }[entry.action];
  await sendLog(client, 'server_webhooks', logCard('server_webhooks', `Webhook ${what}`, 'link').text([
    `${e('link')} **Webhook:** \`${entry.target?.name ?? 'unknown'}\` in ${channel}`,
    `${e('crown')} **By:** ${byLine(entry)}`,
    what === 'Created' ? `${e('warning')} Webhooks can post as anyone — make sure this was expected.` : null,
  ]));
}
