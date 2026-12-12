// /fivem — control the FiveM server from your staff Discord (staff bot). Commands reach the server one of two ways:
// - datrenches_bridge v3.4+ fetches them from the bot through datrenches_url (pull.js), the same way it sends the
//   logs, so they work even when the server's host doesn't let the bot connect to it;
// - otherwise they're POSTed to http://FIVEM_HOST:FIVEM_PORT/datrenches_bridge/cmd on the server.
import crypto from 'node:crypto';
import {
  InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder,
} from 'discord.js';
import {
  bridgeOlderThan, cancelClip, cancelReaper, cancelScreenshot, checkCard, clipLength, CLIPS_FROM, MAX_CLIP_SECONDS, signLines,
  waitForClip, waitForReaper, waitForScreenshot,
} from './bridge.js';
import { config } from './config.js';
import { e } from './emojis.js';
import { LOG_TYPES, logCard, sendLog } from './logs.js';
import { pullActive, pullCommand, pullLastAt } from './pull.js';
import { FOLLOWS_FROM } from './relay.js';
import { serverAddress } from './status.js';
import { db } from './store.js';
import {
  Card, Colors, linkBtn, notice, reply, v2,
} from './ui.js';
import {
  clean, dur, parseIds, quote, trunc, ts, userLine,
} from './util.js';

const RECENT_MS = 3 * 60_000; // a bridge heard from this recently is most likely restarting

/**
 * The error when the bot can't reach the FiveM server and datrenches_bridge isn't fetching commands. Behind the relay
 * (relay.js) that almost always means the server still sends to an old relay address, so the error carries a card with
 * the console commands that point it at the current one (index.js shows err.card in place of the message).
 */
export function notConnected(now = Date.now()) {
  const res = config.bridge.resource;
  const relay = db.relay ?? {};
  if (!relay.url) {
    return new Error(`Could not reach the FiveM server. Is it online and is ${res} started? If its host blocks the bot, ${res} v3.4 or newer fetches the commands through datrenches_url instead.`);
  }
  const lastAt = Math.max(pullLastAt(), Number(db.fivem?.bridgeAt) || 0);
  if (lastAt && now - lastAt < RECENT_MS) {
    const err = new Error(`${res} on the FiveM server last fetched commands ${Math.round((now - lastAt) / 1000)}s ago: it's probably restarting. Try again in a minute.`);
    err.card = notice('warn', 'The FiveM server is reconnecting', `${e('clock')} ${res} last checked in ${ts(lastAt)}, so the server or the bridge is probably restarting. Try again in a minute.`);
    return err;
  }
  const movedAt = (Number(relay.at) || 0) * 1000;
  const moved = movedAt > lastAt; // the relay got its new address after the server last reached the bot
  const commands = `set datrenches_url "${relay.url}/fivem"\nrestart ${res}`;
  const err = new Error(`${res} on the FiveM server hasn't fetched commands since ${lastAt ? new Date(lastAt).toISOString() : 'the bot started'}${moved ? `, and the relay's address changed after that (now ${relay.url})` : ''}. In the txAdmin console: ${commands.replace('\n', ' then ')}`);
  err.card = notice('error', 'The FiveM server isn\'t connected to the bot', [
    `${e('clock')} ${res} on the FiveM server last checked in ${lastAt ? `${ts(lastAt)} (${ts(lastAt, 'f')})` : 'before the bot started'}, so commands can't reach it.`,
    moved
      ? `${e('warning')} The relay got a new address ${ts(movedAt)} and the server is still sending to the old one. Run this in the txAdmin console, and change \`datrenches_url\` in server.cfg to the same address:`
      : `${e('warning')} Make sure ${res} is started and sends to the relay's current address. Run this in the txAdmin console, and change \`datrenches_url\` in server.cfg to the same address:`,
    `\`\`\`\n${commands}\n\`\`\``,
    `-# ${res} ${FOLLOWS_FROM} and newer find a new relay address by themselves, once they've reached the bot one time.`,
  ]);
  return err;
}

export async function bridgeCommand(action, payload = {}, { timeoutMs } = {}) {
  if (!config.bridge.secret) throw new Error('BRIDGE_SECRET is not set in .env');
  // the resource is fetching commands: queue it (a bit more time, in case it has to be sent again)
  if (pullActive()) return pullCommand(action, payload, timeoutMs ?? 12_000);
  const address = serverAddress();
  if (!address) throw new Error('I don\'t know the FiveM server\'s address yet. Start the server (it\'s found from the join code), or set FIVEM_HOST in .env.');
  const url = `http://${address}/${config.bridge.resource}/cmd`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: config.bridge.secret, action, ...payload }),
    signal: AbortSignal.timeout(timeoutMs ?? 8000),
  }).catch(() => {
    throw notConnected();
  });
  const json = await res.json().catch(() => null);
  if (!json) throw new Error(`The server answered with HTTP ${res.status} — is the ${config.bridge.resource} resource running?`);
  if (!res.ok || json.ok === false) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

