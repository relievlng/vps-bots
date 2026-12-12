// Deleted, edited and bulk-deleted messages, plus ghost-ping detection.
const { Events, AttachmentBuilder } = require('discord.js');
const { log, isLogChannel } = require('./logger');
const { ts, tsBoth, duration, truncate } = require('./util');

const GHOST_PING_WINDOW = 2 * 60_000;

function attachmentList(message) {
  return message.attachments.map((a) => `[${a.name}](${a.url}) · ${Math.ceil(a.size / 1024)} KB`).join('\n');
}

function register(client) {
  client.on(Events.MessageDelete, async (message) => {
    if (!message.guild || message.author?.bot) return;
    if (isLogChannel(message.guild.id, message.channelId)) return;

    if (message.partial) {
      await log(message.guild, 'messages', {
        icon: 'delete', title: 'Message deleted', color: 'red',
        description: `A message in ${message.channel} was deleted. It was sent before the bot started, so its content is unknown.`,
        fields: [{ icon: 'id', name: 'Message ID', value: `\`${message.id}\``, inline: true }],
      });
      return;
    }

    const mentioned = [...message.mentions.users.values()].filter((u) => u.id !== message.author.id && !u.bot);
    const roleMentions = [...message.mentions.roles.values()];
    const age = Date.now() - message.createdTimestamp;
    const ghostPing = (mentioned.length || roleMentions.length || message.mentions.everyone) && age < GHOST_PING_WINDOW;

    await log(message.guild, 'messages', {
      icon: ghostPing ? 'ghost' : 'delete',
      title: ghostPing ? 'Ghost ping! Message with mentions deleted' : 'Message deleted',
      color: ghostPing ? 'orange' : 'red',
      user: message.author,
      thumbnail: message.author.displayAvatarURL({ size: 128 }),
      description: message.content ? `>>> ${truncate(message.content, 1800)}` : '*No text*',
      fields: [
        { icon: 'channel', name: 'Channel', value: `${message.channel}`, inline: true },
        { icon: 'clock', name: 'Sent', value: `${tsBoth(message.createdTimestamp)} · deleted after ${duration(age)}`, inline: true },
        message.editedTimestamp && { icon: 'edit', name: 'Last edited', value: ts(message.editedTimestamp, 'R'), inline: true },
        { icon: 'id', name: 'Message ID', value: `\`${message.id}\``, inline: true },
        message.reference?.messageId && { icon: 'link', name: 'Was replying to', value: `https://discord.com/channels/${message.guild.id}/${message.reference.channelId}/${message.reference.messageId}` },
        (mentioned.length || roleMentions.length || message.mentions.everyone) && {
          icon: 'people',
          name: 'Mentioned',
          value: [...mentioned.map((u) => `${u}`), ...roleMentions.map((r) => `${r}`), message.mentions.everyone && '@everyone/@here'].filter(Boolean).join(' '),
        },
        message.attachments.size && { icon: 'attach', name: `Attachments (${message.attachments.size})`, value: attachmentList(message) },
        message.stickers.size && { icon: 'emoji', name: 'Stickers', value: message.stickers.map((s) => s.name).join(', '), inline: true },
        message.embeds.length && { icon: 'logs', name: 'Embeds', value: `${message.embeds.length}`, inline: true },
        message.poll && { icon: 'info', name: 'Poll', value: message.poll.question?.text ?? 'Yes', inline: true },
      ],
    });
  });

  client.on(Events.MessageUpdate, async (before, after) => {
    if (!after.guild || after.author?.bot) return;
    if (isLogChannel(after.guild.id, after.channelId)) return;
    if (before.partial) return; // no record of the old version

    const textChanged = before.content !== after.content;
    const removedFiles = before.attachments.filter((a) => !after.attachments.has(a.id));
    if (!textChanged && !removedFiles.size) return; // embed previews loading, pins, etc.

    await log(after.guild, 'messages', {
      icon: 'edit',
      title: 'Message edited',
      url: after.url,
      color: 'yellow',
      user: after.author,
      fields: [
        { icon: 'channel', name: 'Channel', value: `${after.channel} · [jump to message](${after.url})`, inline: true },
        { icon: 'clock', name: 'Sent', value: `${ts(after.createdTimestamp, 'R')}`, inline: true },
        textChanged && { name: 'Before', value: before.content ? `>>> ${truncate(before.content, 1000)}` : '*empty*' },
        textChanged && { name: 'After', value: after.content ? `>>> ${truncate(after.content, 1000)}` : '*empty*' },
        removedFiles.size && {
          icon: 'attach',
          name: 'Attachments removed',
          value: removedFiles.map((a) => `[${a.name}](${a.url})`).join('\n'),
        },
      ],
    });
  });

  client.on(Events.MessageCreate, (message) => {
    if (message.author?.bot) return;
    if (/\bhuss\b/i.test(message.content)) {
      message.reply('huss huss huss').catch(() => {});
    }
    if (/\bpew\b/i.test(message.content)) {
      message.reply('pew pew pew').catch(() => {});
    }
    if (/in this town/i.test(message.content)) {
      message.reply(
        'In this town, everybody goes out partying except me.\n' +
        'Huss, huss, huss, huss, huss, huss.\n' +
        'You see, every single night there\'s a party somewhere,\n' +
        'pool parties, pizza parties, even a birthday party for the mayor\'s goldfish.\n' +
        'Nobody here practices anything. Why would they? There\'s always another party going on.\n' +
        'My best friend Kevin goes to every party.\n' +
        'My neighbor Linda goes to every party.\n' +
        'Even my grandma goes dancing on Tuesdays.\n' +
        'But not me. Huss, huss, huss, huss, huss, huss.'
      ).catch(() => {});
    }
  });

  client.on(Events.MessageBulkDelete, async (messages, channel) => {
    if (!channel.guild || isLogChannel(channel.guild.id, channel.id)) return;

    const sorted = [...messages.values()].sort((a, b) => (a.createdTimestamp ?? 0) - (b.createdTimestamp ?? 0));
    const lines = sorted.map((m) => {
      if (m.partial) return `[unknown time] (message ${m.id} — content not cached)`;
      const files = m.attachments.size ? ` [files: ${m.attachments.map((a) => a.url).join(' ')}]` : '';
      return `[${new Date(m.createdTimestamp).toISOString()}] ${m.author?.tag ?? 'unknown'} (${m.author?.id ?? '?'}): ${m.content}${files}`;
    });
    const file = new AttachmentBuilder(Buffer.from(lines.join('\n'), 'utf8'), {
      name: `purge-${channel.name}-${new Date().toISOString().slice(0, 10)}.txt`,
    });

    const counts = new Map();
    for (const m of sorted) if (m.author) counts.set(m.author.id, (counts.get(m.author.id) ?? 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
      .map(([id, n]) => `<@${id}> — ${n}`).join('\n');

    await log(channel.guild, 'messages', {
      icon: 'purge',
      title: `${messages.size} messages bulk deleted`,
      color: 'red',
      description: `Purged in ${channel}. Full transcript attached.`,
      fields: [top && { icon: 'people', name: 'Messages by', value: top }],
      files: [file],
    });
  });
}

module.exports = { register };
