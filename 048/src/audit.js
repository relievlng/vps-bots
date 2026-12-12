// Logs every audit log entry (who did what, with before/after values) as it happens.
// Covers bans, kicks, timeouts, role/channel/permission changes, emojis, invites, webhooks,
// threads, events, server settings, staff message deletions and more.
// Needs the "View Audit Log" permission.
const { Events, AuditLogEvent, PermissionsBitField } = require('discord.js');
const { log } = require('./logger');
const { ts, humanize, truncate } = require('./util');

const LABELS = {
  nick: 'Nickname', name: 'Name', topic: 'Topic', nsfw: 'NSFW', rate_limit_per_user: 'Slowmode (seconds)',
  bitrate: 'Bitrate', user_limit: 'User limit', position: 'Position', color: 'Color', hoist: 'Shown separately',
  mentionable: 'Mentionable', communication_disabled_until: 'Timed out until', mute: 'Server muted',
  deaf: 'Server deafened', code: 'Code', max_uses: 'Max uses', max_age: 'Expires after (seconds)',
  temporary: 'Temporary membership', channel_id: 'Channel', inviter_id: 'Inviter', uses: 'Uses',
  icon_hash: 'Icon', avatar_hash: 'Avatar', splash_hash: 'Invite splash', banner_hash: 'Banner',
  verification_level: 'Verification level', explicit_content_filter: 'Content filter',
  default_message_notifications: 'Default notifications', afk_channel_id: 'AFK channel', afk_timeout: 'AFK timeout',
  system_channel_id: 'System channel', rules_channel_id: 'Rules channel', public_updates_channel_id: 'Updates channel',
  vanity_url_code: 'Vanity URL', owner_id: 'Owner', archived: 'Archived', locked: 'Locked',
  auto_archive_duration: 'Auto-archive (minutes)', type: 'Type', id: 'ID', allow: 'Allowed', deny: 'Denied',
  permissions: 'Permissions', mfa_level: '2FA requirement', prune_delete_days: 'Prune days',
  default_auto_archive_duration: 'Default auto-archive', video_quality_mode: 'Video quality', rtc_region: 'Voice region',
  available: 'Available', tags: 'Tags', description: 'Description', status: 'Status', location: 'Location',
  scheduled_start_time: 'Starts', scheduled_end_time: 'Ends', unicode_emoji: 'Emoji', flags: 'Flags',
};

const TIME_KEYS = new Set(['communication_disabled_until', 'scheduled_start_time', 'scheduled_end_time']);

function route(name, entry) {
  if (['MemberKick', 'MemberPrune', 'MemberBanAdd', 'MemberBanRemove', 'MessageDelete', 'MessageBulkDelete',
    'MessagePin', 'MessageUnpin'].includes(name)) return 'moderation';
  if (name === 'MemberUpdate') {
    return entry.changes.some((c) => ['communication_disabled_until', 'mute', 'deaf'].includes(c.key))
      ? 'moderation' : 'members';
  }
  if (name === 'MemberRoleUpdate') return 'members';
  if (name === 'MemberMove' || name === 'MemberDisconnect') return 'voice';
  return 'server';
}

