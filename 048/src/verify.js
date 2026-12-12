// Verification: the button panel, the optional math captcha, and role granting.
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  TextDisplayBuilder,
  SectionBuilder,
  ThumbnailBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags,
} = require('discord.js');
const store = require('./store');
const emojis = require('./emojis');
const { log, COLORS } = require('./logger');
const { buildDossier } = require('./dossier');
const { assess, riskField } = require('./risk');
const { tsBoth, duration } = require('./util');
const { createToken, verifyLink, hasOAuth, hasWebVerify } = require('./webserver');

const BUTTON_ID = 'verify:start';
const MODAL_ID = 'verify:captcha';
const ANSWER_ID = 'verify:answer';
const CAPTCHA_TTL_MS = 5 * 60 * 1000;

// userId:guildId -> { answer, expires }
const pendingCaptchas = new Map();

function buildPanel(guild) {
  const { e } = emojis;
  const text = [
    `## ${e('shield')} Verification`,
    `Welcome to **${guild.name}**!`,
    `Click **Verify** below to get access to the rest of the server.${store.get(guild.id).captcha ? ' You\'ll be asked a quick math question.' : ''}`,
  ].join('\n');

  const head = new TextDisplayBuilder().setContent(text);
  const container = new ContainerBuilder().setAccentColor(0x000000);
  const icon = guild.iconURL({ size: 256 });
  if (icon) {
    container.addSectionComponents(new SectionBuilder()
      .addTextDisplayComponents(head)
      .setThumbnailAccessory(new ThumbnailBuilder().setURL(icon)));
  } else {
    container.addTextDisplayComponents(head);
  }

  container
    .addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small))
    .addActionRowComponents(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(BUTTON_ID).setLabel('Verify').setEmoji({ name: '🔐' }).setStyle(ButtonStyle.Secondary),
    ))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${e('lock')} Staff can see your public Discord profile when you verify.`));

  return { components: [container], flags: MessageFlags.IsComponentsV2 };
}

// Gives the verified role and removes the unverified role. Returns an error string or null.
async function grantVerified(member, { by, method }) {
  const cfg = store.get(member.guild.id);
  if (!cfg.verifiedRoleId) return 'Verification is not set up yet. Ask an admin to run `/setup verify`.';

  const role = member.guild.roles.cache.get(cfg.verifiedRoleId);
  if (!role) return 'The verified role no longer exists. Ask an admin to run `/setup verify` again.';
  if (!role.editable) return `I can't give the ${role} role — move my bot role above it in Server Settings → Roles.`;

  try {
    await member.roles.add(role, `Verified (${method})`);
    if (cfg.unverifiedRoleId && member.roles.cache.has(cfg.unverifiedRoleId)) {
      await member.roles.remove(cfg.unverifiedRoleId, 'Verified').catch(() => {});
    }
  } catch (err) {
    return `Couldn't assign the role: ${err.message}`;
  }

  store.updateMember(member.guild.id, member.id, (r) => {
    r.verifiedAt = Date.now();
    r.verifiedMethod = method;
    store.recordName(r, member.user);
  });

  try {
    const card = await buildDossier(member.guild, member.id, {
      icon: 'verified', title: 'Member verified', verification: { method, by },
    });
    await log(member.guild, 'verification', card);
  } catch (err) {
    console.warn('[verify] could not build member info card:', err.message);
    await log(member.guild, 'verification', {
      icon: 'verified', title: 'Member verified', color: 'green', user: member.user,
      fields: [{ name: 'Method', value: method, inline: true }, by && { name: 'By', value: `${by}`, inline: true }],
    });
  }
  return null;
}

async function revokeVerified(member, { by }) {
  const cfg = store.get(member.guild.id);
  if (!cfg.verifiedRoleId) return 'Verification is not set up yet.';
  const role = member.guild.roles.cache.get(cfg.verifiedRoleId);
  if (!role?.editable) return "I can't manage the verified role — check that my role is above it.";

  try {
    await member.roles.remove(role, `Unverified by ${by.tag}`);
    if (cfg.unverifiedRoleId) await member.roles.add(cfg.unverifiedRoleId, 'Unverified').catch(() => {});
  } catch (err) {
    return `Couldn't remove the role: ${err.message}`;
  }

  await log(member.guild, 'verification', {
    icon: 'failed',
    title: 'Verification removed',
    color: 'yellow',
    user: member.user,
    description: `${member} is no longer verified.`,
    fields: [{ icon: 'mod', name: 'By', value: `${by}`, inline: true }],
  });
  return null;
}

