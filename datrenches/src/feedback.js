// Ticket feedback (main bot): when a ticket is closed, the member gets a DM asking "How did we do?" with 1–5 star
// buttons. A star opens a short form for an optional comment. The feedback is posted in your feedback channel
// (/setup feedback) and in the staff Discord's ⭐》ticket-feedback log, crediting the staff member who handled the
// ticket together with their average rating. Each ticket can be rated once, for 7 days, only by its owner.
import {
  ChannelType, LabelBuilder, ModalBuilder, PermissionFlagsBits, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { db, save } from './store.js';
import { e } from './emojis.js';
import { logCard, sendLog } from './logs.js';
import {
  btn, Card, Colors, notice, reply, v2,
} from './ui.js';
import {
  avatar, clean, dur, trunc, ts,
} from './util.js';

const F = () => db.feedback;
const RATE_FOR_MS = 7 * 864e5; // members can rate for a week after their ticket closed
const KEEP = 2000; // newest ratings kept (for the staff averages)
let client = null;

/** ★★★★☆ in purple */
export const stars = (n) => `${e('star').repeat(n)}${e('starempty').repeat(5 - n)}`;
const colorFor = (n) => (n >= 4 ? Colors.light : n === 3 ? Colors.orchid : Colors.magenta);
const quoted = (text) => clean(trunc(text, 1000)).split('\n').map((l) => `> ${l}`).join('\n');

/** A staff member's average rating: { avg, count } */
export function staffAverage(staffId) {
  const list = F().entries.filter((f) => f.staffId === staffId);
  return { count: list.length, avg: list.length ? list.reduce((sum, f) => sum + f.rating, 0) / list.length : 0 };
}

function prune() {
  let changed = false;
  for (const [key, p] of Object.entries(F().pending)) {
    if (p.expires < Date.now()) {
      delete F().pending[key];
      changed = true;
    }
  }
  if (changed) save();
}

function promptCard(p) {
  return new Card(Colors.primary)
    .title('How did we do?', 'star', p.ticketName)
    .text([
      'Rate the help you got on your ticket. It takes five seconds and helps our staff get better.',
      p.staffName ? `-# Handled by **${clean(p.staffName)}**` : null,
    ])
    .buttons([1, 2, 3, 4, 5].map((n) => btn(`tfb:rate:${p.key}:${n}`, String(n), { emoji: 'star' })))
    .text(`-# 1 = bad • 5 = great • you can rate until ${ts(p.expires, 'D')}`);
}

/** When a ticket closes: DM its owner the rating buttons (returns false if their DMs are closed or feedback is off) */
export async function askForFeedback(c, {
  user, guildId, number, ticketName, type, staffId = null, staffName = null, openedAt,
}) {
  client ??= c;
  if (F().enabled === false || !user) return false;
  prune();
  const p = {
    key: String(number), userId: user.id, guildId, number, ticketName, type, staffId, staffName, openedAt, closedAt: Date.now(), expires: Date.now() + RATE_FOR_MS,
  };
  try {
    await user.send(v2(promptCard(p)));
  } catch {
    return false;
  }
  F().pending[p.key] = p;
  save();
  return true;
}

function commentForm(p, rating) {
  return new ModalBuilder()
    .setCustomId(`tfb:send:${p.key}:${rating}`)
    .setTitle(trunc(`${'★'.repeat(rating)}${'☆'.repeat(5 - rating)}  ${p.ticketName}`, 45))
    .addLabelComponents(new LabelBuilder()
      .setLabel('Anything to add? (optional)')
      .setDescription(`You picked ${rating} out of 5 stars. Your comment goes to the staff team.`)
      .setTextInputComponent(new TextInputBuilder().setCustomId('comment').setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(1000)
        .setPlaceholder(rating >= 4 ? 'What went well?' : 'What could we have done better?')));
}

/** The feedback as staff see it (the channel card and the staff log share these lines) */
function fill(card, user, f) {
  const avg = f.staffId ? staffAverage(f.staffId) : null;
  return card
    .section([
      `### ${stars(f.rating)}  ${f.rating}/5`,
      f.comment ? quoted(f.comment) : '-# No comment left',
    ], { thumbnail: avatar(user) })
    .sep()
    .text([
      `${e('staff')} **From:** <@${f.userId}>${user?.username ? ` \`${user.username}\`` : ''}`,
      `${e('ticket')} **Ticket:** ${clean(f.ticketName)} • open for ${dur(f.openFor)}`,
      f.staffId
        ? `${e('crown')} **Handled by:** <@${f.staffId}>${avg.count ? ` • ${e('star')} **${avg.avg.toFixed(1)}** average from ${avg.count} rating${avg.count === 1 ? '' : 's'}` : ''}`
        : `${e('crown')} **Handled by:** *nobody claimed it*`,
    ]);
}

export const feedbackCard = (user, f) => fill(new Card(colorFor(f.rating)).title('Ticket Feedback', 'star'), user, f);

async function post(user, f) {
  const channelId = F().channelId;
  if (channelId) {
    const channel = await client?.channels.fetch(channelId).catch(() => null);
    if (channel?.isTextBased?.()) await channel.send(v2(feedbackCard(user, f))).catch((err) => console.warn(`[feedback] Could not post in #${channel.name}: ${err.message}`));
  }
  await sendLog(client, 'feedback', fill(logCard('feedback', `Ticket Feedback • ${f.rating}/5`, 'star', colorFor(f.rating)), user, f));
}

async function submit(interaction, p, rating) {
  const comment = interaction.fields.getTextInputValue('comment')?.trim() || null;
  delete F().pending[p.key];
  const f = {
    number: p.number, type: p.type, ticketName: p.ticketName, userId: p.userId, staffId: p.staffId, staffName: p.staffName,
    rating, comment, at: Date.now(), openFor: p.closedAt - p.openedAt,
  };
  F().entries.push(f);
  if (F().entries.length > KEEP) F().entries.splice(0, F().entries.length - KEEP);
  save();
  const thanks = new Card(colorFor(rating)).title('Thanks for your feedback!', 'heart', p.ticketName)
    .text([`${stars(rating)}  **${rating}/5**`, comment ? quoted(comment) : null]);
  // the DM with the star buttons turns into the thank-you (so it can't be rated twice)
  await (interaction.isFromMessage?.() ? interaction.update(v2(thanks)) : interaction.reply(v2(thanks)));
  await post(interaction.user, f);
}

export const onComponent = {
  tfb: async (interaction, c, [what, key, n]) => {
    client ??= c;
    const p = F().pending[key];
    const rating = Math.max(1, Math.min(5, Math.round(Number(n)) || 1));
    if (!p || p.expires < Date.now()) {
      const closed = notice('info', 'Rating closed', 'This ticket was already rated, or the week to rate it is over. Thanks anyway!');
      return interaction.isButton?.() ? interaction.update(v2(closed)) : interaction.reply(v2(closed, { ephemeral: true }));
    }
    if (p.userId !== interaction.user.id) return reply(interaction, 'error', 'Not your ticket', 'Only the person who opened the ticket can rate it.');
    if (what === 'rate') return interaction.showModal(commentForm(p, rating));
    if (what === 'send') return submit(interaction, p, rating);
    return null;
  },
};

export function ready(c) {
  client = c;
  prune();
}

// /setup feedback is part of the /setup command (see setup.js)
export const setupFeedbackOptions = (s) => s.setName('feedback').setDescription('Where members\' ticket ratings are posted')
  .addChannelOption((o) => o.setName('channel').setDescription('Channel for the feedback (staff-only, or public to show off reviews)').setRequired(true)
    .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
  .addBooleanOption((o) => o.setName('enabled').setDescription('False stops asking members for feedback'));

export const onCommand = {
  'setup.feedback': async (interaction, c) => {
    client ??= c;
    const channel = interaction.options.getChannel('channel', true);
    if (interaction.options.getBoolean('enabled') === false) {
      F().enabled = false;
      save();
      return reply(interaction, 'ok', 'Ticket feedback off', 'Members won\'t be asked to rate their tickets. Run `/setup feedback` again to turn it back on.');
    }
    const me = interaction.guild.members.me;
    if (me && channel.permissionsFor?.(me) && !channel.permissionsFor(me).has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
      return reply(interaction, 'error', 'I can\'t post there', `Let me see and send messages in ${channel} first.`);
    }
    Object.assign(F(), { enabled: true, channelId: channel.id });
    save();
    const example = feedbackCard(interaction.user, {
      rating: 5, comment: 'Quick and friendly, sorted my issue in minutes!', userId: interaction.user.id, ticketName: 'General Support #0001',
      openFor: 25 * 60_000, staffId: interaction.user.id,
    });
    return interaction.reply(v2([notice('ok', 'Ticket feedback on', [
      `${e('star')} When a ticket closes, its owner gets a DM to rate it from 1 to 5 stars, with an optional comment.`,
      `${e('hash')} The feedback is posted in ${channel}, and in the staff Discord's ticket-feedback log.`,
      '-# Here\'s what it looks like:',
    ].join('\n')), example], { ephemeral: true }));
  },
};