// the player box: start typing a name or server ID and the players online pop up
const playerOpt = (o) => o.setName('id').setDescription('Player: start typing their name or server ID').setRequired(true).setMinValue(1).setAutocomplete(true);

export const commands = [
  new SlashCommandBuilder()
    .setName('fivem')
    .setDescription('The FiveM server: players, kicks, screenshots, screen clips, cheat checks, the console')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) => s.setName('players').setDescription('Who is online, with their linked Discord accounts'))
    .addSubcommand((s) => s.setName('announce').setDescription('Send an announcement to everyone in-game')
      .addStringOption((o) => o.setName('message').setDescription('What to say').setRequired(true).setMaxLength(400)))
    .addSubcommand((s) => s.setName('dm').setDescription('Send a private message to one player in-game')
      .addIntegerOption(playerOpt)
      .addStringOption((o) => o.setName('message').setDescription('What to say').setRequired(true).setMaxLength(400)))
    .addSubcommand((s) => s.setName('kick').setDescription('Kick a player from the game')
      .addIntegerOption(playerOpt)
      .addStringOption((o) => o.setName('reason').setDescription('Why (they see this)').setMaxLength(300)))
    .addSubcommand((s) => s.setName('screenshot').setDescription('See a player\'s screen right now (needs screenshot-basic)')
      .addIntegerOption(playerOpt))
    .addSubcommand((s) => s.setName('clip').setDescription('Record up to a minute of a player\'s screen (video, no sound)')
      .addIntegerOption(playerOpt)
      .addIntegerOption((o) => o.setName('seconds').setDescription(`How long to record (5-${MAX_CLIP_SECONDS} seconds, default 15)`).setMinValue(5).setMaxValue(MAX_CLIP_SECONDS)))
    .addSubcommand((s) => s.setName('check').setDescription('Cheat check right now: godmode, super jump, noclip, damage boosts, health')
      .addIntegerOption(playerOpt))
    .addSubcommand((s) => s.setName('reaper').setDescription('Reaper AntiCheat\'s screenshot + latest screen recording of a player')
      .addIntegerOption(playerOpt))
    .addSubcommand((s) => s.setName('console').setDescription('Run a server console command (Administrators only)')
      .addStringOption((o) => o.setName('command').setDescription('e.g. ensure myresource').setRequired(true).setMaxLength(300))),
];

// Players online, for the suggestions (asked from the server at most every 10 seconds)
let online = { at: 0, list: [] };
async function onlinePlayers() {
  if (Date.now() - online.at < 10_000) return online.list;
  const res = await bridgeCommand('players', {}, { timeoutMs: 2000 }).catch(() => null);
  online = { at: Date.now(), list: Array.isArray(res?.players) ? res.players : [] };
  return online.list;
}

export const onAutocomplete = {
  fivem: async (interaction) => {
    const q = String(interaction.options.getFocused() ?? '').toLowerCase().trim();
    const list = (await onlinePlayers())
      .filter((p) => !q || String(p.id).startsWith(q) || String(p.name ?? '').toLowerCase().includes(q))
      .sort((a, b) => a.id - b.id)
      .slice(0, 25);
    return interaction.respond(list.map((p) => ({ name: trunc(`[${p.id}] ${p.name ?? '?'}${p.ping != null ? ` · ${p.ping}ms` : ''}`, 100), value: Number(p.id) })));
  },
};

// The server can take a few seconds to answer, so every command defers first (Discord only waits 3s)
const defer = (interaction) => interaction.deferReply({ flags: MessageFlags.Ephemeral });
const ok = (interaction, title, icon, lines) => interaction.editReply(v2(new Card(Colors.light).title(title, icon).text(lines)));

// clip and check need datrenches_bridge 3.6: an older one answers "Unknown action"
export const UPDATE_BRIDGE = (v) => `Your server runs datrenches_bridge${v ? ` v${clean(v)}` : ' from before'} ${CLIPS_FROM}, which can't do this yet. Upload the new datrenches_bridge (every file in it) to \`resources/datrenches_bridge\`, then run \`refresh\` and \`restart datrenches_bridge\` in the server console.`;
export const bridgeTooOld = (err) => (/unknown action/i.test(err?.message ?? '') ? new Error(UPDATE_BRIDGE(null)) : err);

