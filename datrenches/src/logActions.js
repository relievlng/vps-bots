// The buttons under the logs (staff bot). Only the person who presses sees the answer.
//   lg:p:<key>        Player history: the FiveM player's /lookup card (names, playtime, identifiers, punishments, flags, alts)
//   lg:s:<id>:<key>   Screenshot + clip: Reaper AntiCheat's screenshot of their screen and a 15-second clip of it, asked
//                     for together and shown together (needs Manage Server, like /fivem reaper and /fivem clip). Without
//                     a screenshot from Reaper (not running, no answer), a normal screenshot (screenshot-basic) instead.
//   lg:c:<id>:<key>   Clip: 15 seconds of their screen (the Clip button on logs posted before Screenshot + clip did both)
//   lg:m:<id>:<key>   Clip 1 min: a whole minute of their screen (30 seconds while the server's bridge is older than 3.6.5)
//   lg:u:<userId>     User info: a Discord member's account, roles, warnings, cases, joins and leaves, linked FiveM accounts
import crypto from 'node:crypto';
import { MessageFlags, PermissionFlagsBits } from 'discord.js';
import {
  bridgeOlderThan, cancelClip, cancelReaper, cancelScreenshot, clipLength, CLIPS_FROM, MAX_CLIP_SECONDS, signLines,
  waitForClip, waitForReaper, waitForScreenshot,
} from './bridge.js';
import { mainGuild } from './config.js';
import { e } from './emojis.js';
import {
  bridgeCommand, bridgeTooOld, recordingLine, screenCard, UPDATE_BRIDGE,
} from './fivem.js';
import { LOG_TYPES, mainClient } from './logs.js';
import {
  historySummary, lookupCard, recordByKey, recordKeyOf, recordsForDiscord,
} from './staff.js';
import { db } from './store.js';
import {
  Card, Colors, linkBtn, notice, reply, v2,
} from './ui.js';
import { avatar, clean, dur, trunc, ts } from './util.js';

const CLIP_SECONDS = 15;

async function playerHistory(i, client, key) {
  const r = recordByKey(key);
  if (!r) return reply(i, 'warn', 'No history saved', 'The logs have nothing saved about this player.');
  const user = r.discord ? await client.users.fetch(r.discord).catch(() => null) : null;
  return i.reply(v2(lookupCard(r, user), { ephemeral: true }));
}

/**
 * Server IDs are handed out again after someone leaves: the player on the button must still have that ID. Says so
 * (nothing: what didn't happen) and returns null when it's someone else now, or nobody.
 */
async function samePlayer(i, id, key, nothing) {
  const online = await bridgeCommand('players', {}, { timeoutMs: 6000 });
  const p = (online.players ?? []).find((x) => Number(x.id) === Number(id));
  if (p && (!key || recordKeyOf(p.identifiers) === key)) return p;
  await i.editReply(v2(notice('warn', 'Not online any more', p
    ? `Server ID \`${id}\` belongs to **${clean(trunc(p.name ?? '?', 40))}** now, so ${nothing}.`
    : `Nobody has server ID \`${id}\` right now. The player left.`)));
  return null;
}

// Screenshot + clip: each part is 'waiting', what arrived, or the Error that says why not. s.shot is the normal
// screenshot (screenshot-basic), only taken when Reaper gives none (null until then).
const came = (x) => x && x !== 'waiting' && !(x instanceof Error);
const MAX_UPLOAD = 9_500_000; // what one message can carry (Discord's limit is 10 MB)

function reaperLine(r) {
  if (r === 'waiting') return `${e('clock')} **Reaper:** taking a screenshot and getting its latest screen recording…`;
  if (r instanceof Error) return `${e('warning')} **Reaper:** ${clean(trunc(r.message, 300))}`;
  if (r.screenshot) return `${e('check')} **Reaper:** its screenshot${r.clip ? ', and its latest screen recording on the button below' : ''}`;
  return `${e('warning')} **Reaper** didn't send a screenshot${r.clip ? ', only its latest screen recording (button below)' : ' or a screen recording'}.`;
}

