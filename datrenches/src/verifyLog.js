// The main bot's verification logs: everything the bots know about the person who verified (or failed, or was
// blocked), so staff see at a glance who just came in:
//   • the account: age, profile picture, banner, badges, server tag, Nitro, Discord's own spam flag
//   • the server: when they joined, member number, how long they took to verify, the invite, rejoins
//   • the check: which icon, how fast, wrong answers, lockouts (now and all time)
//   • their history: warnings, cases, open tickets, linked FiveM accounts (playtime, punishments, flags)
//   • a risk rating that adds it all up (Low / Medium / High, with the reasons)
// Each person's verification history is kept in db.verify.people; db.verify.recent has the latest verifications.
import { Routes } from 'discord.js';
import { db, save } from './store.js';
import { e } from './emojis.js';
import { countFor } from './invites.js';
import { logCard, playerButtons, userButtons } from './logs.js';
import { historySummary, recordsForDiscord } from './staff.js';
import { Colors } from './ui.js';
import {
  avatar, clean, dur, trunc, ts,
} from './util.js';

const MAX_PEOPLE = 20_000;
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const times = (n) => `${n}×`;

/** 2400 -> "2.4s", 48000 -> "48s", longer -> "3m 12s" */
export const secs = (ms) => (ms < 10_000 ? `${(Math.max(0, ms) / 1000).toFixed(1)}s` : ms < 60_000 ? `${Math.round(ms / 1000)}s` : dur(ms));

/** Account ages read better in years and months: "3y 2mo", "5mo 12d", "3d 4h" */
export function ageText(ms) {
  const days = Math.floor(ms / 864e5);
  if (days >= 365) {
    const months = Math.floor((days % 365) / 30.4);
    return `${Math.floor(days / 365)}y${months ? ` ${months}mo` : ''}`;
  }
  if (days >= 31) {
    const rest = Math.floor(days % 30.4);
    return `${Math.floor(days / 30.4)}mo${rest ? ` ${rest}d` : ''}`;
  }
  return dur(ms, 2);
}

// ── Each person's verification history ──
/** This person's verification history: { fails, lockouts, young, verified: [times], last } (null if none) */
export function person(userId) {
  return db.verify.people?.[userId] ?? null;
}

/** Count something that happened: 'fails' | 'lockouts' | 'young' | 'verified' */
export function trackVerify(userId, what) {
  const all = (db.verify.people ??= {});
  const p = (all[userId] ??= { fails: 0, lockouts: 0, young: 0, verified: [] });
  p.last = Date.now();
  if (what === 'verified') {
    p.verified = [...(p.verified ?? []), Date.now()].slice(-5);
    db.verify.recent = [...(db.verify.recent ?? []), Date.now()].slice(-500);
  } else {
    p[what] = (p[what] ?? 0) + 1;
  }
  const ids = Object.keys(all);
  if (ids.length > MAX_PEOPLE) {
    ids.sort((a, b) => (all[a].last ?? 0) - (all[b].last ?? 0)).slice(0, ids.length - MAX_PEOPLE).forEach((id) => delete all[id]);
  }
  save();
  return p;
}

/** How many people verified in the last `ms` */
export const verifiedWithin = (ms) => (db.verify.recent ?? []).filter((t) => Date.now() - t < ms).length;

// ── Their Discord profile ──
const BADGES = [
  [1n, 'Discord Staff'], [2n, 'Partnered Server Owner'], [4n, 'HypeSquad Events'], [8n, 'Bug Hunter'], [16384n, 'Gold Bug Hunter'],
  [64n, 'HypeSquad Bravery'], [128n, 'HypeSquad Brilliance'], [256n, 'HypeSquad Balance'], [512n, 'Early Supporter'],
  [131072n, 'Early Verified Bot Developer'], [262144n, 'Moderator Programs Alumni'], [4194304n, 'Active Developer'],
];
const SPAMMER = 1n << 20n;
const QUARANTINED = 1n << 44n;