/**
 * The reply with a screenshot or a clip in it, with the cheat check that came with it (also used by the Screenshot and
 * Clip buttons under the logs)
 */
export function screenCard(name, got, kind = 'screenshot') {
  const clip = kind === 'clip';
  const card = new Card(Colors.light)
    .title(`${clean(trunc(name ?? '?', 40))}'s screen`, 'camera', clip && got.ms ? `${Math.round(got.ms / 1000)} second clip` : undefined)
    .gallery([`attachment://${got.name}`]);
  const signs = signLines(got.signs, got.game);
  if (signs.length) card.sep().text(signs);
  return card.text(`-# ${clip ? 'Recorded' : 'Taken'} ${ts(Date.now())} • also saved in ${(clip ? LOG_TYPES.fivem_clips : LOG_TYPES.fivem_screenshots).channel}`);
}

/** "Recording 60 seconds, then their game sends it over (…)" (/fivem clip and the Clip buttons under the logs) */
export const recordingLine = (seconds) => `${e('clock')} Recording ${seconds} seconds, then their game sends it over (${seconds > 30 ? 'a long clip takes a minute or two more' : 'usually under a minute'}).`;

/** Logs what staff did from Discord (staff actions, or kicks) */
function logDiscordAction(client, interaction, type, title, icon, lines) {
  return sendLog(client, type, logCard(type, title, icon).text([`${e('crown')} **By:** ${userLine(interaction.user)} (from Discord)`, ...lines]));
}