/** Why there's no screenshot from Reaper (always starts with "Reaper") */
function noReaperShot(r) {
  if (r instanceof Error) {
    if (/not running/i.test(r.message)) return 'Reaper isn\'t running on the server';
    if (/didn't answer/i.test(r.message)) return 'Reaper didn\'t answer';
    return `Reaper couldn't be asked (${clean(trunc(r.message, 150))})`;
  }
  return `Reaper didn't send a screenshot${r?.clip ? ' (only its latest screen recording, on the button below)' : ''}`;
}

/** The screenshot line: Reaper's, or the normal one taken instead */
function shotLine(s, tooBig) {
  if (s.shot == null) return reaperLine(s.reaper);
  const why = noReaperShot(s.reaper);
  if (s.shot === 'waiting') return `${e('clock')} **Screenshot:** ${why}, so taking a normal one…`;
  if (s.shot instanceof Error) return `${e('warning')} **Screenshot:** ${why}, and a normal one didn't work either: ${clean(trunc(s.shot.message, 250))}`;
  return `${e('check')} **Screenshot:** a normal one, because ${why}${tooBig ? `. It's in ${LOG_TYPES.fivem_screenshots.channel}: too big to send together with the clip` : ''}`;
}

function clipLine(c) {
  if (c === 'waiting') return `${e('clock')} **Clip:** recording ${CLIP_SECONDS} seconds, then their game sends it over (usually under a minute)…`;
  if (c instanceof Error) return `${e('warning')} **Clip:** ${clean(trunc(c.message, 300))}`;
  return `${e('check')} **Clip:** ${Math.round((Number(c.ms) || CLIP_SECONDS * 1000) / 1000)} seconds of their screen`;
}

/**
 * The answer so far. attach: the clip itself goes with it (only the last time, so it's uploaded once). A normal
 * screenshot goes with every answer once it's here, because an edit keeps only the files sent with it.
 */
export function screenAndClipReply(name, id, s, { attach = false } = {}) {
  const reaperShot = came(s.reaper) ? s.reaper.screenshot : null;
  const shot = came(s.shot) ? { attachment: s.shot.data, name: s.shot.name } : null;
  const clip = attach && came(s.clip) ? { attachment: s.clip.data, name: s.clip.name } : null;
  const tooBig = Boolean(shot && clip && s.shot.data.length + s.clip.data.length > MAX_UPLOAD); // then the clip goes
  const files = [tooBig ? null : shot, clip].filter(Boolean);
  const card = new Card(Colors.light).title(`${clean(trunc(name ?? '?', 40))}'s screen`, 'camera', `${reaperShot ? 'Reaper screenshot' : 'Screenshot'} + ${CLIP_SECONDS} second clip • server ID ${id}`);
  card.gallery([reaperShot ?? (shot && !tooBig ? `attachment://${shot.name}` : null), clip ? `attachment://${clip.name}` : null]);
  card.text([shotLine(s, tooBig), clipLine(s.clip)]);
  const signs = came(s.clip) ? signLines(s.clip.signs, s.clip.game) : came(s.shot) ? signLines(s.shot.signs, s.shot.game) : [];
  if (signs.length) card.sep().text(signs);
  if (came(s.reaper)) {
    card.buttons(
      s.reaper.clip ? linkBtn(s.reaper.clip, 'Reaper\'s screen recording', 'camera') : null,
      s.reaper.screenshot ? linkBtn(s.reaper.screenshot, 'Open the screenshot') : null,
    );
  }
  const savedIn = [
    came(s.reaper) ? LOG_TYPES.reaper_evidence.channel : null,
    came(s.shot) ? LOG_TYPES.fivem_screenshots.channel : null,
    came(s.clip) ? LOG_TYPES.fivem_clips.channel : null,
  ].filter(Boolean);
  card.text(`-# Asked for ${ts(s.at)}${savedIn.length ? ` • also saved in ${savedIn.join(', ')}` : ''}`);
  return v2(card, files.length ? { files } : {});
}

/** A normal screenshot (screenshot-basic) for Screenshot + clip: what arrived, or the Error that says why not */
async function normalScreenshot(id, by) {
  const requestId = crypto.randomUUID();
  const coming = waitForScreenshot(requestId, 45_000);
  coming.catch(() => null); // awaited below; this only stops an "unhandled rejection" if asking fails first
  try {
    await bridgeCommand('screenshot', { id: Number(id), requestId, by });
  } catch (err) {
    cancelScreenshot(requestId);
    return err;
  }
  return coming.catch((err) => err);
}

/**
 * Screenshot + clip: Reaper AntiCheat's screenshot (and its latest screen recording) and a 15-second clip of their
 * screen, asked for at the same time. Without a screenshot from Reaper (it isn't running, didn't answer or sent
 * none), a normal screenshot is taken instead. The answer fills in as each part arrives; all of it is also logged.
 */
async function screenAndClip(i, id, key) {
  if (!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    return reply(i, 'error', 'No permission', 'This needs **Manage Server**, the same as `/fivem reaper` and `/fivem clip`.');
  }
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const p = await samePlayer(i, id, key, 'nothing was taken');
  if (!p) return null;
  const by = i.user.username;
  const reaperId = crypto.randomUUID();
  const clipId = crypto.randomUUID();
  const reaperComing = waitForReaper(reaperId, 60_000, { how: 'with the **Screenshot + clip** button under the logs' });
  const clipComing = waitForClip(clipId, CLIP_SECONDS);
  reaperComing.catch(() => null); // awaited below; these only stop an "unhandled rejection" if asking fails first
  clipComing.catch(() => null);
  const old = bridgeOlderThan(CLIPS_FROM);
  const [askedReaper, askedClip] = await Promise.allSettled([
    bridgeCommand('reaper', { id: Number(id), requestId: reaperId, by }),
    old ? Promise.reject(new Error(UPDATE_BRIDGE(old))) : bridgeCommand('clip', {
      id: Number(id), seconds: CLIP_SECONDS, requestId: clipId, by,
    }),
  ]);
  const s = {
    at: Date.now(), reaper: 'waiting', clip: 'waiting', shot: null,
  };
  if (askedReaper.status === 'rejected') {
    cancelReaper(reaperId);
    s.reaper = askedReaper.reason instanceof Error ? askedReaper.reason : new Error(String(askedReaper.reason));
  }
  if (askedClip.status === 'rejected') {
    cancelClip(clipId);
    s.clip = bridgeTooOld(askedClip.reason instanceof Error ? askedClip.reason : new Error(String(askedClip.reason)));
  }
  // neither could be asked for because the server stopped answering: that error, with the card that says what to do
  if (s.reaper.card && s.clip !== 'waiting') throw s.reaper;

  // edits go out one after another, so a slow one can't land after the last one
  let chain = Promise.resolve();
  const show = (attach) => {
    chain = chain.then(() => i.editReply(screenAndClipReply(p.name, id, s, { attach }))).catch(() => null);
    return chain;
  };
  const reaperPart = async () => {
    if (s.reaper === 'waiting') {
      s.reaper = await reaperComing.catch((err) => err);
      if (came(s.reaper) && s.reaper.screenshot) {
        if (s.clip === 'waiting') show(false); // Reaper usually answers in seconds: its screenshot shows while the clip is on its way
        return;
      }
      s.shot = 'waiting';
      if (s.clip === 'waiting') show(false);
    } else {
      s.shot = 'waiting'; // Reaper couldn't be asked: a normal screenshot right away (the first answer says so)
    }
    s.shot = await normalScreenshot(id, by);
    if (s.clip === 'waiting') show(false);
  };
  const clipPart = async () => {
    if (s.clip === 'waiting') s.clip = await clipComing.catch((err) => err);
  };
  const parts = Promise.all([reaperPart(), clipPart()]);
  show(false);
  await parts;
  const who = `${p.name ?? '?'} [${id}]`;
  if (s.reaper instanceof Error) console.log(`[staff-bot] No Reaper evidence of ${who}: ${s.reaper.message}`);
  if (s.shot instanceof Error) console.log(`[staff-bot] No screenshot of ${who} either: ${s.shot.message}`);
  if (s.clip instanceof Error) console.log(`[staff-bot] No clip of ${who}: ${s.clip.message}`);
  return show(true);
}

/**
 * A clip of their screen (15 seconds, or a whole minute with Clip 1 min): same checks as Screenshot + clip, then the
 * video once their game has sent it
 */
async function clip(i, id, key, wanted = CLIP_SECONDS) {
  if (!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    return reply(i, 'error', 'No permission', 'Recording a clip needs **Manage Server**, the same as `/fivem clip`.');
  }
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const old = bridgeOlderThan(CLIPS_FROM);
  if (old) {
    return i.editReply(v2(notice('warn', 'Update the bridge first', `Your server runs datrenches_bridge v${clean(old)}, and clips need v${CLIPS_FROM}. Upload the new datrenches_bridge (every file in it) to \`resources/datrenches_bridge\`, then run \`refresh\` and \`restart datrenches_bridge\` in the server console.`)));
  }
  const p = await samePlayer(i, id, key, 'no clip was recorded');
  if (!p) return null;
  const { seconds, note } = clipLength(wanted);
  const requestId = crypto.randomUUID();
  const arrived = waitForClip(requestId, seconds);
  arrived.catch(() => null); // awaited below; this only stops an "unhandled rejection" if the command fails first
  try {
    await bridgeCommand('clip', { id: Number(id), seconds, requestId, by: i.user.username });
  } catch (err) {
    cancelClip(requestId);
    throw bridgeTooOld(err);
  }
  await i.editReply(v2(new Card(Colors.light).title(`Recording ${clean(p.name ?? '?')}'s screen…`, 'camera')
    .text([recordingLine(seconds), note ? `${e('info')} ${note}` : null])));
  const got = await arrived.catch((err) => err);
  if (got instanceof Error) {
    console.log(`[staff-bot] No clip of ${p.name ?? '?'} [${id}]: ${got.message}`);
    return i.editReply(v2(notice('warn', 'No clip', got.message)));
  }
  return i.editReply(v2(screenCard(p.name, got, 'clip'), { files: [{ attachment: got.data, name: got.name }] }));
}

/** Everything the bots know about a Discord member of your community server */
async function userInfo(i, client, userId) {
  const main = mainClient();
  const guild = mainGuild(main); // GUILD_ID, or the main bot's server when GUILD_ID is empty
  const member = guild ? guild.members.cache.get(userId) ?? await guild.members.fetch(userId).catch(() => null) : null;
  const user = member?.user ?? await (main ?? client).users.fetch(userId).catch(() => null);
  if (!user) return reply(i, 'warn', 'Unknown account', `Discord doesn't know \`${userId}\` any more (deleted account?).`);
  const age = Date.now() - user.createdTimestamp;
  const card = new Card(Colors.primary).section([
    `## ${e('staff')} ${clean(member?.displayName ?? user.globalName ?? user.username)}`,
    `${user} \`${clean(user.username)}\`${user.bot ? ' `BOT`' : ''}`,
    `${e('calendar')} **Account made** ${ts(user.createdTimestamp, 'D')} (${dur(age, 1)} ago)${age < 30 * 864e5 ? ` ${e('warning')} **new account**` : ''}`,
  ], { thumbnail: avatar(user) });

  const seen = db.members?.[userId];
  const inviter = db.invites?.joins?.[userId]?.inviterId;
  if (member) {
    const roles = member.roles?.cache?.filter((r) => r.id !== guild.id).sort((a, b) => b.position - a.position).map(String) ?? [];
    const until = member.communicationDisabledUntilTimestamp > Date.now() ? member.communicationDisabledUntilTimestamp : null;
    card.sep().text([
      `${e('join')} **In the server since** ${member.joinedTimestamp ? `${ts(member.joinedTimestamp, 'D')} (${dur(Date.now() - member.joinedTimestamp, 1)})` : '*unknown*'}`,
      member.nickname ? `${e('pencil')} **Nickname:** \`${clean(member.nickname)}\`` : null,
      `${e('tag')} **Roles (${roles.length}):** ${roles.length ? trunc(roles.slice(0, 15).join(' '), 900) : '*none*'}`,
      until ? `${e('timeout')} **Timed out** until ${ts(until, 'f')}` : null,
      member.premiumSince ? `${e('sparkle')} Boosting since ${ts(member.premiumSince, 'D')}` : null,
    ]);
  } else {
    card.sep().text(`${e('leave')} **Not in the server right now**${seen?.lastLeave ? ` — left ${ts(seen.lastLeave)}` : ''}`);
  }
  if (seen?.joins || inviter) {
    card.text([
      seen?.joins ? `${e('users')} **Joined ${seen.joins} time${seen.joins === 1 ? '' : 's'}**${seen.leaves ? `, left ${seen.leaves} time${seen.leaves === 1 ? '' : 's'}` : ''} (since the logs started) • first ${ts(seen.firstJoin, 'D')}` : null,
      inviter ? `${e('invite')} **Invited by** <@${inviter}>` : null,
    ]);
  }

  const warns = db.warnings?.[userId] ?? [];
  const cases = (db.cases ?? []).filter((c) => c.targetId === userId);
  card.sep().text(warns.length || cases.length
    ? [
      `${e('hammer')} **Moderation:** ${warns.length} warning${warns.length === 1 ? '' : 's'} • ${cases.length} case${cases.length === 1 ? '' : 's'}`,
      ...cases.slice(-4).reverse().map((c) => `-# #${c.id} **${clean(c.type)}** ${ts(c.at)} by ${clean(c.modTag ?? '?')} — ${clean(trunc(c.reason ?? 'no reason', 70))}`),
      warns.length && !cases.some((c) => c.type === 'warn') ? `-# Latest warning ${ts(warns.at(-1).at)}: ${clean(trunc(warns.at(-1).reason ?? 'no reason', 80))}` : null,
    ]
    : `${e('check')} **No warnings or cases.**`);

  const tickets = Object.values(db.tickets?.open ?? {}).filter((t) => t.userId === userId);
  if (tickets.length) card.text(`${e('ticket')} **Open tickets:** ${tickets.map((t) => `#${t.number ?? '?'} (${clean(t.type ?? 'ticket')})`).join(', ')}`);

  const fivem = recordsForDiscord(userId);
  card.sep().text(fivem.length
    ? [
      `${e('gamepad')} **FiveM accounts linked to this Discord (${fivem.length})**`,
      ...fivem.slice(0, 4).map((r) => `-# \`${clean(trunc(r.names?.[0] ?? r.key, 28))}\` ${r.online ? `${e('online')} online` : `seen ${ts(r.lastSeen ?? r.firstSeen)}`} — ${historySummary(r)}`),
    ]
    : `${e('gamepad')} **No FiveM account** has joined with this Discord linked (since the logs started).`);
  card.text(`-# User ID ${userId}`);
  return i.reply(v2(card, { ephemeral: true }));
}

export const onComponent = {
  lg: async (i, client, [what, ...rest]) => {
    if (what === 'p') return playerHistory(i, client, rest.join(':'));
    if (what === 's') return screenAndClip(i, rest[0], rest.slice(1).join(':'));
    if (what === 'c') return clip(i, rest[0], rest.slice(1).join(':'));
    if (what === 'm') return clip(i, rest[0], rest.slice(1).join(':'), MAX_CLIP_SECONDS);
    if (what === 'u') return userInfo(i, client, rest[0]);
    return null;
  },
};
