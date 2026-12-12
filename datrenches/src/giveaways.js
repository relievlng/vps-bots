// Giveaways (main bot): /giveaway start posts a card with an Enter button. When time is up the bot picks random
// winners (only people still in the server), edits the card, announces the winners, DMs them and logs it.
// Optional entry requirements: a role, and/or a number of invites (from invite tracking). Survives restarts.
// /giveaway end (end early) • reroll (pick someone new) • cancel • list
import crypto from 'node:crypto';
import {
  ButtonStyle, ChannelType, InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder,
} from 'discord.js';
import { db, save } from './store.js';
import { e } from './emojis.js';
import { countFor } from './invites.js';
import { logCard, sendLog } from './logs.js';
import {
  bannerHash, bannerIsFile, brandName, btn, Card, Colors, linkBtn, notice, reply, v2,
} from './ui.js';
import {
  clean, dur, parseDuration, trunc, ts, userLine,
} from './util.js';

const G = () => db.giveaways;
const MIN_MS = 60_000;
const MAX_MS = 60 * 864e5;
const KEEP_ENDED_MS = 30 * 864e5; // ended giveaways can be rerolled for 30 days
let client = null;

const link = (g) => `https://discord.com/channels/${g.guildId}/${g.channelId}/${g.messageId}`;
const n = (count, word, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;
const mentions = (ids) => ids.map((id) => `<@${id}>`).join(', ');
const allWinners = (g) => [...g.winnerIds, ...(g.rerolls ?? []).flatMap((r) => r.ids)];

function requirements(g) {
  return [g.roleId ? `have <@&${g.roleId}>` : null, g.minInvites ? `have invited **${g.minInvites}+** people` : null].filter(Boolean).join(' and ');
}

/** The giveaway card: live (Enter button + countdown), ended (winners) or cancelled */
export function giveawayCard(g) {
  const over = g.ended || g.cancelled;
  const card = new Card(g.cancelled ? Colors.grape : over ? Colors.deep : Colors.magenta).banner();
  card.text([
    `## ${e('party')} ${g.cancelled ? 'GIVEAWAY CANCELLED' : over ? 'GIVEAWAY ENDED' : 'GIVEAWAY'}`,
    `### ${e('gift')} ${clean(g.prize)}`,
    g.description || null,
  ]);
  const lines = [];
  if (!over) {
    lines.push(`${e('clock')} **Ends:** ${ts(g.endsAt)} (${ts(g.endsAt, 'f')})`);
    lines.push(`${e('trophy')} **Winners:** ${g.winners}`);
  } else if (g.ended) {
    lines.push(`${e('trophy')} **${g.winnerIds.length === 1 ? 'Winner' : 'Winners'}:** ${g.winnerIds.length ? mentions(g.winnerIds) : '*nobody*'}`);
    const rerolled = (g.rerolls ?? []).flatMap((r) => r.ids);
    if (rerolled.length) lines.push(`${e('restart')} **Rerolled:** ${mentions(rerolled)}`);
    lines.push(`${e('clock')} **Ended** ${ts(g.endedAt ?? g.endsAt)}`);
  }
  lines.push(`${e('crown')} **Hosted by:** <@${g.hostId}>`);
  lines.push(`${e('users')} **Entries:** ${g.entries.length}`);
  if (!over && requirements(g)) lines.push(`${e('lock')} **To enter you must:** ${requirements(g)}`);
  card.sep().text(lines);
  if (!over) {
    card.buttons(btn('gw:enter', 'Enter giveaway', { style: ButtonStyle.Primary, emoji: 'party' }));
    if (g.ping) card.text(`-# ${g.ping === 'everyone' ? '@everyone' : `<@&${g.ping}>`}`);
  } else if (g.cancelled) {
    card.text(`-# Cancelled${g.cancelledBy ? ` by <@${g.cancelledBy}>` : ''} ${ts(g.endedAt ?? Date.now())}`);
  }
  return card;
}

const timers = new Map(); // messageId -> timer for the entry-count refresh
function refreshSoon(g, ms = 5000) {
  if (timers.has(g.messageId)) return;
  timers.set(g.messageId, setTimeout(() => {
    timers.delete(g.messageId);
    editCard(g).catch(() => null);
  }, ms));
}

// The card is edited every few seconds while people enter: the banner is only uploaded if the message lacks it
async function editCard(g) {
  const channel = await client?.channels.fetch(g.channelId).catch(() => null);
  if (!channel) return false;
  const banner = bannerIsFile() ? bannerHash() : null;
  const upload = !!banner && g.banner !== banner;
  try {
    await channel.messages.edit(g.messageId, v2(giveawayCard(g), { upload }));
    if (upload) {
      g.banner = banner;
      save();
    }
    return true;
  } catch {
    return false;
  }
}

/** Random winners (fair, crypto-random), skipping anyone who left the server or was picked before */
async function pickWinners(g, count, exclude = []) {
  const pool = g.entries.filter((id) => !exclude.includes(id));
  for (let i = pool.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const guild = client?.guilds.cache.get(g.guildId);
  const out = [];
  for (const id of pool) {
    if (out.length >= count) break;
    if (guild && !await guild.members.fetch(id).catch(() => null)) continue;
    out.push(id);
  }
  return out;
}

async function announce(g, ids, { reroll = false } = {}) {
  const channel = await client?.channels.fetch(g.channelId).catch(() => null);
  if (!channel) return;
  const card = new Card(Colors.magenta);
  if (ids.length) {
    card.text([
      `## ${e('party')} ${reroll ? 'New winner!' : 'Congratulations!'}`,
      `${mentions(ids)} won **${clean(g.prize)}**!`,
      `${e('ticket')} Open a ticket to claim your prize.`,
    ]);
  } else {
    card.text([
      `## ${e('party')} No ${reroll ? 'new ' : ''}winner`,
      `Nobody ${reroll ? 'else ' : ''}could win **${clean(g.prize)}**: ${g.entries.length ? 'everyone left who entered was already picked or has left the server.' : 'nobody entered.'}`,
    ]);
  }
  card.text(`-# ${n(g.entries.length, 'entry', 'entries')}`).buttons(linkBtn(link(g), 'Jump to giveaway', 'gift'));
  const payload = { ...v2(card), allowedMentions: { users: ids } };
  await channel.send({ ...payload, reply: { messageReference: g.messageId, failIfNotExists: false } })
    .catch(() => channel.send(payload).catch(() => null));
}

async function dmWinners(g, ids) {
  for (const id of ids) {
    const user = await client?.users.fetch(id).catch(() => null);
    await user?.send(v2(new Card(Colors.magenta).title('You won a giveaway!', 'party')
      .text(`You won **${clean(g.prize)}** in **${clean(brandName())}**. Open a ticket in the server to claim it.`)
      .buttons(linkBtn(link(g), 'See the giveaway', 'gift')))).catch(() => null);
  }
}

function logGiveaway(title, icon, g, lines) {
  return sendLog(client, 'giveaways', logCard('giveaways', title, icon).text([
    `${e('gift')} **Prize:** ${clean(g.prize)}`,
    ...lines,
    `${e('hash')} **Channel:** <#${g.channelId}> • ${e('users')} ${n(g.entries.length, 'entry', 'entries')}`,
  ]).buttons(linkBtn(link(g), 'Jump to giveaway'))); // no custom emoji: log webhooks may not be allowed to use it
}

/** End a giveaway now: pick the winners, update the card, announce, DM and log */
export async function endGiveaway(g, { by = null } = {}) {
  if (g.ended || g.cancelled) return null;
  Object.assign(g, { ended: true, endedAt: Date.now(), endedBy: by });
  save();
  g.winnerIds = await pickWinners(g, g.winners);
  save();
  await editCard(g);
  await announce(g, g.winnerIds);
  await dmWinners(g, g.winnerIds);
  await logGiveaway('Giveaway Ended', 'trophy', g, [
    `${e('trophy')} **${g.winnerIds.length === 1 ? 'Winner' : 'Winners'}:** ${g.winnerIds.length ? mentions(g.winnerIds) : '*nobody*'}`,
    by ? `${e('crown')} **Ended early by:** <@${by}>` : `${e('clock')} Time was up`,
  ]);
  return g.winnerIds;
}

/** Ends every giveaway whose time is up (runs every 10 seconds, and right after startup) */
export async function tick() {
  if (!client) return;
  for (const g of Object.values(G())) {
    if (!g.ended && !g.cancelled && g.endsAt <= Date.now()) await endGiveaway(g).catch((err) => console.warn(`[giveaways] ${err.message}`));
  }
  let pruned = false;
  for (const [id, g] of Object.entries(G())) {
    if ((g.ended || g.cancelled) && Date.now() - (g.endedAt ?? g.endsAt) > KEEP_ENDED_MS) {
      delete G()[id];
      pruned = true;
    }
  }
  if (pruned) save();
}

export function ready(c) {
  client = c;
  tick().catch(() => null);
  setInterval(() => tick().catch(() => null), 10_000);
}

// ── Commands ──────────────────────────────────────────────────
const giveawayOption = (o) => o.setName('giveaway').setDescription('Which giveaway (start typing the prize)').setRequired(true).setAutocomplete(true);

export const commands = [
  new SlashCommandBuilder()
    .setName('giveaway')
    .setDescription('Giveaways: start one, end it early, reroll a winner')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) => s.setName('start').setDescription('Start a giveaway')
      .addStringOption((o) => o.setName('prize').setDescription('What they win').setRequired(true).setMaxLength(120))
      .addStringOption((o) => o.setName('duration').setDescription('How long it runs: pick one, or type e.g. 30m, 2h, 1d').setRequired(true).setMaxLength(20).setAutocomplete(true))
      .addIntegerOption((o) => o.setName('winners').setDescription('How many winners (default 1)').setMinValue(1).setMaxValue(20))
      .addChannelOption((o) => o.setName('channel').setDescription('Where to post it (default: here)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
      .addStringOption((o) => o.setName('description').setDescription('Extra details shown under the prize').setMaxLength(500))
      .addRoleOption((o) => o.setName('required_role').setDescription('Only people with this role can enter'))
      .addIntegerOption((o) => o.setName('min_invites').setDescription('Only people who invited at least this many can enter').setMinValue(1).setMaxValue(1000))
      .addRoleOption((o) => o.setName('ping').setDescription('Role to ping when it starts (pick @everyone to ping everyone)')))
    .addSubcommand((s) => s.setName('end').setDescription('End a giveaway now and pick the winners').addStringOption(giveawayOption))
    .addSubcommand((s) => s.setName('reroll').setDescription('Pick a new winner (e.g. if someone didn\'t claim)').addStringOption(giveawayOption)
      .addIntegerOption((o) => o.setName('winners').setDescription('How many new winners (default 1)').setMinValue(1).setMaxValue(20)))
    .addSubcommand((s) => s.setName('cancel').setDescription('Cancel a giveaway (nobody wins)').addStringOption(giveawayOption))
    .addSubcommand((s) => s.setName('list').setDescription('Running giveaways')),
];

/** The giveaway an option points at: the autocomplete value (message ID), or a pasted message link / ID */
function findGiveaway(interaction) {
  const text = interaction.options.getString('giveaway', true);
  const id = /(\d{17,20})\D*$/.exec(text)?.[1] ?? text;
  const g = G()[id];
  return g && g.guildId === interaction.guildId ? g : null;
}

function when(g) {
  const ms = (g.ended || g.cancelled ? g.endedAt ?? g.endsAt : g.endsAt) - Date.now();
  if (g.cancelled) return 'cancelled';
  return ms > 0 ? `ends in ${dur(ms)}` : `ended ${dur(-ms)} ago`;
}

const DURATIONS = [['30 minutes', '30m'], ['1 hour', '1h'], ['3 hours', '3h'], ['6 hours', '6h'], ['12 hours', '12h'], ['1 day', '1d'],
  ['2 days', '2d'], ['3 days', '3d'], ['1 week', '7d'], ['2 weeks', '14d'], ['1 month', '30d']];

export const onAutocomplete = {
  giveaway: async (interaction) => {
    const focused = interaction.options.getFocused(true);
    if (focused.name === 'duration') {
      const q = String(focused.value ?? '').trim();
      const ms = q ? parseDuration(q) : 0;
      const typed = ms >= MIN_MS && ms <= MAX_MS && !DURATIONS.some(([, v]) => v === q) ? [{ name: `${dur(ms)} (${q})`, value: q }] : [];
      const list = DURATIONS.filter(([name, v]) => !q || ms || name.includes(q.toLowerCase()) || v.startsWith(q.toLowerCase()));
      return interaction.respond([...typed, ...list.map(([name, value]) => ({ name, value }))].slice(0, 25));
    }
    const sub = interaction.options.getSubcommand(false);
    const typed = String(focused.value ?? '').toLowerCase();
    const list = Object.values(G())
      .filter((g) => g.guildId === interaction.guildId && g.messageId)
      .filter((g) => (sub === 'reroll' ? g.ended : !g.ended && !g.cancelled))
      .filter((g) => g.prize.toLowerCase().includes(typed))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 25)
      .map((g) => ({ name: trunc(`${g.prize} — ${when(g)}`, 100), value: g.messageId }));
    return interaction.respond(list);
  },
};

export const onCommand = {
  'giveaway.start': async (interaction, c) => {
    client ??= c;
    const o = interaction.options;
    const ms = parseDuration(o.getString('duration', true));
    if (!ms || ms < MIN_MS || ms > MAX_MS) return reply(interaction, 'error', 'Check the duration', 'Use something like `30m`, `2h`, `1d12h` or `7d` (between 1 minute and 60 days).');
    const channel = o.getChannel('channel') ?? interaction.channel;
    if (!channel?.isTextBased?.()) return reply(interaction, 'error', 'Pick a text channel', 'Giveaways can only be posted in text channels.');
    const ping = o.getRole('ping');
    const g = {
      guildId: interaction.guildId,
      channelId: channel.id,
      messageId: null,
      prize: o.getString('prize', true).trim(),
      description: o.getString('description')?.trim() || null,
      winners: o.getInteger('winners') ?? 1,
      endsAt: Date.now() + ms,
      hostId: interaction.user.id,
      roleId: o.getRole('required_role')?.id ?? null,
      minInvites: o.getInteger('min_invites') ?? 0,
      ping: ping ? (ping.id === interaction.guildId ? 'everyone' : ping.id) : null,
      entries: [],
      winnerIds: [],
      ended: false,
      cancelled: false,
      createdAt: Date.now(),
    };
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    let msg;
    try {
      msg = await channel.send({
        ...v2(giveawayCard(g)),
        allowedMentions: g.ping === 'everyone' ? { parse: ['everyone'] } : { roles: g.ping ? [g.ping] : [] },
      });
    } catch (err) {
      return interaction.editReply(v2(notice('error', 'Couldn\'t post the giveaway', `Check that I can send messages in ${channel}.\n-# ${err.message}`)));
    }
    g.messageId = msg.id;
    g.banner = bannerIsFile() ? bannerHash() : null; // the message has this banner now
    G()[msg.id] = g;
    save();
    await logGiveaway('Giveaway Started', 'party', g, [
      `${e('trophy')} **Winners:** ${g.winners} • ${e('clock')} **Ends** ${ts(g.endsAt)} (${ts(g.endsAt, 'f')})`,
      `${e('crown')} **Host:** ${userLine(interaction.user)}`,
      requirements(g) ? `${e('lock')} **To enter:** ${requirements(g)}` : null,
    ]);
    return interaction.editReply(v2(notice('ok', 'Giveaway started', `**${clean(g.prize)}** in ${channel} • ${n(g.winners, 'winner')} • ends ${ts(g.endsAt)}`)));
  },

  'giveaway.end': async (interaction, c) => {
    client ??= c;
    const g = findGiveaway(interaction);
    if (!g) return reply(interaction, 'error', 'Giveaway not found', 'Pick one from the list while you type.');
    if (g.ended || g.cancelled) return reply(interaction, 'warn', 'Already over', 'That giveaway has already ended. Use `/giveaway reroll` to pick someone new.');
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const winners = await endGiveaway(g, { by: interaction.user.id });
    return interaction.editReply(v2(notice('ok', 'Giveaway ended', winners?.length ? `Winner${winners.length === 1 ? '' : 's'}: ${mentions(winners)}` : 'Nobody could win: no entries.')));
  },

  'giveaway.reroll': async (interaction, c) => {
    client ??= c;
    const g = findGiveaway(interaction);
    if (!g) return reply(interaction, 'error', 'Giveaway not found', 'Pick one from the list while you type.');
    if (!g.ended) return reply(interaction, 'warn', 'Not ended yet', g.cancelled ? 'That giveaway was cancelled.' : 'End it first with `/giveaway end`.');
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const ids = await pickWinners(g, interaction.options.getInteger('winners') ?? 1, allWinners(g));
    (g.rerolls ??= []).push({ at: Date.now(), ids, by: interaction.user.id });
    save();
    await editCard(g);
    await announce(g, ids, { reroll: true });
    await dmWinners(g, ids);
    await logGiveaway('Giveaway Rerolled', 'restart', g, [
      `${e('trophy')} **New ${ids.length === 1 ? 'winner' : 'winners'}:** ${ids.length ? mentions(ids) : '*nobody left to pick*'}`,
      `${e('crown')} **By:** ${userLine(interaction.user)}`,
    ]);
    return interaction.editReply(v2(notice(ids.length ? 'ok' : 'warn', 'Rerolled', ids.length ? `New winner${ids.length === 1 ? '' : 's'}: ${mentions(ids)}` : 'Everyone who entered has already won or left the server.')));
  },

  'giveaway.cancel': async (interaction, c) => {
    client ??= c;
    const g = findGiveaway(interaction);
    if (!g) return reply(interaction, 'error', 'Giveaway not found', 'Pick one from the list while you type.');
    if (g.ended || g.cancelled) return reply(interaction, 'warn', 'Already over', 'That giveaway has already ended.');
    Object.assign(g, { cancelled: true, cancelledBy: interaction.user.id, endedAt: Date.now() });
    save();
    await editCard(g);
    await logGiveaway('Giveaway Cancelled', 'cross', g, [`${e('crown')} **By:** ${userLine(interaction.user)}`]);
    return reply(interaction, 'ok', 'Giveaway cancelled', `**${clean(g.prize)}**: nobody wins. The card now says it was cancelled.`);
  },

  'giveaway.list': (interaction) => {
    const live = Object.values(G()).filter((g) => g.guildId === interaction.guildId && !g.ended && !g.cancelled).sort((a, b) => a.endsAt - b.endsAt);
    const card = new Card(Colors.magenta).title('Giveaways', 'party', `${n(live.length, 'giveaway')} running`).sep()
      .text(live.length
        ? live.slice(0, 15).map((g) => `${e('gift')} [${clean(trunc(g.prize, 60))}](${link(g)}) — ends ${ts(g.endsAt)} • ${n(g.entries.length, 'entry', 'entries')}`).join('\n')
        : 'No giveaways running. Start one with `/giveaway start`.');
    return interaction.reply(v2(card, { ephemeral: true }));
  },
};

export const onComponent = {
  gw: async (interaction, c, [what, id]) => {
    client ??= c;
    if (what === 'leave') {
      const g = G()[id];
      if (g && !g.ended && !g.cancelled) {
        g.entries = g.entries.filter((u) => u !== interaction.user.id);
        save();
        refreshSoon(g);
      }
      return interaction.update(v2(notice('ok', 'You left the giveaway', g ? `You're no longer entered for **${clean(g.prize)}**.` : 'Done.')));
    }
    const g = G()[interaction.message.id];
    if (!g || g.ended || g.cancelled) return reply(interaction, 'warn', 'This giveaway is over', 'Keep an eye out for the next one!');
    if (g.entries.includes(interaction.user.id)) {
      return interaction.reply(v2(new Card(Colors.light).title('You\'re already in!', 'party')
        .text(`Winners are picked ${ts(g.endsAt)}. Good luck!`)
        .buttons(btn(`gw:leave:${g.messageId}`, 'Leave giveaway', { emoji: 'leave' })), { ephemeral: true }));
    }
    const roles = interaction.member?.roles?.cache ?? new Set(interaction.member?.roles ?? []);
    if (g.roleId && !roles.has(g.roleId)) return reply(interaction, 'error', 'You can\'t enter yet', `You need the <@&${g.roleId}> role to enter this giveaway.`);
    if (g.minInvites) {
      const have = countFor(interaction.user.id).total;
      if (have < g.minInvites) return reply(interaction, 'error', 'You can\'t enter yet', `You need to have invited **${g.minInvites}** people. You're at **${have}** (check with \`/invites user\`).`);
    }
    g.entries.push(interaction.user.id);
    save();
    refreshSoon(g);
    return interaction.reply(v2(new Card(Colors.light).title('You\'re in!', 'party')
      .text(`You entered the giveaway for **${clean(g.prize)}**. Winners are picked ${ts(g.endsAt)}. Good luck!`), { ephemeral: true }));
  },
};