/**
 * What Discord shows on their profile. The raw user (GET /users/:id) has what discord.js leaves out: the server tag,
 * the nameplate and Discord's spam flag. Falls back to the discord.js user when that call isn't possible.
 */
export async function profileOf(client, user) {
  let raw = null;
  try {
    raw = (await client?.rest?.get?.(Routes.user(user.id))) ?? null;
  } catch {
    raw = null;
  }
  let flags = 0n;
  try {
    flags = BigInt(raw?.public_flags ?? user.flags?.bitfield ?? 0);
  } catch {
    flags = 0n;
  }
  const pg = raw?.primary_guild;
  return {
    avatar: raw ? raw.avatar ?? null : user.avatar ?? null,
    banner: raw?.banner ?? user.banner ?? null,
    accent: raw?.accent_color ?? user.accentColor ?? null,
    decoration: !!(raw?.avatar_decoration_data ?? user.avatarDecorationData),
    nameplate: !!(raw?.collectibles?.nameplate ?? user.collectibles?.nameplate),
    tag: pg?.identity_enabled && pg.tag ? { tag: String(pg.tag), guildId: pg.identity_guild_id ?? null } : null,
    badges: BADGES.filter(([bit]) => flags & bit).map(([, name]) => name),
    spammer: (flags & SPAMMER) !== 0n,
    quarantined: (flags & QUARANTINED) !== 0n,
  };
}

const MEMBER_FLAGS = [
  [1, 'rejoined'], [2, 'finished onboarding'], [4, 'bypasses verification'], [16, 'guest'],
  [128, 'AutoMod blocked their name'], [256, 'AutoMod blocked their bio'], [1024, 'AutoMod blocked their server tag'],
];
const AUTOMOD_FLAGS = 128 | 256 | 1024;
const memberBits = (member) => Number(member?.flags?.bitfield ?? 0);

/** Their place in the join order of everyone in the server now (the member list is loaded at startup) */
function joinPosition(member) {
  const list = member?.guild?.members?.cache;
  if (!list?.size || !member.joinedTimestamp) return null;
  let n = 0;
  for (const m of list.values()) if (m.joinedTimestamp && m.joinedTimestamp <= member.joinedTimestamp) n += 1;
  return n || null;
}

/** Everything about this person the log needs (`past` is their verification history before this event) */
export async function verifyContext(client, user, member) {
  const past = person(user.id);
  return {
    user,
    member,
    profile: await profileOf(client, user),
    seen: db.members?.[user.id] ?? null,
    join: db.invites?.joins?.[user.id] ?? null,
    warns: db.warnings?.[user.id] ?? [],
    cases: (db.cases ?? []).filter((c) => c.targetId === user.id),
    tickets: Object.values(db.tickets?.open ?? {}).filter((t) => t.userId === user.id),
    fivem: recordsForDiscord(user.id),
    past: past ? { ...past, verified: [...(past.verified ?? [])] } : null,
  };
}