export const onCommand = {
  'fivem.announce': async (interaction, client) => {
    const message = interaction.options.getString('message', true);
    await defer(interaction);
    await bridgeCommand('announce', { message, author: interaction.member.displayName });
    await ok(interaction, 'Announcement sent', 'megaphone', quote(message, 600));
    return logDiscordAction(client, interaction, 'fivem_staff', 'In-Game Announcement', 'megaphone', [quote(message, 600)]);
  },
  'fivem.dm': async (interaction, client) => {
    const id = interaction.options.getInteger('id', true);
    const message = interaction.options.getString('message', true);
    await defer(interaction);
    const res = await bridgeCommand('dm', { id, message, author: interaction.member.displayName });
    await ok(interaction, `Message sent to ${res.name}`, 'mail', quote(message, 600));
    return logDiscordAction(client, interaction, 'fivem_staff', 'In-Game DM', 'mail', [`${e('gamepad')} **To:** ${clean(res.name)} \`[${id}]\``, quote(message, 600)]);
  },
  'fivem.kick': async (interaction, client) => {
    const id = interaction.options.getInteger('id', true);
    const reason = interaction.options.getString('reason') ?? 'Kicked by staff';
    await defer(interaction);
    const res = await bridgeCommand('kick', { id, reason: `${reason} (by ${interaction.user.username})` });
    await ok(interaction, `Kicked ${res.name}`, 'kick', `${e('file')} ${clean(reason)}`);
    return logDiscordAction(client, interaction, 'fivem_staff', 'Player Kicked from Discord', 'kick', [`${e('gamepad')} **Player:** ${clean(res.name)} \`[${id}]\``, `${e('file')} **Reason:** ${clean(reason)}`]);
  },
  'fivem.screenshot': async (interaction) => {
    const id = interaction.options.getInteger('id', true);
    await defer(interaction);
    const requestId = crypto.randomUUID();
    const arrived = waitForScreenshot(requestId, 45_000);
    arrived.catch(() => null); // awaited below; this only stops an "unhandled rejection" if the command fails first
    let res;
    try {
      res = await bridgeCommand('screenshot', { id, requestId, by: interaction.user.username });
    } catch (err) {
      cancelScreenshot(requestId);
      throw err;
    }
    await ok(interaction, `Taking a screenshot of ${clean(res.name)}…`, 'camera', `${e('clock')} Waiting for their game to send it (up to 45 seconds).`);
    const shot = await arrived.catch((err) => err);
    if (shot instanceof Error) {
      console.log(`[staff-bot] No screenshot of ${res.name} [${id}]: ${shot.message}`);
      return interaction.editReply(v2(notice('warn', 'No screenshot', shot.message)));
    }
    return interaction.editReply(v2(screenCard(res.name, shot), { files: [{ attachment: shot.data, name: shot.name }] }));
  },
  'fivem.clip': async (interaction) => {
    const id = interaction.options.getInteger('id', true);
    await defer(interaction);
    const old = bridgeOlderThan(CLIPS_FROM);
    if (old) return interaction.editReply(v2(notice('warn', 'Update the bridge first', UPDATE_BRIDGE(old))));
    const { seconds, note } = clipLength(interaction.options.getInteger('seconds') ?? 15);
    const requestId = crypto.randomUUID();
    const arrived = waitForClip(requestId, seconds);
    arrived.catch(() => null); // awaited below; this only stops an "unhandled rejection" if the command fails first
    let res;
    try {
      res = await bridgeCommand('clip', {
        id, seconds, requestId, by: interaction.user.username,
      });
    } catch (err) {
      cancelClip(requestId);
      throw bridgeTooOld(err);
    }
    await ok(interaction, `Recording ${clean(res.name)}'s screen…`, 'camera', [recordingLine(seconds), note ? `${e('info')} ${note}` : null]);
    const got = await arrived.catch((err) => err);
    if (got instanceof Error) {
      console.log(`[staff-bot] No clip of ${res.name} [${id}]: ${got.message}`);
      return interaction.editReply(v2(notice('warn', 'No clip', got.message)));
    }
    return interaction.editReply(v2(screenCard(res.name, got, 'clip'), { files: [{ attachment: got.data, name: got.name }] }));
  },
  'fivem.check': async (interaction, client) => {
    const id = interaction.options.getInteger('id', true);
    await defer(interaction);
    const res = await bridgeCommand('signs', { id }).catch((err) => { throw bridgeTooOld(err); });
    return interaction.editReply(v2(await checkCard(client, res)));
  },
  'fivem.reaper': async (interaction) => {
    const id = interaction.options.getInteger('id', true);
    await defer(interaction);
    const requestId = crypto.randomUUID();
    const arrived = waitForReaper(requestId, 60_000);
    arrived.catch(() => null); // awaited below; this only stops an "unhandled rejection" if the command fails first
    let res;
    try {
      res = await bridgeCommand('reaper', { id, requestId, by: interaction.user.username });
    } catch (err) {
      cancelReaper(requestId);
      throw err;
    }
    await ok(interaction, `Asking Reaper about ${res.name}…`, 'shield', `${e('clock')} Reaper is taking a screenshot and getting their latest screen recording (up to a minute).`);
    const ev = await arrived;
    const card = new Card(Colors.primary).title(`Reaper evidence: ${clean(res.name)}`, 'shield', `Server ID ${id} • ${ts(Date.now())}`);
    if (ev.screenshot) card.gallery([ev.screenshot]);
    card.text([
      ev.screenshot ? null : `${e('warning')} Reaper didn't send a screenshot.`,
      ev.clip ? null : `${e('warning')} Reaper didn't send a screen recording.`,
      '-# Also saved in the reaper-evidence log',
    ]);
    card.buttons(ev.clip ? linkBtn(ev.clip, 'Watch the screen recording', 'camera') : null, ev.screenshot ? linkBtn(ev.screenshot, 'Open the screenshot') : null);
    return interaction.editReply(v2(card));
  },
  'fivem.players': async (interaction) => {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const res = await bridgeCommand('players');
    const list = (res.players ?? []).sort((a, b) => a.id - b.id);
    const card = new Card(Colors.primary).title('Players In-Game', 'gamepad', `${list.length}/${res.max ?? '?'} online`);
    if (!list.length) card.text('Nobody is online right now.');
    else {
      card.sep().text(list.slice(0, 60).map((p) => {
        const ids = parseIds(p.identifiers);
        return `\`${String(p.id).padStart(3, ' ')}\` **${clean(trunc(p.name, 26))}**${ids.discord ? ` <@${ids.discord}>` : ''} · ${p.ping}ms${p.sessionMs ? ` · ${dur(p.sessionMs, 1)}` : ''}`;
      }).join('\n'));
      if (list.length > 60) card.text(`-# …and ${list.length - 60} more`);
    }
    return interaction.editReply(v2(card));
  },
  'fivem.console': async (interaction, client) => {
    if (!interaction.memberPermissions.has(PermissionFlagsBits.Administrator)) {
      return reply(interaction, 'error', 'Administrator only', 'Only server administrators can run console commands.');
    }
    const command = interaction.options.getString('command', true);
    await defer(interaction);
    await bridgeCommand('console', { command });
    await ok(interaction, 'Command sent', 'terminal', `${quote(command, 300)}\n-# Output goes to the txAdmin live console. If it says "Access denied", add \`add_ace resource.${config.bridge.resource} command allow\` to server.cfg.`);
    return logDiscordAction(client, interaction, 'fivem_staff', 'Console Command (from Discord)', 'terminal', [quote(command, 300)]);
  },
};
