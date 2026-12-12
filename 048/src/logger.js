// Builds Components V2 log cards and routes them to the right log channel.
const {
  ContainerBuilder,
  TextDisplayBuilder,
  SectionBuilder,
  ThumbnailBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  FileBuilder,
  MessageFlags,
} = require('discord.js');
const store = require('./store');
const { e } = require('./emojis');
const { truncate, ts } = require('./util');

// One channel per kind of log. Order here is the order they're created in.
const CATEGORIES = {
  joins: { name: 'join-leave', emoji: '📥', topic: 'Members joining and leaving, with the invite they used and account age.' },
  verification: { name: 'verify-logs', emoji: '✅', topic: 'Full member info pulled at verification, plus failed attempts.' },
  members: { name: 'member-logs', emoji: '👤', topic: 'Nicknames, roles, usernames, avatars, boosts.' },
  messages: { name: 'message-logs', emoji: '💬', topic: 'Deleted, edited and bulk-deleted messages, ghost pings.' },
  moderation: { name: 'mod-logs', emoji: '🔨', topic: 'Bans, kicks, timeouts, AutoMod, messages removed by staff.' },
  voice: { name: 'voice-logs', emoji: '🔊', topic: 'Voice joins, leaves, moves, mutes, streams, cameras.' },
  server: { name: 'server-logs', emoji: '⚙️', topic: 'Channels, roles, permissions, emojis, invites, webhooks, threads, server settings.' },
};

const COLORS = {
  green: 0x000000,
  red: 0x000000,
  yellow: 0x000000,
  orange: 0x000000,
  blue: 0x000000,
  grey: 0x000000,
  pink: 0x000000,
  purple: 0x000000,
};

// Discord caps the text in one Components V2 message at 4000 characters.
const TEXT_BUDGET = 3900;

function channelIdFor(guildId, category) {
  const cfg = store.get(guildId);
  return cfg.logChannels?.[category] ?? cfg.logChannelId ?? null;
}

function isLogChannel(guildId, channelId) {
  const cfg = store.get(guildId);
  return channelId === cfg.logChannelId || Object.values(cfg.logChannels ?? {}).includes(channelId);
}

// Turns { icon, name, value, inline } fields into markdown. Short inline fields share lines.
function renderFields(fields) {
  const blocks = [];
  let inlineRun = [];
  const flush = () => { if (inlineRun.length) blocks.push(inlineRun.join('\n')); inlineRun = []; };

  for (const f of fields) {
    const label = `${f.icon ? `${e(f.icon)} ` : ''}**${f.name}**`;
    const value = f.value || '*empty*';
    if (f.inline && !value.includes('\n') && value.length < 120) {
      inlineRun.push(`${label}: ${value}`);
    } else {
      flush();
      blocks.push(`${label}\n${value}`);
    }
  }
  flush();
  return blocks;
}

/**
 * Builds a Components V2 message payload.
 * opts: { icon, title, url, description, color, fields, user, thumbnail, image, footer, components, files }
 */
function buildMessage(opts) {
  const {
    icon, title, url, color = 'blue', user, thumbnail, image, footer, components = [], files = [],
  } = opts;
  let description = opts.description ?? '';
  const fields = (opts.fields ?? []).filter(Boolean).map((f) => ({ ...f, value: truncate(f.value ?? '', 1024) }));

  const heading = `### ${icon ? `${e(icon)} ` : ''}${url ? `[${title}](${url})` : title}`;
  const subline = user ? `-# ${user} · ${user.tag ?? user.username}` : '';
  const footerText = `-# ${footer ?? (user ? `User ID: ${user.id}` : 'Server log')} · ${ts(Date.now(), 'f')}`;

  // Fit everything into the text budget: trim the description first, then the longest fields.
  const fixed = heading.length + subline.length + footerText.length + 20;
  let blocks = renderFields(fields);
  const total = () => fixed + description.length + blocks.reduce((n, b) => n + b.length + 2, 0);
  if (total() > TEXT_BUDGET && description.length > 300) {
    description = truncate(description, Math.max(300, description.length - (total() - TEXT_BUDGET)));
  }
  while (total() > TEXT_BUDGET) {
    const longest = fields.reduce((a, b) => (b.value.length > a.value.length ? b : a), fields[0]);
    if (!longest || longest.value.length <= 40) break;
    longest.value = truncate(longest.value, Math.floor(longest.value.length * 0.6));
    blocks = renderFields(fields);
  }
  if (total() > TEXT_BUDGET) description = truncate(description, 200);

  const container = new ContainerBuilder().setAccentColor(COLORS[color] ?? color);

  const headText = [heading, subline, description].filter(Boolean).join('\n');
  if (thumbnail) {
    container.addSectionComponents(new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(headText))
      .setThumbnailAccessory(new ThumbnailBuilder().setURL(thumbnail)));
  } else {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headText));
  }

  if (blocks.length) {
    container.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(blocks.join('\n\n')));
  }

  if (image) {
    container.addMediaGalleryComponents(new MediaGalleryBuilder()
      .addItems(new MediaGalleryItemBuilder().setURL(image)));
  }

  for (const file of files) {
    container.addFileComponents(new FileBuilder().setURL(`attachment://${file.name}`));
  }

  container.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(footerText));

  for (const row of components) container.addActionRowComponents(row);

  return {
    components: [container],
    files,
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] }, // logs never ping anyone
  };
}

async function log(guild, category, opts) {
  const id = channelIdFor(guild.id, category);
  if (!id) return;

  const channel = guild.channels.cache.get(id) ?? (await guild.channels.fetch(id).catch(() => null));
  if (!channel?.isTextBased()) return;

  await channel.send(buildMessage(opts)).catch((err) => {
    console.warn(`[log] could not send to #${channel.name} in ${guild.name}: ${err.message}`);
  });
}

module.exports = { CATEGORIES, COLORS, log, buildMessage, isLogChannel, truncate };