// ── Risk ──
/** Adds up what looks off: { score, level: 'low' | 'medium' | 'high', reasons: [{ points, text }] } */
export function riskOf(ctx, check = {}) {
  const {
    user, member, profile, seen, warns = [], cases = [], fivem = [], past,
  } = ctx;
  const reasons = [];
  const add = (points, text) => reasons.push({ points, text });
  const age = Date.now() - user.createdTimestamp;
  if (age < 864e5) add(3, `brand-new account (made ${ageText(age)} ago)`);
  else if (age < 7 * 864e5) add(2, `new account (${ageText(age)} old)`);
  else if (age < 30 * 864e5) add(1, `young account (${ageText(age)} old)`);
  if (!user.avatar) add(1, 'no profile picture');
  if (profile?.spammer) add(3, 'Discord flags this account as a likely spammer');
  if (profile?.quarantined) add(3, 'Discord has quarantined this account');
  if (memberBits(member) & AUTOMOD_FLAGS) add(2, 'AutoMod blocked their name, bio or server tag');
  if (check.solveMs != null && check.solveMs < 800) add(2, `clicked in ${secs(check.solveMs)}, faster than a person can read the question`);
  if (check.sinceJoinMs != null && check.sinceJoinMs < 5000) add(1, `verified ${secs(check.sinceJoinMs)} after joining`);
  if ((check.wrong ?? 0) >= 2) add(1, `${plural(check.wrong, 'wrong answer')} before getting it`);
  if ((past?.lockouts ?? 0) > 0) add(1, `locked out ${times(past.lockouts)} before`);
  if ((seen?.joins ?? 0) >= 3) add(1, `joined the server ${seen.joins} times`);
  if (warns.length) add(1, `${plural(warns.length, 'warning')} here`);
  if (cases.some((c) => c.type === 'ban')) add(2, 'was banned from this server before');
  else if (cases.some((c) => c.type === 'kick')) add(1, 'was kicked from this server before');
  if (fivem.some((r) => (r.actions ?? []).some((a) => a.type === 'ban' && !a.revoked))) add(2, 'banned in-game');
  const flagged = fivem.reduce((n, r) => n + (r.flags?.length ?? 0), 0);
  if (flagged) add(1, `${plural(flagged, 'unusual-activity flag')} in-game`);
  const score = reasons.reduce((n, r) => n + r.points, 0);
  return { score, level: score >= 4 ? 'high' : score >= 2 ? 'medium' : 'low', reasons: reasons.sort((a, b) => b.points - a.points) };
}

/** What looks right, for a Low rating */
function goodSigns(ctx, check) {
  const { user, profile, join, fivem = [] } = ctx;
  const age = Date.now() - user.createdTimestamp;
  return [
    age >= 365 * 864e5 ? `account ${ageText(age)} old` : null,
    user.avatar ? 'own profile picture' : null,
    check.wrong === 0 && check.solveMs != null ? 'right first time' : null,
    profile?.badges?.length ? plural(profile.badges.length, 'badge') : null,
    join?.inviterId ? 'invited by a member' : null,
    fivem.some((r) => (r.playtimeMs ?? 0) >= 36e5) ? 'plays in the city' : null,
  ].filter(Boolean);
}

const RISK = {
  low: { dot: '🟢', label: 'Low', color: undefined },
  medium: { dot: '🟡', label: 'Medium', color: Colors.orchid },
  high: { dot: '🔴', label: 'High', color: Colors.magenta },
};

// ── The card ──
const ICONS = { verified: 'shieldcheck', failed: 'cross', locked: 'lock', young: 'noentry' };

function riskLines(risk, ctx, check) {
  const r = RISK[risk.level];
  if (risk.level === 'low') {
    const good = goodSigns(ctx, check);
    return [`### ${r.dot} Risk: ${r.label}`, `-# ${good.length ? `Looks fine: ${good.join(' • ')}` : 'Nothing stands out.'}`];
  }
  return [`### ${r.dot} Risk: ${r.label} (${risk.score})`, ...risk.reasons.slice(0, 8).map((x) => `${e('warning')} ${x.text}`)];
}

function checkLines(kind, check, past) {
  const lines = [`### ${e('shieldcheck')} The check`];
  if (kind === 'young') {
    lines.push(`${e('noentry')} **Stopped before the check:** accounts must be **${plural(check.needDays, 'day')}** old here`);
    if (check.canAt) lines.push(`${e('calendar')} They can verify ${ts(check.canAt)} (${ts(check.canAt, 'f')})`);
  } else {
    const asked = check.asked ? `the **${check.asked}**` : 'the right icon';
    if (kind === 'verified') {
      lines.push(`${e('check')} Clicked ${asked}${check.solveMs != null ? ` in **${secs(check.solveMs)}**` : ''}${check.wrong ? ` after **${plural(check.wrong, 'wrong answer')}**` : ', **right first time**'}`);
    } else {
      lines.push(`${e('cross')} Asked for ${asked}, clicked the **${check.clicked ?? '?'}**${check.solveMs != null ? ` after ${secs(check.solveMs)}` : ''} • wrong answer **${check.attempt ?? 1}/3**`);
    }
    if (check.lockedUntil) lines.push(`${e('lock')} **Locked out** until ${ts(check.lockedUntil)}: 3 wrong answers within 10 minutes`);
    if (check.firstPressAt) lines.push(`${e('clock')} First pressed **Verify** ${ts(check.firstPressAt)}`);
    if (kind === 'verified' && check.roleId) lines.push(`${e('tag')} Got <@&${check.roleId}>${check.removedRoleId ? ` • lost <@&${check.removedRoleId}>` : ''}`);
  }
  const before = [
    past?.verified?.length ? `verified ${times(past.verified.length)} (last ${ts(past.verified.at(-1))})` : null,
    past?.fails ? plural(past.fails, 'wrong answer') : null,
    past?.lockouts ? plural(past.lockouts, 'lockout') : null,
    past?.young ? `blocked ${times(past.young)} as too new` : null,
  ].filter(Boolean);
  lines.push(`-# Before this: ${before.length ? before.join(' • ') : 'never tried to verify'}`);
  return lines;
}

