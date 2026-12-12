// Sticky messages (main bot): a message pinned to the BOTTOM of a channel. Whenever people talk, the bot waits for
// a quiet moment (4s, or at most 20s in a busy channel), deletes its old copy and posts it again at the bottom.
// /sticky set opens a form (so you can write several lines), /sticky remove, /sticky list.
import {
  ChannelType, Events, InteractionContextType, LabelBuilder, ModalBuilder, PermissionFlagsBits, SlashCommandBuilder,
  TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { db, save } from './store.js';
import { e } from './emojis.js';
import { logCard, sendLog } from './logs.js';
import {
  Card, Colors, reply, v2,
} from './ui.js';
import { clean, quote, trunc, ts, userLine } from './util.js';

const S = () => db.sticky;
const QUIET_MS = 4000; // repost once the channel has been quiet this long…
const MAX_WAIT_MS = 20_000; // …but never wait longer than this in a busy channel
let client = null;
const timers = new Map(); // channelId -> { timer, first }
const posting = new Set(); // channels the bot is reposting in right now
const ownDeletes = new Set(); // old sticky copies the bot deleted itself

export function stickyCard(s) {
  return new Card(Colors.primary).text([`### ${e('pushpin')} ${s.title ? clean(s.title) : 'Pinned message'}`, s.text]);
}

function schedule(channelId, wait = QUIET_MS) {
  const t = timers.get(channelId);
  if (t) clearTimeout(t.timer);
  const first = t?.first ?? Date.now();
  const delay = Math.max(0, Math.min(wait, first + MAX_WAIT_MS - Date.now()));
  timers.set(channelId, {
    first,
    timer: setTimeout(() => {
      timers.delete(channelId);
      repost(channelId).catch((err) => console.warn(`[sticky] ${err.message}`));
    }, delay),
  });
}

/** Put the sticky at the bottom again (force: even if it's already the last message, e.g. after editing it) */
export async function repost(channelId, { force = false } = {}) {
  const s = S()[channelId];
  if (!s || !client) return;
  const channel = await client.channels.fetch(channelId).catch((err) => (err?.code === 10003 ? 'gone' : null));
  if (channel === 'gone') {
    delete S()[channelId];
    save();
    return;
  }
  if (!channel?.isTextBased?.()) return;
  if (!force && s.messageId && channel.lastMessageId === s.messageId) return; // already at the bottom
  posting.add(channelId);
  try {
    if (s.messageId) {
      ownDeletes.add(s.messageId);
      await channel.messages.delete(s.messageId).catch(() => null);
    }
    const msg = await channel.send(v2(stickyCard(s)));
    s.messageId = msg.id;
    save();
  } finally {
    posting.delete(channelId);
  }
}

export function register(c) {
  client = c;
  c.on(Events.MessageCreate, (msg) => {
    const s = msg.guildId && S()[msg.channelId];
    if (!s || msg.id === s.messageId) return;
    if (msg.author?.id === c.user?.id && posting.has(msg.channelId)) return; // the repost itself
    schedule(msg.channelId);
  });
  c.on(Events.MessageDelete, (msg) => {
    if (ownDeletes.delete(msg.id)) return;
    const s = S()[msg.channelId];
    if (s && msg.id === s.messageId) {
      s.messageId = null; // someone deleted the sticky: put it back
      save();
      schedule(msg.channelId, 2000);
    }
  });
  c.on(Events.ChannelDelete, (channel) => {
    if (!S()[channel.id]) return;
    delete S()[channel.id];
    save();
  });
}

/** After a restart: channels that got new messages while the bot was offline get their sticky back at the bottom */
export function ready(c) {
  client = c;
  for (const [channelId, s] of Object.entries(S())) {
    const channel = c.channels.cache?.get(channelId);
    if (channel?.lastMessageId && channel.lastMessageId !== s.messageId) schedule(channelId, 3000);
  }
}

function stickyForm(channelId, current) {
  const title = new TextInputBuilder().setCustomId('title').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(80)
    .setPlaceholder('e.g. Read before posting');
  const text = new TextInputBuilder().setCustomId('text').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(2000)
    .setPlaceholder('This stays at the bottom of the channel…');
  if (current?.title) title.setValue(current.title);
  if (current?.text) text.setValue(current.text);
  return new ModalBuilder().setCustomId(`sticky:save:${channelId}`).setTitle('Sticky message').addLabelComponents(
    new LabelBuilder().setLabel('Title (optional)').setTextInputComponent(title),
    new LabelBuilder().setLabel('Message').setDescription('Discord formatting works: **bold**, lists, links, #channels').setTextInputComponent(text),
  );
}

const channelOption = (what) => (o) => o.setName('channel').setDescription(`${what} (default: this channel)`)
  .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice);

