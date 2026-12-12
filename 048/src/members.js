// Joins, leaves, profile changes and boosts. (Nicknames, roles and timeouts come from audit.js.)
const { Events, GuildMemberFlags } = require('discord.js');
const store = require('./store');
const invites = require('./invites');
const { log } = require('./logger');
const { assess, riskField } = require('./risk');
const { tsBoth, duration } = require('./util');

const WEEK = 7 * 86_400_000;

function register(client) {
  client.on(Events.GuildMemberAdd, async (member) => {
    const { guild, user } = member;
    const cfg = store.get(guild.id);
    if (cfg.unverifiedRoleId) {
      await member.roles.add(cfg.unverifiedRoleId, 'New member — not verified yet').catch(() => {});
    }

    const invite = await invites.findUsedInvite(guild);
    const rec = store.updateMember(guild.id, user.id, (r) => {
      r.joins = [...(r.joins ?? []), Date.now()].slice(-20);
      r.lastInvite = invite ?? null;
      store.recordName(r, user);
    });
    const risk = assess(user, rec);
    const age = Date.now() - user.createdTimestamp;

    await log(guild, 'joins', {
      icon: 'join',
      title: age < WEEK ? 'Member joined — new account!' : 'Member joined',
      color: age < WEEK ? 'yellow' : 'green',
      user,
      thumbnail: user.displayAvatarURL({ size: 256 }),
      fields: [
        { icon: 'calendar', name: 'Account created', value: `${tsBoth(user.createdTimestamp)} · ${duration(age)} old` },
        { icon: 'people', name: 'Member', value: `#${guild.memberCount}`, inline: true },
        { icon: 'history', name: 'Times joined', value: rec.joins.length > 1 ? `${rec.joins.length} (rejoin)` : 'First time', inline: true },
        user.bot && { icon: 'bot', name: 'Bot', value: 'Yes', inline: true },
        { icon: 'invite', name: 'Invite used', value: invites.describe(invite ?? null) },
        { ...riskField(risk), icon: 'warning' },
      ],
    });
  });

  client.on(Events.GuildMemberRemove, async (member) => {
    const { guild, user } = member;
    const rec = store.updateMember(guild.id, user.id, (r) => {
      r.leaves = (r.leaves ?? 0) + 1;
      r.lastLeft = Date.now();
    });
    const cfg = store.get(guild.id);
    const roles = member.roles?.cache
      .filter((r) => r.id !== guild.id)
      .sort((a, b) => b.position - a.position)
      .map((r) => `${r}`)
      .join(' ');

    await log(guild, 'joins', {
      icon: 'leave',
      title: 'Member left',
      color: 'red',
      user,
      thumbnail: user.displayAvatarURL({ size: 256 }),
      fields: [
        member.joinedTimestamp && { icon: 'clock', name: 'Was here for', value: `${duration(Date.now() - member.joinedTimestamp)} (joined ${tsBoth(member.joinedTimestamp)})` },
        { icon: 'people', name: 'Members now', value: `${guild.memberCount}`, inline: true },
        { icon: 'history', name: 'Times left', value: `${rec.leaves}`, inline: true },
        cfg.verifiedRoleId && { icon: 'verified', name: 'Was verified', value: member.roles?.cache.has(cfg.verifiedRoleId) ? 'Yes' : 'No', inline: true },
        roles && { icon: 'roles', name: 'Roles', value: roles },
      ],
    });
  });

  client.on(Events.GuildMemberUpdate, async (before, after) => {
    if (before.partial) return;
    const { guild, user } = after;

    if (!before.premiumSinceTimestamp && after.premiumSinceTimestamp) {
      await log(guild, 'members', {
        icon: 'boost', title: 'Started boosting!', color: 'pink', user,
        description: `${after} boosted the server. It now has **${guild.premiumSubscriptionCount ?? '?'}** boosts.`,
      });
    } else if (before.premiumSinceTimestamp && !after.premiumSinceTimestamp) {
      await log(guild, 'members', {
        icon: 'boost', title: 'Stopped boosting', color: 'grey', user,
        description: `${after} stopped boosting after ${duration(Date.now() - before.premiumSinceTimestamp)}.`,
      });
    }

    if (before.avatar !== after.avatar) {
      await log(guild, 'members', {
        icon: 'avatar', title: 'Server avatar changed', color: 'blue', user,
        thumbnail: after.displayAvatarURL({ size: 256 }),
        description: after.avatar ? `${after} set a server-specific avatar.` : `${after} removed their server avatar.`,
      });
    }

    if (before.pending && !after.pending) {
      await log(guild, 'members', { icon: 'verified', title: 'Passed membership screening', color: 'green', user, description: `${after}` });
    }

    if (!before.flags.has(GuildMemberFlags.CompletedOnboarding) && after.flags.has(GuildMemberFlags.CompletedOnboarding)) {
      await log(guild, 'members', { icon: 'people', title: 'Completed onboarding', color: 'green', user, description: `${after}` });
    }
  });

  // Username, display name and avatar changes are global, so log them in every server they share with the bot.
  client.on(Events.UserUpdate, async (before, after) => {
    if (before.partial) return;
    const fields = [];
    if (before.username !== after.username) {
      fields.push({ icon: 'member', name: 'Username', value: `${before.username} → **${after.username}**` });
    }
    if (before.globalName !== after.globalName) {
      fields.push({ icon: 'nickname', name: 'Display name', value: `${before.globalName ?? '*none*'} → **${after.globalName ?? '*none*'}**` });
    }
    const avatarChanged = before.avatar !== after.avatar;
    if (avatarChanged) {
      fields.push({ icon: 'avatar', name: 'Avatar', value: `[Old](${before.displayAvatarURL({ size: 512 })}) → [New](${after.displayAvatarURL({ size: 512 })})` });
    }
    if (!fields.length) return;

    for (const guild of client.guilds.cache.values()) {
      if (!guild.members.cache.has(after.id)) continue;
      store.updateMember(guild.id, after.id, (r) => store.recordName(r, after));
      await log(guild, 'members', {
        icon: 'member',
        title: 'Profile updated',
        color: 'blue',
        user: after,
        thumbnail: avatarChanged ? after.displayAvatarURL({ size: 256 }) : undefined,
        fields,
      });
    }
  });
}

module.exports = { register };