function profileLines(ctx) {
  const { user, member, profile: p } = ctx;
  const animated = String(user.avatar ?? '').startsWith('a_');
  const banner = p?.banner ? (String(p.banner).startsWith('a_') ? 'animated banner' : 'custom banner') : null;
  const nitro = animated || !!banner; // animated avatars and custom banners need Nitro
  const pic = !user.avatar ? `Discord's default ${e('warning')}` : animated ? 'own picture, **animated**' : 'own picture';
  const look = [
    `**Avatar:** ${pic}`,
    banner ? `**Banner:** ${banner}` : Number.isInteger(p?.accent) ? `**Banner:** colour \`#${p.accent.toString(16).padStart(6, '0')}\`` : '**Banner:** none',
  ];
  const extras = [nitro ? '**Nitro**' : null, p?.decoration ? 'avatar decoration' : null, p?.nameplate ? 'nameplate' : null].filter(Boolean);
  const flags = MEMBER_FLAGS.filter(([bit]) => memberBits(member) & bit).map(([, name]) => name);
  if (member?.pending) flags.push('still has to accept the server rules screen');
  return [
    `### ${e('id')} Profile`,
    `${e('smile')} ${look.join(' • ')}${extras.length ? ` • ${extras.join(', ')}` : ''}`,
    p?.tag ? `${e('tag')} **Server tag:** \`${clean(trunc(p.tag.tag, 8))}\`${p.tag.guildId && p.tag.guildId === member?.guild?.id ? ` (**this server's tag** ${e('heart')})` : ' (another server\'s)'}` : null,
    `${e('trophy')} **Badges:** ${p?.badges?.length ? p.badges.join(', ') : 'none'}`,
    member?.nickname ? `${e('pencil')} **Nickname here:** \`${clean(member.nickname)}\`` : null,
    flags.length ? `${e('flag')} **Discord says:** ${flags.join(' • ')}` : null,
  ];
}

function inviteText(join) {
  if (!join) return '*not tracked* (they joined before invite tracking, or the bot was offline)';
  if (join.vanity) return `the vanity link${join.code ? ` \`discord.gg/${clean(join.code)}\`` : ''}`;
  if (join.inviterId) {
    const c = countFor(join.inviterId);
    return `\`${clean(join.code ?? '?')}\` by <@${join.inviterId}> (they've brought **${c.total}**${join.fake ? '; this one doesn\'t count: new account' : ''})`;
  }
  if (join.code) return `\`${clean(join.code)}\``;
  return '*unknown* (a one-time invite, Server Discovery, or the bot was offline)';
}

function arrivalLines(ctx) {
  const { seen, join } = ctx;
  let visits = `${e('sparkle')} **First time in the server**`;
  if (!seen) visits = `${e('restart')} **Earlier joins:** *not tracked* (they joined before the bot kept count)`;
  else if (seen.joins > 1) {
    visits = `${e('restart')} **Joined ${seen.joins} times**, left ${plural(seen.leaves ?? 0, 'time')} • first joined ${ts(seen.firstJoin, 'D')}${seen.lastLeave ? ` • last left ${ts(seen.lastLeave)}` : ''}`;
  }
  return [`### ${e('invite')} How they got here`, `${e('link')} **Invite:** ${inviteText(join)}`, visits];
}