async function sendVerifyLink(interaction, { captchaPassed = false } = {}) {
  const token = createToken(interaction.guild.id, interaction.user.id, { captchaPassed });
  const url = verifyLink(token);
  const linkBtn = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setLabel('Open verification page').setURL(url).setStyle(ButtonStyle.Link),
  );
  return interaction.reply({
    content: `${emojis.e('lock')} Click the button below to verify — the link expires in 10 minutes.`,
    components: [linkBtn],
    flags: MessageFlags.Ephemeral,
  });
}

async function handleButton(interaction) {
  const cfg = store.get(interaction.guild.id);
  const member = interaction.member;

  if (cfg.verifiedRoleId && member.roles.cache.has(cfg.verifiedRoleId)) {
    return interaction.reply({ content: `${emojis.e('verified')} You're already verified!`, flags: MessageFlags.Ephemeral });
  }

  if (cfg.captcha) {
    const a = randInt(1, 20);
    const b = randInt(1, 20);
    const k = key(interaction);
    pendingCaptchas.set(k, { answer: a + b, expires: Date.now() + CAPTCHA_TTL_MS });
    const modal = new ModalBuilder().setCustomId(MODAL_ID).setTitle('Quick check');
    modal.addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId(ANSWER_ID)
          .setLabel(`What is ${a} + ${b}?`)
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(5),
      ),
    );
    return interaction.showModal(modal);
  }

  if (hasWebVerify()) return sendVerifyLink(interaction);

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const error = await grantVerified(member, { by: interaction.client.user, method: 'Button' });
  return interaction.editReply({ content: error ?? `${emojis.e('verified')} You're now verified! Welcome to **${interaction.guild.name}**.` });
}

async function handleModal(interaction) {
  const k = key(interaction);
  const pending = pendingCaptchas.get(k);
  pendingCaptchas.delete(k);

  if (!pending || pending.expires < Date.now()) {
    return interaction.reply({ content: `${emojis.e('clock')} That check expired. Click **Verify** again.`, flags: MessageFlags.Ephemeral });
  }

  const given = Number.parseInt(interaction.fields.getTextInputValue(ANSWER_ID).trim(), 10);
  if (given !== pending.answer) {
    const rec = store.updateMember(interaction.guild.id, interaction.user.id, (r) => {
      r.captchaFails = (r.captchaFails ?? 0) + 1;
    });
    const { user } = interaction;
    await log(interaction.guild, 'verification', {
      icon: 'failed',
      title: 'Failed verification',
      color: 'red',
      user,
      thumbnail: user.displayAvatarURL({ size: 128 }),
      fields: [
        { icon: 'info', name: 'Answered', value: `\`${interaction.fields.getTextInputValue(ANSWER_ID).slice(0, 10)}\` (correct: ${pending.answer})`, inline: true },
        { icon: 'history', name: 'Failed attempts', value: `${rec.captchaFails}`, inline: true },
        { icon: 'calendar', name: 'Account created', value: `${tsBoth(user.createdTimestamp)} · ${duration(Date.now() - user.createdTimestamp)} old` },
        { ...riskField(assess(user, rec)), icon: 'warning' },
      ],
    });
    return interaction.reply({ content: `${emojis.e('failed')} Wrong answer. Click **Verify** to try again.`, flags: MessageFlags.Ephemeral });
  }

  if (hasWebVerify()) return sendVerifyLink(interaction, { captchaPassed: true });

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const error = await grantVerified(interaction.member, { by: interaction.client.user, method: 'Captcha' });
  return interaction.editReply({ content: error ?? `${emojis.e('verified')} You're now verified! Welcome to **${interaction.guild.name}**.` });
}

function key(interaction) {
  return `${interaction.user.id}:${interaction.guild.id}`;
}

function randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

// Drop expired captchas now and then so the map doesn't grow forever.
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of pendingCaptchas) if (v.expires < now) pendingCaptchas.delete(k);
}, 60_000).unref();

module.exports = {
  BUTTON_ID,
  MODAL_ID,
  buildPanel,
  grantVerified,
  revokeVerified,
  handleButton,
  handleModal,
};
