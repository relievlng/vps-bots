// Server restarts (main bot):
//  • Announcements: when txAdmin warns that a scheduled restart is coming (or staff use /server restart, or restart
//    from txAdmin), the bot posts a "Server Restart" countdown in your restart channel (/setup restarts; default:
//    the status panel's channel). Every later warning posts a fresh countdown and removes the one before, so the
//    channel counts down without filling up: countdown → "Restarting now…" → "The city is back up!" with the Connect
//    button, which stays until the next restart starts. A role can be pinged when the countdown starts.
//  • /server restart: a countdown in the in-game chat, then everyone is kicked with a friendly message and the
//    server shuts down; txAdmin starts it again by itself. /server cancel-restart stops the countdown.
//    Needs the datrenches_bridge resource (v3.1+) and a server run by txAdmin. The /server command is in server.js.
import { ChannelType, MessageFlags } from 'discord.js';
import { config } from './config.js';
import { db, save } from './store.js';
import { e } from './emojis.js';
import { bridgeCommand } from './fivem.js';
import { logCard, sendLog } from './logs.js';
import { onTxRestart, onTxRestartSkipped, serverEvents } from './status.js';
import {
  Card, Colors, linkBtn, notice, reply, v2,
} from './ui.js';
import {
  clean, dur, ts, userLine,
} from './util.js';

const R = () => db.restarts;
let client = null;
let queue = Promise.resolve(); // one update at a time, so a restart never gets two cards
const run = (fn) => {
  queue = queue.then(fn).catch((err) => console.warn(`[restart] ${err.message}`));
  return queue;
};
/** Where restart announcements go: /setup restarts, or the status panel's channel. null = off. */
export const restartChannelId = () => (R().enabled === false ? null : R().channelId ?? db.status.channelId ?? null);

/** ping: the first countdown of a restart, which mentions the ping role */
export function restartCard(n, { ping = false } = {}) {
  const color = n.state === 'done' ? Colors.light : n.state === 'cancelled' ? Colors.grape : Colors.orchid;
  const card = new Card(color);
  switch (n.state) {
    case 'scheduled':
      card.text([`## ${e('restart')} Server Restart`, `The city restarts **${ts(n.at)}** (at ${ts(n.at, 't')}).`, n.reason ? `> ${clean(n.reason)}` : null])
        .sep()
        .text([`${e('stop')} Finish what you're doing and get somewhere safe.`, `${e('clock')} It's usually back within a couple of minutes. You'll see it here when it is.`]);
      break;
    case 'restarting':
      card.text([`## ${e('restart')} Restarting now…`, 'The server is restarting. It\'ll be back in a minute or two, and you\'ll see it here as soon as it\'s up.', n.reason ? `> ${clean(n.reason)}` : null]);
      break;
    case 'slow':
      card.text([`## ${e('offline')} Still restarting`, `The restart is taking longer than usual (down since ${ts(n.downAt ?? n.at)}). You'll see it here as soon as the server is back.`]);
      break;
    case 'done':
      card.text([
        `## ${e('online')} The city is back up!`,
        `Restart finished ${ts(n.doneAt)}${n.downFor ? ` • took ${dur(n.downFor)}` : ''}. Hop back in!`,
        config.fivem.joinCode ? `\`F8 connect ${config.fivem.joinCode}\`` : null,
      ]);
      if (config.fivem.joinCode) card.buttons(linkBtn(`https://cfx.re/join/${config.fivem.joinCode}`, 'Connect', 'gamepad'));
      break;
    case 'cancelled':
      card.text([`## ${e('check')} Restart cancelled`, `The restart planned for ${ts(n.at, 't')} was cancelled${n.cancelledBy ? ` by **${clean(n.cancelledBy)}**` : ''}. Carry on!`]);
      break;
    default:
      break;
  }
  const from = n.source === 'discord' ? `${e('crown')} Restart requested by **${clean(n.by ?? 'staff')}**`
    : n.source === 'txadmin-manual' ? `${e('tx')} Restarted from txAdmin${n.by ? ` by **${clean(n.by)}**` : ''}`
      : `${e('tx')} Scheduled restart`;
  card.text(`-# ${from}`);
  if (ping && n.roleId && n.state === 'scheduled') card.text(`<@&${n.roleId}>`);
  return card;
}