function historyLines(ctx) {
  const { warns = [], cases = [], tickets = [], fivem = [] } = ctx;
  const last = cases.at(-1);
  const lines = [`### ${e('list')} History`];
  lines.push(warns.length || cases.length
    ? `${e('hammer')} **Moderation:** ${plural(warns.length, 'warning')} • ${plural(cases.length, 'case')}${last ? ` • last: **${clean(last.type)}** ${ts(last.at)} "${clean(trunc(last.reason ?? 'no reason', 60))}"` : ''}`
    : `${e('check')} **Moderation:** clean, no warnings or cases`);
  if (tickets.length) lines.push(`${e('ticket')} **Open tickets:** ${tickets.slice(0, 5).map((t) => `#${t.number ?? '?'} (${clean(t.type ?? 'ticket')})`).join(', ')}`);
  if (!fivem.length) {
    lines.push(`${e('gamepad')} **FiveM:** no FiveM account has joined with this Discord linked yet`);
  } else {
    const r = fivem[0];
    lines.push(`${e('gamepad')} **FiveM:** \`${clean(trunc(r.names?.[0] ?? r.key ?? '?', 28))}\` ${r.online ? `${e('online')} **in the city now**` : `seen ${ts(r.lastSeen ?? r.firstSeen)}`}${fivem.length > 1 ? ` • **${fivem.length} accounts**` : ''}`);
    lines.push(`-# ${historySummary(r)}`);
  }
  return lines;
}

/**
 * The log card for one verification event.
 *   kind  – 'verified' | 'failed' | 'locked' | 'young'
 *   check – { asked, clicked, attempt, solveMs, wrong, firstPressAt, sinceJoinMs, lockedUntil, number, roleId,
 *             removedRoleId, needDays, canAt }
 */
export function verifyLogCard(kind, title, ctx, check = {}) {
  const { user, member } = ctx;
  const risk = riskOf(ctx, check);
  const card = logCard('verification', title, ICONS[kind] ?? 'shieldcheck', RISK[risk.level].color);
  const now = Date.now();
  const age = now - user.createdTimestamp;
  if (kind === 'verified') {
    card.text(`-# Verified member **#${check.number ?? db.verify.verified}** • ${plural(verifiedWithin(864e5), 'person', 'people')} verified in the last 24 hours`);
  }
  const pos = joinPosition(member);
  card.section([
    `### ${clean(member?.displayName ?? user.globalName ?? user.username)}`,
    `${user} \`${clean(user.username)}\`${user.globalName && user.globalName !== user.username ? ` • display name **${clean(user.globalName)}**` : ''}`,
    `${e('calendar')} **Account made** ${ts(user.createdTimestamp, 'D')} • **${ageText(age)} old**${age < 7 * 864e5 ? ` ${e('warning')}` : ''}`,
    member?.joinedTimestamp
      ? `${e('join')} **Joined** ${ts(member.joinedTimestamp, 'f')}${pos ? ` • member **#${pos}** of ${member.guild?.memberCount ?? '?'}` : ''}`
      : `${e('join')} **Joined:** *unknown*`,
    kind === 'verified' && check.sinceJoinMs != null ? `${e('clock')} **Verified ${secs(check.sinceJoinMs)} after joining**` : null,
  ], { thumbnail: avatar(user) });
  card.sep().text(riskLines(risk, ctx, check));
  card.sep().text(checkLines(kind, check, ctx.past));
  card.sep().text(profileLines(ctx));
  card.sep().text(arrivalLines(ctx));
  card.sep().text(historyLines(ctx));
  card.buttons(...userButtons(user.id), ...(ctx.fivem?.[0]?.key ? playerButtons({ key: ctx.fivem[0].key }) : []));
  card.text(`-# User ID ${user.id}`);
  return card;
}
