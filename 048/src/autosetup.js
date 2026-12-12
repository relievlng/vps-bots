// Creates (or repairs) a private "Server Logs" category with one channel per log type.
const { ChannelType, PermissionFlagsBits: P } = require('discord.js');
const store = require('./store');
const { CATEGORIES } = require('./logger');

const CATEGORY_NAME = '📋 Server Logs';

async function ensureLogChannels(guild, { staffRoleId } = {}) {
  const me = guild.members.me;
  if (!me.permissions.has(P.ManageChannels)) {
    return { error: 'I need the **Manage Channels** permission to create the log channels.' };
  }

  const cfg = store.get(guild.id);
  const staffId = staffRoleId ?? cfg.staffRoleId ?? null;
  const overwrites = [
    { id: guild.roles.everyone.id, deny: [P.ViewChannel] },
    { id: me.id, allow: [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.AttachFiles, P.ReadMessageHistory] },
    ...(staffId ? [{ id: staffId, allow: [P.ViewChannel, P.ReadMessageHistory], deny: [P.SendMessages] }] : []),
  ];
  const reason = 'Setting up server logs';

  let category = cfg.logCategoryId ? guild.channels.cache.get(cfg.logCategoryId) : null;
  if (!category) {
    category = await guild.channels.create({
      name: CATEGORY_NAME, type: ChannelType.GuildCategory, permissionOverwrites: overwrites, reason,
    });
  } else if (staffRoleId) {
    await category.permissionOverwrites.set(overwrites, reason);
  }

  const logChannels = { ...(cfg.logChannels ?? {}) };
  const created = [];
  for (const [key, def] of Object.entries(CATEGORIES)) {
    const existing = logChannels[key] ? guild.channels.cache.get(logChannels[key]) : null;
    if (existing) {
      if (staffRoleId && existing.parentId === category.id) await existing.lockPermissions().catch(() => {});
      continue;
    }
    const channel = await guild.channels.create({
      name: `${def.emoji}・${def.name}`,
      type: ChannelType.GuildText,
      parent: category.id,
      topic: def.topic,
      permissionOverwrites: overwrites,
      reason,
    });
    logChannels[key] = channel.id;
    created.push(channel);
  }

  store.set(guild.id, {
    logCategoryId: category.id,
    logChannels,
    logChannelId: null,
    ...(staffId ? { staffRoleId: staffId } : {}),
  });
  return { category, created, logChannels };
}

module.exports = { ensureLogChannels };