export const commands = [
  new SlashCommandBuilder()
    .setName('sticky')
    .setDescription('Keep a message pinned to the bottom of a channel')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) => s.setName('set').setDescription('Set (or edit) the sticky message of a channel').addChannelOption(channelOption('Which channel')))
    .addSubcommand((s) => s.setName('remove').setDescription('Remove the sticky message from a channel').addChannelOption(channelOption('Which channel')))
    .addSubcommand((s) => s.setName('list').setDescription('Every channel with a sticky message')),
];

export const onCommand = {
  'sticky.set': (interaction) => {
    const channel = interaction.options.getChannel('channel') ?? interaction.channel;
    if (!channel?.isTextBased?.()) return reply(interaction, 'error', 'Pick a text channel', 'Sticky messages only work in channels people can type in.');
    return interaction.showModal(stickyForm(channel.id, S()[channel.id]));
  },
  'sticky.remove': async (interaction, c) => {
    client ??= c;
    const channel = interaction.options.getChannel('channel') ?? interaction.channel;
    const s = S()[channel.id];
    if (!s) return reply(interaction, 'warn', 'No sticky message there', `${channel} doesn't have one.`);
    delete S()[channel.id];
    save();
    const t = timers.get(channel.id);
    if (t) clearTimeout(t.timer);
    timers.delete(channel.id);
    if (s.messageId) {
      ownDeletes.add(s.messageId);
      const ch = await c.channels.fetch(channel.id).catch(() => null);
      await ch?.messages.delete(s.messageId).catch(() => null);
    }
    await sendLog(c, 'bot_settings', logCard('bot_settings', 'Sticky Message Removed', 'pushpin').text([
      `${e('hash')} **Channel:** ${channel}`, `${e('crown')} **By:** ${userLine(interaction.user)}`,
    ]));
    return reply(interaction, 'ok', 'Sticky message removed', `${channel} no longer has a sticky message.`);
  },
  'sticky.list': (interaction) => {
    const list = Object.entries(S()).filter(([id]) => interaction.guild.channels.cache.has(id));
    return interaction.reply(v2(new Card(Colors.primary).title('Sticky Messages', 'pushpin', `${list.length} channel${list.length === 1 ? '' : 's'}`).sep()
      .text(list.length
        ? list.map(([id, s]) => `${e('hash')} <#${id}> — **${clean(trunc(s.title ?? s.text.split('\n')[0], 60))}**\n-# set by <@${s.by}> ${ts(s.at)}`).join('\n')
        : 'No sticky messages yet. Add one with `/sticky set`.'), { ephemeral: true }));
  },
};

export const onComponent = {
  sticky: async (interaction, c, [what, channelId]) => {
    if (what !== 'save') return;
    client ??= c;
    const title = interaction.fields.getTextInputValue('title')?.trim() || null;
    const text = interaction.fields.getTextInputValue('text')?.trim();
    if (!text) return reply(interaction, 'error', 'Empty message', 'Write something for the sticky message.');
    const channel = await c.channels.fetch(channelId).catch(() => null);
    if (!channel) return reply(interaction, 'error', 'Channel not found', 'That channel was deleted.');
    const old = S()[channelId];
    S()[channelId] = { title, text, messageId: old?.messageId ?? null, by: interaction.user.id, at: Date.now() };
    save();
    try {
      await repost(channelId, { force: true });
    } catch (err) {
      return reply(interaction, 'error', 'Couldn\'t post it', `Check that I can send messages in ${channel}.\n-# ${err.message}`);
    }
    await sendLog(c, 'bot_settings', logCard('bot_settings', old ? 'Sticky Message Edited' : 'Sticky Message Set', 'pushpin').text([
      `${e('hash')} **Channel:** ${channel}`, `${e('crown')} **By:** ${userLine(interaction.user)}`,
    ]).sep().text(`${title ? `**${clean(title)}**\n` : ''}${quote(text, 1500)}`));
    return reply(interaction, 'ok', old ? 'Sticky message updated' : 'Sticky message set', `It now stays at the bottom of ${channel}.`);
  },
};