function present(name, entry) {
  const key = (k) => entry.changes.find((c) => c.key === k);
  const fixed = {
    MemberBanAdd: ['Member banned', 'ban', 'red'],
    MemberBanRemove: ['Member unbanned', 'unban', 'green'],
    MemberKick: ['Member kicked', 'kick', 'orange'],
    MemberPrune: ['Members pruned', 'purge', 'red'],
    MemberRoleUpdate: ['Roles updated', 'roles', 'purple'],
    MemberMove: ['Moved in voice by staff', 'voice_move', 'blue'],
    MemberDisconnect: ['Disconnected from voice by staff', 'voice_leave', 'red'],
    BotAdd: ['Bot added', 'bot', 'orange'],
    MessageDelete: ['Message deleted by staff', 'delete', 'red'],
    MessageBulkDelete: ['Messages purged', 'purge', 'red'],
    MessagePin: ['Message pinned', 'pin', 'blue'],
    MessageUnpin: ['Message unpinned', 'pin', 'grey'],
    GuildUpdate: ['Server settings changed', 'server', 'yellow'],
  }[name];
  if (fixed) return fixed;

  if (name === 'MemberUpdate') {
    const timeout = key('communication_disabled_until');
    if (timeout) return timeout.new ? ['Member timed out', 'timeout', 'orange'] : ['Timeout removed', 'timeout', 'green'];
    if (key('nick')) return ['Nickname changed', 'nickname', 'blue'];
    if (key('mute') || key('deaf')) return ['Server mute / deafen changed', 'mic', 'orange'];
    return ['Member updated', 'member', 'blue'];
  }

  const icon = name.startsWith('ChannelOverwrite') ? 'lock'
    : name.startsWith('Channel') ? 'channel'
      : name.startsWith('Role') ? 'roles'
        : name.startsWith('Invite') ? 'invite'
          : name.startsWith('Webhook') ? 'webhook'
            : /^(Emoji|Sticker|Soundboard)/.test(name) ? 'emoji'
              : name.startsWith('Thread') ? 'thread'
                : name.startsWith('GuildScheduledEvent') ? 'event'
                  : name.startsWith('StageInstance') ? 'voice_join'
                    : name.startsWith('Integration') ? 'link'
                      : name.startsWith('AutoModeration') ? 'automod'
                        : name.startsWith('ApplicationCommand') ? 'key'
                          : name.startsWith('Onboarding') ? 'people'
                            : 'logs';
  const color = /(Create|Add)$/.test(name) ? 'green' : /(Delete|Remove)$/.test(name) ? 'red' : /Update$/.test(name) ? 'yellow' : 'blue';
  return [humanize(name), icon, color];
}

function describeTarget(entry, guild) {
  const id = entry.targetId;
  const t = entry.target;
  switch (entry.targetType) {
    case 'User':
      return id ? `<@${id}> (\`${id}\`)` : '*unknown*';
    case 'Message':
      return id ? `Messages by <@${id}> (\`${id}\`)` : '*unknown*';
    case 'Channel':
    case 'Thread':
      return guild.channels.cache.has(id) ? `<#${id}> (\`${id}\`)` : `#${t?.name ?? 'deleted-channel'} (\`${id}\`)`;
    case 'Role':
      return guild.roles.cache.has(id) ? `<@&${id}> (\`${id}\`)` : `@${t?.name ?? 'deleted-role'} (\`${id}\`)`;
    case 'Guild':
      return 'This server';
    case 'Invite':
      return `discord.gg/${t?.code ?? entry.changes.find((c) => c.key === 'code')?.new ?? entry.changes.find((c) => c.key === 'code')?.old ?? '?'}`;
    default:
      return t?.name ? `${t.name} (\`${id}\`)` : id ? `\`${id}\`` : '—';
  }
}

function fmtValue(key, v) {
  if (v === undefined || v === null || v === '') return '*none*';
  if (key === 'color') return `\`#${Number(v).toString(16).padStart(6, '0')}\``;
  if (TIME_KEYS.has(key)) {
    const ms = Date.parse(v);
    return Number.isNaN(ms) ? String(v) : `${ts(ms, 'f')} (${ts(ms, 'R')})`;
  }
  if (/(^|_)channel_id$/.test(key)) return `<#${v}>`;
  if (key === 'owner_id' || key === 'inviter_id') return `<@${v}>`;
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (Array.isArray(v)) return v.length ? v.map((x) => x?.name ?? x?.id ?? JSON.stringify(x)).join(', ') : '*none*';
  if (typeof v === 'object') return `\`${truncate(JSON.stringify(v), 300)}\``;
  return truncate(String(v), 400);
}

