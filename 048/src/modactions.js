// The Unverify / Timeout / Kick / Ban buttons on member info cards.
// Kick, ban and timeout open a form asking for a reason, which doubles as a confirmation step.
const {
  ActionRowBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, PermissionFlagsBits: P, MessageFlags,
} = require('discord.js');
const verify = require('./verify');
const { e } = require('./emojis');
const { duration, truncate } = require('./util');

const ACTIONS = {
  unverify: { perm: P.ManageRoles, permName: 'Manage Roles', label: 'Unverify' },
  timeout: { perm: P.ModerateMembers, permName: 'Timeout Members', label: 'Timeout' },
  kick: { perm: P.KickMembers, permName: 'Kick Members', label: 'Kick' },
  ban: { perm: P.BanMembers, permName: 'Ban Members', label: 'Ban' },
};

const reply = (interaction, content) => interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

function parse(customId) {
  const [, action, userId] = customId.split(':');
  return { action, userId, def: ACTIONS[action] };
}

// Returns a problem message, or null if the clicker (and the bot) can act on this member.
function problemWith(interaction, target, action) {
  if (target.id === interaction.user.id) return "You can't do that to yourself.";
  if (target.id === interaction.guild.ownerId) return "You can't do that to the server owner.";
  if (interaction.user.id !== interaction.guild.ownerId
    && interaction.member.roles.highest.comparePositionTo(target.roles.highest) <= 0) {
    return 'That member has a role equal to or higher than yours.';
  }
  const able = { kick: target.kickable, ban: target.bannable, timeout: target.moderatable, unverify: true }[action];
  if (!able) return "I can't do that to them — their highest role is above mine, or I'm missing the permission.";
  return null;
}

async function handleButton(interaction) {
  const { action, userId, def } = parse(interaction.customId);
  if (!def) return;
  if (!interaction.memberPermissions.has(def.perm)) return reply(interaction, `You need the **${def.permName}** permission for that.`);

  const member = await interaction.guild.members.fetch(userId).catch(() => null);
  if (member) {
    const problem = problemWith(interaction, member, action);
    if (problem) return reply(interaction, problem);
  } else if (action !== 'ban') {
    return reply(interaction, "That user isn't in the server anymore.");
  }

  if (action === 'unverify') {
    const error = await verify.revokeVerified(member, { by: interaction.user });
    return reply(interaction, error ?? `${e('verified')} Removed verification from ${member}.`);
  }

  const name = member?.user.username ?? userId;
  const modal = new ModalBuilder()
    .setCustomId(`modact:${action}:${userId}`)
    .setTitle(truncate(`${def.label} ${name}`, 45));
  if (action === 'timeout') {
    modal.addComponents(new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId('minutes').setLabel('Duration in minutes (max 40320 = 28 days)')
        .setStyle(TextInputStyle.Short).setRequired(true).setValue('60').setMaxLength(5),
    ));
  }
  modal.addComponents(new ActionRowBuilder().addComponents(
    new TextInputBuilder().setCustomId('reason').setLabel('Reason (shows in the audit log)')
      .setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(400),
  ));
  return interaction.showModal(modal);
}

async function handleModal(interaction) {
  const { action, userId, def } = parse(interaction.customId);
  if (!def) return;
  if (!interaction.memberPermissions.has(def.perm)) return reply(interaction, `You need the **${def.permName}** permission for that.`);

  const reasonText = interaction.fields.getTextInputValue('reason')?.trim() || 'No reason given';
  const reason = truncate(`${reasonText} — by ${interaction.user.tag}`, 500);
  const member = await interaction.guild.members.fetch(userId).catch(() => null);
  if (member) {
    const problem = problemWith(interaction, member, action);
    if (problem) return reply(interaction, problem);
  }

  try {
    if (action === 'ban') {
      await interaction.guild.members.ban(userId, { reason });
      return reply(interaction, `${e('ban')} Banned <@${userId}>.`);
    }
    if (!member) return reply(interaction, "That user isn't in the server anymore.");
    if (action === 'kick') {
      await member.kick(reason);
      return reply(interaction, `${e('kick')} Kicked ${member.user.tag}.`);
    }
    if (action === 'timeout') {
      const minutes = Number.parseInt(interaction.fields.getTextInputValue('minutes'), 10);
      if (!(minutes >= 1 && minutes <= 40320)) return reply(interaction, 'The duration must be between 1 and 40320 minutes.');
      await member.timeout(minutes * 60_000, reason);
      return reply(interaction, `${e('timeout')} Timed out ${member} for ${duration(minutes * 60_000)}.`);
    }
  } catch (err) {
    return reply(interaction, `Couldn't do that: ${err.message}`);
  }
}

module.exports = { handleButton, handleModal };