// The restart channel (/setup restarts) was deleted: forget it, so restarts go to the status panel's channel again.
// Without this every announcement went nowhere, silently.
function forgetChannel(id) {
  if (!id || R().channelId !== id) return;
  R().channelId = null;
  save();
  console.warn('[restart] The restart announcement channel was deleted, so restarts are announced in the status panel\'s channel now. Pick another with /setup restarts.');
}

// Every step is a new message, so it shows up as new in the channel, and the one before it is removed: the channel
// counts down to the restart without filling up.
async function write(n, { ping = false } = {}) {
  if (!client || !n.channelId) return;
  let channel = await client.channels.fetch(n.channelId).catch((err) => {
    if (err?.code === 10003) forgetChannel(n.channelId); // Unknown Channel
    return null;
  });
  const fallback = restartChannelId();
  if (!channel && fallback && fallback !== n.channelId) { // its channel is gone: carry on in the fallback
    channel = await client.channels.fetch(fallback).catch(() => null);
    if (channel) Object.assign(n, { channelId: channel.id, messageId: null });
  }
  if (!channel?.isTextBased?.()) return;
  const msg = await channel.send({ ...v2(restartCard(n, { ping })), allowedMentions: { roles: ping && n.roleId ? [n.roleId] : [] } }).catch(() => null);
  if (!msg) return; // couldn't post: the one before stays up
  const before = n.messageId;
  n.messageId = msg.id;
  save();
  if (before && before !== msg.id) await channel.messages.delete(before).catch(() => null);
}

async function removeCard({ channelId, messageId }) {
  if (!client || !channelId || !messageId) return;
  const channel = await client.channels.fetch(channelId).catch(() => null);
  await channel?.messages?.delete(messageId).catch(() => null);
}

// A restart's final card ("back up" or "cancelled") stays until the next restart starts, so the channel only shows
// the latest restart.
function keepLast(n) {
  if (!n?.messageId) return;
  R().last = { channelId: n.channelId, messageId: n.messageId };
  save();
}

async function dropLast() {
  const last = R().last;
  if (!last) return;
  R().last = null;
  save();
  await removeCard(last);
}

// /server restart: the resource warns in the game chat at these marks (seconds left) but doesn't tell the bot, so
// the bot posts its countdown at the same whole minutes. txAdmin's restarts follow txAdmin's own warnings instead.
const DISCORD_MARKS = [600, 300, 240, 180, 120, 60];
let markTimer = null;

function stopMarks() {
  clearTimeout(markTimer);
  markTimer = null;
}

function armMarks() {
  stopMarks();
  const n = R().current;
  if (n?.state !== 'scheduled' || n.source !== 'discord') return;
  const left = n.at - Date.now();
  const mark = DISCORD_MARKS.find((s) => s * 1000 < left - 1000); // the next one, not the one just posted
  if (mark == null) return;
  markTimer = setTimeout(() => run(async () => {
    if (R().current !== n || n.state !== 'scheduled') return;
    await write(n);
    armMarks();
  }), left - mark * 1000);
  markTimer.unref?.();
}

function finish(state, extra = {}) {
  const n = R().current;
  if (!n) return null;
  Object.assign(n, { state, ...extra });
  R().current = ['done', 'cancelled'].includes(state) ? null : n;
  save();
  return n;
}

async function onScheduled({ at, source = 'txadmin', reason = null, by = null }) {
  const cur = R().current;
  if (cur?.state === 'restarting') return; // already going down
  if (cur?.state === 'scheduled' && Math.abs(cur.at - at) < 5 * 60_000) { // the same restart, a later warning
    Object.assign(cur, { at, reason: reason ?? cur.reason, by: by ?? cur.by, source: source === 'discord' ? 'discord' : cur.source });
    save();
    await write(cur);
    return armMarks();
  }
  const channelId = restartChannelId();
  if (!channelId) return;
  if (cur) await removeCard(cur); // a different restart took its place
  await dropLast();
  const n = { state: 'scheduled', at, reason, by, source, channelId, messageId: null, roleId: R().roleId ?? null, createdAt: Date.now() };
  R().current = n;
  save();
  await write(n, { ping: true });
  return armMarks();
}