function permDiff(oldBits, newBits) {
  try {
    const before = new PermissionsBitField(BigInt(oldBits ?? 0));
    const after = new PermissionsBitField(BigInt(newBits ?? 0));
    return {
      added: after.toArray(false).filter((p) => !before.has(p, false)),
      removed: before.toArray(false).filter((p) => !after.has(p, false)),
    };
  } catch {
    return { added: [], removed: [] };
  }
}

function changeFields(entry) {
  const fields = [];
  for (const c of entry.changes ?? []) {
    if (c.key === '$add' || c.key === '$remove') {
      fields.push({
        icon: 'roles',
        name: c.key === '$add' ? 'Roles added' : 'Roles removed',
        value: (c.new ?? []).map((r) => `${c.key === '$add' ? '➕' : '➖'} <@&${r.id}> (${r.name})`).join('\n'),
      });
      continue;
    }
    const label = LABELS[c.key] ?? humanize(c.key);
    if (['permissions', 'allow', 'deny'].includes(c.key)) {
      const { added, removed } = permDiff(c.old, c.new);
      if (!added.length && !removed.length) continue;
      fields.push({
        icon: 'key',
        name: `${label} changed`,
        value: [
          added.length && `➕ ${added.map(humanize).join(', ')}`,
          removed.length && `➖ ${removed.map(humanize).join(', ')}`,
        ].filter(Boolean).join('\n'),
      });
      continue;
    }
    if (c.key === 'permission_overwrites') {
      fields.push({ icon: 'lock', name: 'Permission overwrites', value: `${(c.new ?? c.old ?? []).length} overwrite(s)`, inline: true });
      continue;
    }
    if (c.old === undefined) {
      fields.push({ name: label, value: fmtValue(c.key, c.new), inline: true });
    } else if (c.new === undefined) {
      fields.push({ name: label, value: `~~${fmtValue(c.key, c.old)}~~`, inline: true });
    } else {
      fields.push({ name: label, value: `${fmtValue(c.key, c.old)} → ${fmtValue(c.key, c.new)}`, inline: true });
    }
  }
  return fields;
}

function extraFields(extra) {
  if (!extra || typeof extra !== 'object') return extra ? [{ name: 'Details', value: String(extra), inline: true }] : [];
  // Overwrite entries put the Role or GuildMember the overwrite applies to here.
  if (extra.toString !== Object.prototype.toString) return [{ icon: 'lock', name: 'Applies to', value: `${extra}`, inline: true }];

  const out = [];
  for (const [k, v] of Object.entries(extra)) {
    if (v === null || v === undefined) continue;
    let value;
    if (typeof v === 'object') value = v.toString !== Object.prototype.toString ? `${v}` : v.id ? `\`${v.id}\`` : JSON.stringify(v);
    else value = String(v);
    out.push({ name: LABELS[k] ?? humanize(k), value, inline: true });
  }
  return out;
}

function register(client) {
  client.on(Events.GuildAuditLogEntryCreate, async (entry, guild) => {
    try {
      const name = AuditLogEvent[entry.action] ?? `Action ${entry.action}`;
      // AutoMod blocks/alerts are logged by automod.js with the message content.
      if (name.startsWith('AutoModeration') && !name.startsWith('AutoModerationRule')) return;

      const [title, icon, color] = present(name, entry);
      const executor = entry.executor
        ?? (entry.executorId ? await client.users.fetch(entry.executorId).catch(() => null) : null);

      await log(guild, route(name, entry), {
        icon,
        title,
        color,
        user: executor ?? undefined,
        footer: `Audit log · ${name}${entry.id ? ` · ${entry.id}` : ''}`,
        fields: [
          { icon: 'info', name: 'Target', value: describeTarget(entry, guild), inline: true },
          { icon: 'mod', name: 'Done by', value: executor ? `${executor} (\`${executor.id}\`)` : 'Unknown', inline: true },
          entry.reason && { icon: 'message', name: 'Reason', value: entry.reason },
          ...extraFields(entry.extra),
          ...changeFields(entry),
        ],
      });
    } catch (err) {
      console.warn('[audit] failed to log entry:', err.message);
    }
  });
}

module.exports = { register };