async function onShuttingDown({ by = null, at = Date.now(), reason = null, source = null }) {
  let n = R().current;
  if (!n) {
    const channelId = restartChannelId();
    if (!channelId) return;
    await dropLast();
    n = { at, reason, by, source: source ?? 'txadmin-manual', channelId, messageId: null, roleId: null, createdAt: Date.now() };
    R().current = n;
  }
  stopMarks();
  Object.assign(n, { state: 'restarting', downAt: Date.now(), reason: n.reason ?? reason, by: n.by ?? by });
  save();
  return write(n);
}

async function onSkipped({ by = null }) {
  if (R().current?.state !== 'scheduled') return;
  stopMarks();
  const n = finish('cancelled', { cancelledBy: by });
  await write(n);
  keepLast(n);
}

async function onOnline({ downFor = null }) {
  const cur = R().current;
  if (!cur) return;
  if (cur.state === 'scheduled' && Date.now() < cur.at - 60_000) return; // a blip before the restart: still counting down
  stopMarks();
  const n = finish('done', { doneAt: Date.now(), downFor: downFor ?? (cur.downAt ? Date.now() - cur.downAt : null) });
  await write(n);
  keepLast(n);
}

async function onOffline() {
  const cur = R().current;
  // the bridge didn't tell us, but the server went down right when the restart was due
  if (cur?.state === 'scheduled' && Date.now() >= cur.at - 2 * 60_000) return onShuttingDown({});
  return null;
}

function checkSlow() {
  const cur = R().current;
  if (cur?.state === 'restarting' && Date.now() - (cur.downAt ?? cur.at) > 15 * 60_000) {
    cur.state = 'slow';
    save();
    run(() => write(cur));
  } else if (cur?.state === 'scheduled' && Date.now() > cur.at + 30 * 60_000) {
    R().current = null; // it never happened (e.g. skipped in txAdmin while the bridge was off)
    save();
  }
}

export function register(c) {
  client = c;
  serverEvents.on('restartScheduled', (d) => run(() => onScheduled(d)));
  serverEvents.on('shuttingDown', (d) => run(() => onShuttingDown(d)));
  serverEvents.on('restartSkipped', (d) => run(() => onSkipped(d)));
  serverEvents.on('online', (d) => run(() => onOnline(d)));
  serverEvents.on('offline', () => run(() => onOffline()));
  setInterval(checkSlow, 60_000).unref?.();
}

export async function ready(c) {
  client = c;
  const id = R().channelId;
  if (id) await c.channels.fetch(id).catch((err) => (err?.code === 10003 ? forgetChannel(id) : null));
  armMarks(); // a /server restart countdown that was running when the bot restarted
}

/** For the tests: wait until every queued announcement update is written */
export const settled = () => queue;

// ── Commands ──────────────────────────────────────────────────
export const setupRestartOptions = (s) => s.setName('restarts').setDescription('Channel that counts down to every server restart (default: the status panel\'s channel)')
  .addChannelOption((o) => o.setName('channel').setDescription('Channel for the restart countdowns').setRequired(true).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
  .addRoleOption((o) => o.setName('ping_role').setDescription('Role to ping when a restart countdown starts'))
  .addBooleanOption((o) => o.setName('enabled').setDescription('False turns restart announcements off'));

/** /server restart and /server cancel-restart */
export const serverRestartOptions = (s) => s.setName('restart').setDescription('Restart the FiveM server after a countdown in-game')
  .addIntegerOption((o) => o.setName('minutes').setDescription('Countdown before the restart (default 5, 0 = right away)').setMinValue(0).setMaxValue(60))
  .addStringOption((o) => o.setName('reason').setDescription('Shown in-game and in Discord, e.g. "New cars added"').setMaxLength(150));
export const serverCancelOptions = (s) => s.setName('cancel-restart').setDescription('Stop a restart countdown');

const bridgeError = (err) => (/unknown action/i.test(err.message)
  ? 'Update the **datrenches_bridge** resource on your FiveM server: restarts need version 3.1 or newer.'
  : err.message);

export const onCommand = {
  'server.restart': async (interaction, c) => {
    client ??= c;
    const minutes = interaction.options.getInteger('minutes') ?? 5;
    const reason = interaction.options.getString('reason')?.trim() || null;
    const by = interaction.member?.displayName ?? interaction.user.username;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      await bridgeCommand('restart', { seconds: minutes * 60, reason: reason ?? '', by });
    } catch (err) {
      return interaction.editReply(v2(err.card ?? notice('error', 'Couldn\'t restart the server', bridgeError(err))));
    }
    onTxRestart(minutes * 60, { source: 'discord', reason, by });
    await sendLog(c, 'fivem_staff', logCard('fivem_staff', 'Restart Started from Discord', 'restart').text([
      `${e('crown')} **By:** ${userLine(interaction.user)}`,
      `${e('clock')} **Restarts** ${ts(Date.now() + minutes * 60_000)}${reason ? `\n${e('file')} **Reason:** ${clean(reason)}` : ''}`,
    ]));
    const channelId = restartChannelId();
    return interaction.editReply(v2(new Card(Colors.light).title('Restart on its way', 'restart').text([
      `${e('clock')} The server restarts ${ts(Date.now() + minutes * 60_000)}${reason ? ` (${clean(reason)})` : ''}.`,
      `${e('chat')} Players get warnings in the game chat. At 0 everyone is kicked with a message and txAdmin starts the server again.`,
      channelId ? `${e('megaphone')} Announced in <#${channelId}>.` : `${e('info')} Pick a channel for restart announcements with \`/setup restarts\`.`,
      '-# Changed your mind? `/server cancel-restart`',
    ])));
  },

  'server.cancel-restart': async (interaction, c) => {
    client ??= c;
    const by = interaction.member?.displayName ?? interaction.user.username;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      await bridgeCommand('restartCancel', { by });
    } catch (err) {
      return interaction.editReply(v2(err.card ?? notice('error', 'Couldn\'t cancel', bridgeError(err))));
    }
    onTxRestartSkipped(by);
    await sendLog(c, 'fivem_staff', logCard('fivem_staff', 'Restart Cancelled from Discord', 'restart').text(`${e('crown')} **By:** ${userLine(interaction.user)}`));
    return interaction.editReply(v2(notice('ok', 'Restart cancelled', 'Players were told in the game chat, and the announcement was updated.')));
  },

  'setup.restarts': async (interaction, c) => {
    client ??= c;
    const channel = interaction.options.getChannel('channel', true);
    const role = interaction.options.getRole('ping_role');
    if (interaction.options.getBoolean('enabled') === false) {
      R().enabled = false;
      save();
      return reply(interaction, 'ok', 'Restart announcements off', 'Run `/setup restarts` again to turn them back on.');
    }
    if (role && role.id === interaction.guildId) return reply(interaction, 'error', 'Pick a role', 'Pinging @everyone for every restart is a lot. Make a "Restart Pings" role people can opt into.');
    Object.assign(R(), { enabled: true, channelId: channel.id, roleId: role?.id ?? null });
    save();
    const preview = restartCard({ state: 'scheduled', at: Date.now() + 10 * 60_000, reason: 'Example: new cars added', source: 'txadmin', roleId: null });
    return interaction.reply(v2([notice('ok', 'Restart countdowns on', [
      `${e('hash')} Restarts count down in ${channel}${role ? `, and ${role} is pinged when a countdown starts` : ''}.`,
      `${e('tx')} Every restart warning from txAdmin (and from \`/server restart\`) posts a fresh countdown there and removes the one before. Then it says *Restarting now…* and *The city is back up!*`,
      '-# Preview:',
    ].join('\n')), preview], { ephemeral: true }));
  },
};
