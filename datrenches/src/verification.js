// Button verification with an emoji "click the right icon" check, account-age gate,
// lockout after repeated failures, optional "unverified" role on join, and logs.
// makeVerification() builds one panel + check. The main bot's is below (/setup verify in your community server);
// the staff bot has its own in src/staffVerify.js: there, passing the check sends a join request that someone with
// the approver role (management) or a higher role must accept before the staff role is given.
// The main bot's logs are the detailed ones (src/verifyLog.js: profile, history, risk rating).
import {
  ButtonStyle, Events, MessageFlags, PermissionFlagsBits, SnowflakeUtil,
} from 'discord.js';
import { config } from './config.js';
import { db, save } from './store.js';
import { e } from './emojis.js';
import { logCard, sendLog } from './logs.js';
import { rulesLink } from './rules.js';
import { liveInfo, serverEvents } from './status.js';
import {
  btn, Card, Colors, linkBtn, notice, reply, theme, v2,
} from './ui.js';
import {
  avatar, clean, dur, isWebLink, shuffle, ts, userLine,
} from './util.js';
import {
  secs, trackVerify, verifiedWithin, verifyContext, verifyLogCard,
} from './verifyLog.js';

const POOL = {
  crown: 'crown', heart: 'heart', bolt: 'lightning bolt', sparkle: 'sparkle', gamepad: 'game controller', key: 'key',
  cube: 'box', megaphone: 'megaphone', clock: 'clock', mail: 'envelope', skull: 'skull', lock: 'padlock', calendar: 'calendar',
};

const MAIN_TITLES = {
  verified: 'Member Verified', failed: 'Verification Failed', locked: 'Verification Locked Out',
  young: 'Blocked: Account Too New', error: 'Verification Error',
  requested: 'Join Request', accepted: 'Join Request Accepted', denied: 'Join Request Denied',
};

const DENY_WAIT = 24 * 3600_000; // after a denied join request, wait this long before asking again

/** Someone we can't fetch any more (left Discord): enough to show them on a request card */
const ghost = (id) => ({
  id, username: id, createdTimestamp: Number(SnowflakeUtil.timestampFrom(id)), toString: () => `<@${id}>`, send: null,
});

/**
 * One verification panel and its check. Every bot that verifies people makes its own (own buttons, own saved
 * settings, own lockouts).
 *   prefix      – custom ID prefix of its buttons ('verify' on the main bot)
 *   state       – () => its saved settings: { channelId, messageId, roleId, unverifiedRoleId?, minAccountAgeDays, verified }
 *   look        – (v, guild) => { title, subtitle, lines, counted(n), welcome(role), tip(role) }: the panel and the
 *                 "you're in" message. Optional: steps / after (more panel lines), links (link buttons under it),
 *                 stats(v, guild) (the line at the bottom), success({ user, member, roleId, number, solveMs, guild })
 *                 (the whole "you're in" card)
 *   rich        – the detailed logs of src/verifyLog.js (who they are, the check, their history, a risk rating)
 *   titles      – log card titles (see MAIN_TITLES)
 *   defaultRole – (guild) => the role to give when /setup verify has no role: option (null: the option is required)
 *   repost      – on startup, post the panel again when its message was deleted
 *   approval    – passing the check sends a join request to v.requestsChannelId instead of giving the role. Someone with
 *                 v.approverRoleId or a higher role (or Administrator) accepts or denies it there. Pending requests are
 *                 saved in v.requests (userId -> { n, at, joinedAt, channelId, messageId }), denials in v.denied.
 *                 { defaultApprover: (guild) => role } picks the approver role when /setup verify has no approver_role:.
 *   pass        – (interaction, client, { solveMs, wrong, asked, firstPressAt }) => what happens once they click the
 *                 right icon, instead of giving the role straight away (the faction bot asks for their character's name)
 *   logType     – where its logs go ('verification'; the faction bot's go to 'faction_verify')
 * The cards use the colours of the bot that runs it (theme(): purple, red on the faction bot). look() may give
 * buttonStyle for the panel's Verify button.
 */
export function makeVerification({
  prefix, state, look, titles = MAIN_TITLES, defaultRole = null, repost = false, approval = null, rich = false, pass = null,
  logType = 'verification',
}) {
  const challenges = new Map(); // userId -> { nonce, answer, picks, shownAt, expires }
  const failures = new Map(); // userId -> { count, first }
  const lockouts = new Map(); // userId -> until
  const pressed = new Map(); // userId -> when they first pressed Verify this time (for the log)
  const wrongSoFar = (userId) => {
    const f = failures.get(userId);
    return f && Date.now() - f.first < 600_000 ? f.count : 0;
  };

  function panel(guild = null) {
    const v = state();
    const l = look(v, guild);
    const card = new Card(theme().primary).banner();
    card.title(l.title, 'shieldcheck', l.subtitle).sep().text(l.lines);
    if (l.steps?.length) card.text(['### How it works', ...l.steps]);
    if (l.after?.length) card.text(['### Once you\'re in', ...l.after]);
    card.sep().section(
      `${e('key')} **Ready?** Hit the button →${v.minAccountAgeDays ? `\n-# Accounts must be at least ${v.minAccountAgeDays} day(s) old.` : ''}`,
      { button: btn(`${prefix}:start`, 'Verify', { style: l.buttonStyle ?? ButtonStyle.Primary, emoji: 'shieldcheck' }) },
    );
    if (l.links?.length) card.buttons(...l.links);
    card.text(`-# ${e('users')} ${l.stats ? l.stats(v, guild) : l.counted(v.verified)}`);
    return card;
  }

  let panelTimer = null;
  function refreshPanel(client) {
    clearTimeout(panelTimer);
    panelTimer = setTimeout(async () => {
      const v = state();
      if (!v.channelId || !v.messageId) return;
      const channel = await client.channels.fetch(v.channelId).catch(() => null);
      const msg = await channel?.messages.fetch(v.messageId).catch(() => null);
      await msg?.edit(v2(panel(channel?.guild ?? null))).catch(() => null);
    }, 30_000);
    panelTimer.unref?.();
  }

  function challengeCard(userId) {
    const picks = shuffle(Object.keys(POOL)).slice(0, 5);
    const answer = Math.floor(Math.random() * picks.length);
    const nonce = Math.random().toString(36).slice(2, 8);
    const expires = Date.now() + 120_000;
    challenges.set(userId, {
      nonce, answer, picks, shownAt: Date.now(), expires,
    });
    const left = 3 - wrongSoFar(userId);
    return new Card(theme().primary)
      .title('Quick check', 'shield', 'Only you can see this')
      .text(`Click the **${POOL[picks[answer]]}** below.\n-# ${left} ${left === 1 ? 'try' : 'tries'} left • expires ${ts(expires)}`)
      .buttons(picks.map((p, i) => btn(`${prefix}:pick:${nonce}:${i}`, null, { emoji: p })));
  }

  /** The detailed log (rich): who they are, how the check went, their history and a risk rating */
  async function richLog(client, kind, user, member, check) {
    const ctx = await verifyContext(client, user, member); // their history from before this, for the log
    if (kind === 'verified') trackVerify(user.id, 'verified');
    else if (kind === 'young') trackVerify(user.id, 'young');
    else trackVerify(user.id, 'fails');
    if (kind === 'locked') trackVerify(user.id, 'lockouts');
    return sendLog(client, 'verification', verifyLogCard(kind, titles[kind], ctx, check));
  }

  /** Re-render the posted panel on startup (picks up brand-name or emoji changes); with repost, a deleted panel comes back. */
  async function ready(client) {
    const v = state();
    if (!v.channelId || (!v.messageId && !repost)) return;
    const channel = await client.channels.fetch(v.channelId).catch(() => null);
    if (!channel) return;
    if (v.messageId) {
      const gone = await channel.messages.edit(v.messageId, v2(panel(channel.guild ?? null))).then(() => false, (err) => err?.code === 10008);
      if (!gone || !repost) return;
    }
    if (!channel.isTextBased?.()) return;
    const msg = await channel.send(v2(panel(channel.guild ?? null))).catch((err) => {
      console.warn(`[verify] Could not post the verification panel in #${channel.name ?? channel.id}: ${err.message}`);
      return null;
    });
    if (!msg) return;
    v.messageId = msg.id;
    save();
  }

  // ── Join requests (approval) ──
  const approvers = (v) => (v.approverRoleId ? `<@&${v.approverRoleId}> or higher` : 'an admin');

  /** The approver role or any role above it, Administrator, or the server owner */
  function mayApprove(interaction, v) {
    if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) || interaction.user.id === interaction.guild?.ownerId) return true;
    const role = v.approverRoleId ? interaction.guild?.roles.cache.get(v.approverRoleId) : null;
    return !!role && (interaction.member?.roles?.highest?.position ?? -1) >= role.position;
  }

  /** Their join request that's still waiting (one whose message was deleted no longer counts) */
  async function pendingRequest(client, v, userId) {
    const req = v.requests?.[userId];
    if (!req) return null;
    const there = await client.channels.fetch(req.channelId)
      .then((ch) => ch.messages.fetch(req.messageId))
      .then(() => true, (err) => ![10003, 10008].includes(err?.code));
    if (there) return req;
    delete v.requests[userId];
    save();
    return null;
  }

  function requestCard(v, user, req, outcome = null) {
    const color = !outcome ? theme().primary : outcome.accepted ? theme().ok : theme().error;
    const card = new Card(color).title(`Join request #${req.n}`, 'mail', outcome ? undefined : 'Waiting for an answer');
    card.section([
      `${e('staff')} ${userLine(user)} wants <@&${v.roleId}>`,
      `${e('calendar')} **Account age:** ${dur(Date.now() - user.createdTimestamp)}`,
      `${e('clock')} **Joined the server:** ${req.joinedAt ? ts(req.joinedAt) : '?'} • asked ${ts(req.at)}`,
    ], { thumbnail: avatar(user) });
    if (outcome) return card.text(outcome.text);
    return card
      .buttons(
        btn(`${prefix}:accept:${user.id}`, 'Accept', { style: ButtonStyle.Success, emoji: 'check' }),
        btn(`${prefix}:deny:${user.id}`, 'Deny', { style: ButtonStyle.Danger, emoji: 'cross' }),
      )
      .text(`-# ${approvers(v)} can accept or deny • they passed the verify check`);
  }

  /** Passed the check: post their join request for the approvers (pinging the approver role once) */
  async function askApproval(interaction, client, v) {
    await interaction.deferUpdate();
    const user = interaction.user;
    failures.delete(user.id);
    const req = { n: (v.requestCounter ?? 0) + 1, at: Date.now(), joinedAt: interaction.member?.joinedTimestamp ?? null };
    const channel = v.requestsChannelId ? await client.channels.fetch(v.requestsChannelId).catch(() => null) : null;
    const msg = channel?.isTextBased?.()
      ? await channel.send({ ...v2(requestCard(v, user, req)), allowedMentions: { roles: v.approverRoleId ? [v.approverRoleId] : [] } }).catch(() => null)
      : null;
    if (!msg) {
      await interaction.editReply(v2(notice('error', 'Couldn\'t send your request', 'Please tell a member of management: I can\'t post in the join requests channel.')));
      return sendLog(client, logType, logCard(logType, titles.error, 'warning')
        .text(`${e('staff')} ${userLine(user)} passed the check, but I couldn't post their join request ${v.requestsChannelId ? `in <#${v.requestsChannelId}>` : '(no requests channel: run `/setup verify` again)'}.`));
    }
    v.requestCounter = req.n;
    (v.requests ??= {})[user.id] = { ...req, channelId: channel.id, messageId: msg.id };
    save();
    await interaction.editReply(v2(new Card(theme().ok).title('Request sent', 'mail')
      .text(`You passed the check ${e('sparkle')} Your request is with ${approvers(v)} now. You'll get <@&${v.roleId}> as soon as one of them accepts it, and I'll send you a DM.`)));
    return sendLog(client, logType, logCard(logType, titles.requested, 'mail')
      .section([
        `${e('staff')} ${userLine(user)}`,
        `${e('calendar')} **Account age:** ${dur(Date.now() - user.createdTimestamp)}`,
        `${e('mail')} Request #${req.n} in <#${channel.id}>, waiting for ${approvers(v)}`,
      ], { thumbnail: avatar(user) }));
  }

  /** Accept or Deny on a join request */
  async function decide(interaction, client, what, userId) {
    const v = state();
    if (!mayApprove(interaction, v)) {
      return interaction.reply(v2(notice('error', 'Not allowed', `Only ${approvers(v)} can accept or deny join requests.`), { ephemeral: true }));
    }
    const req = v.requests?.[userId];
    if (!req) return interaction.reply(v2(notice('info', 'Already answered', 'Someone already accepted or denied this request.'), { ephemeral: true }));
    delete v.requests[userId]; // taken: a second click at the same moment finds nothing
    await interaction.deferUpdate();
    const user = (await client.users.fetch(userId).catch(() => null)) ?? ghost(userId);
    const by = interaction.user;
    const guildName = clean(interaction.guild.name);

    if (what === 'deny') {
      (v.denied ??= {})[userId] = { at: Date.now(), by: by.id };
      save();
      await interaction.editReply(v2(requestCard(v, user, req, { accepted: false, text: `${e('cross')} **Denied** by ${by} ${ts(Date.now())}` })));
      await user.send?.(v2(notice('warn', 'Request turned down', `Your request in **${guildName}** was turned down. You can ask again ${ts(Date.now() + DENY_WAIT)}.`))).catch(() => null);
      return sendLog(client, logType, logCard(logType, titles.denied, 'cross')
        .section([`${e('staff')} ${userLine(user)}`, `${e('cross')} Request #${req.n} denied by ${userLine(by)}`], { thumbnail: avatar(user) }));
    }

    const member = await interaction.guild.members.fetch(userId).catch(() => null);
    if (!member) {
      save();
      return interaction.editReply(v2(requestCard(v, user, req, { accepted: false, text: `${e('info')} They left the server before anyone answered.` })));
    }
    try {
      await member.roles.add(v.roleId, `Join request accepted by ${by.username}`);
    } catch {
      v.requests[userId] = req; // still waiting
      save();
      return interaction.followUp(v2(notice('error', 'Couldn\'t give the role', `Move my role above <@&${v.roleId}> in Server Settings → Roles, then press **Accept** again.`), { ephemeral: true }));
    }
    if (v.denied) delete v.denied[userId];
    v.verified += 1;
    save();
    refreshPanel(client);
    await interaction.editReply(v2(requestCard(v, user, req, { accepted: true, text: `${e('check')} **Accepted** by ${by} ${ts(Date.now())}` })));
    const roleName = clean(interaction.guild.roles.cache.get(v.roleId)?.name ?? 'new');
    await user.send?.(v2(new Card(theme().ok).title('You\'re in!', 'check')
      .text(`Your request in **${guildName}** was accepted by **${clean(by.username)}** ${e('sparkle')} You now have the **${roleName}** role.`))).catch(() => null);
    return sendLog(client, logType, logCard(logType, titles.accepted, 'shieldcheck')
      .section([`${e('staff')} ${userLine(user)}`, `${e('check')} Request #${req.n} accepted by ${userLine(by)} • verified #${v.verified}`], { thumbnail: avatar(user) }));
  }

  // ── The check ──
  async function start(interaction, client) {
    const v = state();
    const member = interaction.member;
    const fromEphemeral = interaction.message?.flags?.has(MessageFlags.Ephemeral);
    const send = (card) => (fromEphemeral ? interaction.update(v2(card)) : interaction.reply(v2(card, { ephemeral: true })));

    if (!v.roleId || !interaction.guild.roles.cache.has(v.roleId)) return send(notice('error', 'Not set up', 'Staff need to run `/setup verify` again.'));
    if (member.roles.cache.has(v.roleId)) return send(notice('info', 'Already verified', 'You\'re all set — enjoy the server!'));
    if (approval && !mayApprove(interaction, v)) {
      const waiting = await pendingRequest(client, v, member.id);
      if (waiting) return send(notice('info', 'Waiting for an answer', `Your request from ${ts(waiting.at)} is with ${approvers(v)}. You'll get <@&${v.roleId}> as soon as one of them accepts it.`));
      const denied = v.denied?.[member.id];
      if (denied && Date.now() - denied.at < DENY_WAIT) {
        return send(notice('warn', 'Request turned down', `Your last request was turned down ${ts(denied.at)}. You can ask again ${ts(denied.at + DENY_WAIT)}.`));
      }
    }
    const locked = lockouts.get(member.id);
    if (locked > Date.now()) return send(notice('warn', 'Slow down', `Too many wrong answers. Try again ${ts(locked)}.`));

    const age = Date.now() - interaction.user.createdTimestamp;
    if (v.minAccountAgeDays && age < v.minAccountAgeDays * 864e5) {
      const canAt = interaction.user.createdTimestamp + v.minAccountAgeDays * 864e5;
      await send(notice('error', 'Account too new', `Your Discord account must be at least **${v.minAccountAgeDays} day(s)** old to join. You can verify ${ts(canAt)}.`));
      if (rich) return richLog(client, 'young', interaction.user, member, { needDays: v.minAccountAgeDays, canAt });
      return sendLog(client, logType, logCard(logType, titles.young, 'noentry')
        .section([`${e('staff')} ${userLine(interaction.user)}`, `${e('calendar')} **Account age:** ${dur(age)} (needs ${v.minAccountAgeDays}d)`], { thumbnail: avatar(interaction.user) }));
    }
    const first = pressed.get(member.id);
    if (!first || Date.now() - first > 30 * 60_000) pressed.set(member.id, Date.now());
    return send(challengeCard(member.id));
  }

  async function pick(interaction, client, nonce, index) {
    const v = state();
    const ch = challenges.get(interaction.user.id);
    if (!ch || ch.nonce !== nonce || ch.expires < Date.now()) {
      return interaction.update(v2(notice('warn', 'Check expired', 'Press **Verify** on the panel to get a new one.')));
    }
    challenges.delete(interaction.user.id);
    const solveMs = Date.now() - (ch.shownAt ?? Date.now());
    const asked = POOL[ch.picks?.[ch.answer]] ?? null;

    if (Number(index) !== ch.answer) {
      const count = wrongSoFar(interaction.user.id) + 1;
      const f = failures.get(interaction.user.id);
      failures.set(interaction.user.id, { count, first: f && count > 1 ? f.first : Date.now() });
      let lockedUntil = null;
      if (count >= 3) {
        lockedUntil = Date.now() + 600_000;
        lockouts.set(interaction.user.id, lockedUntil);
        failures.delete(interaction.user.id);
      }
      const clicked = POOL[ch.picks?.[Number(index)]] ?? null;
      const which = asked && clicked ? `That was the **${clicked}**, not the **${asked}**. ` : 'That wasn\'t the right one. ';
      const card = new Card(theme().error).title('Not quite', 'cross')
        .text(lockedUntil ? `${which}Too many wrong answers: try again ${ts(lockedUntil)}.` : `${which}**${3 - count}** ${3 - count === 1 ? 'try' : 'tries'} left.`);
      if (!lockedUntil) card.buttons(btn(`${prefix}:start`, 'Try again', { style: ButtonStyle.Primary, emoji: 'restart' }));
      await interaction.update(v2(card));
      if (rich) {
        return richLog(client, lockedUntil ? 'locked' : 'failed', interaction.user, interaction.member, {
          asked, clicked, attempt: count, solveMs, lockedUntil, firstPressAt: pressed.get(interaction.user.id) ?? null,
        });
      }
      return sendLog(client, logType, logCard(logType, lockedUntil ? titles.locked : titles.failed, 'cross')
        .section([`${e('staff')} ${userLine(interaction.user)}`, `${e('warning')} Wrong answer (${count}/3)${lockedUntil ? ` — locked until ${ts(lockedUntil)}` : ''}`, `${e('calendar')} **Account age:** ${dur(Date.now() - interaction.user.createdTimestamp)}`], { thumbnail: avatar(interaction.user) }));
    }

    // approvers themselves get in straight away; everyone else waits for one of them
    if (approval && !mayApprove(interaction, v)) return askApproval(interaction, client, v);

    const wrong = wrongSoFar(interaction.user.id);
    if (pass) { // one more step before the role (the faction bot asks for their character's name)
      failures.delete(interaction.user.id);
      const firstPressAt = pressed.get(interaction.user.id) ?? null;
      pressed.delete(interaction.user.id);
      return pass(interaction, client, {
        solveMs, wrong, asked, firstPressAt,
      });
    }
    let removed = false;
    await interaction.deferUpdate(); // role changes are two API calls — don't risk the 3 second limit
    try {
      await interaction.member.roles.add(v.roleId, 'Passed verification');
      if (v.unverifiedRoleId && interaction.member.roles.cache.has(v.unverifiedRoleId)) {
        removed = await interaction.member.roles.remove(v.unverifiedRoleId, 'Passed verification').then(() => true, () => false);
      }
    } catch {
      await interaction.editReply(v2(notice('error', 'Couldn\'t give you the role', 'Please tell a staff member — my role needs to be above the verified role.')));
      return sendLog(client, logType, logCard(logType, titles.error, 'warning')
        .text(`${e('staff')} ${userLine(interaction.user)} passed, but I couldn't add <@&${v.roleId}>. Move my role above it.`));
    }
    failures.delete(interaction.user.id);
    v.verified += 1;
    save();
    refreshPanel(client);
    const firstPressAt = pressed.get(interaction.user.id) ?? null;
    pressed.delete(interaction.user.id);

    const l = look(v, interaction.guild);
    await interaction.editReply(v2(l.success
      ? l.success({
        user: interaction.user, member: interaction.member, roleId: v.roleId, number: v.verified, solveMs, guild: interaction.guild,
      })
      : new Card(theme().ok).title('You\'re verified!', 'check').text(l.welcome(`<@&${v.roleId}>`))));
    if (rich) {
      const joinedAt = interaction.member.joinedTimestamp;
      return richLog(client, 'verified', interaction.user, interaction.member, {
        asked, solveMs, wrong, firstPressAt, sinceJoinMs: joinedAt ? Date.now() - joinedAt : null,
        number: v.verified, roleId: v.roleId, removedRoleId: removed ? v.unverifiedRoleId : null,
      });
    }
    await sendLog(client, logType, logCard(logType, titles.verified, 'shieldcheck')
      .section([
        `${e('staff')} ${userLine(interaction.user)}`,
        `${e('calendar')} **Account age:** ${dur(Date.now() - interaction.user.createdTimestamp)}`,
        `${e('clock')} **Joined server:** ${interaction.member.joinedAt ? ts(interaction.member.joinedAt) : '?'} • verified #${v.verified}`,
      ], { thumbnail: avatar(interaction.user) }));
  }

  async function setup(interaction) {
    const channel = interaction.options.getChannel('channel', true);
    const role = defaultRole ? interaction.options.getRole('role') ?? defaultRole(interaction.guild) : interaction.options.getRole('role', true);
    const unverified = interaction.options.getRole('unverified_role');
    const minAge = interaction.options.getInteger('min_account_age_days') ?? 0;
    const guild = interaction.guild;
    const me = guild.members.me;
    const v = state();
    if (!role) return reply(interaction, 'error', 'Pick a role', 'Pick the role people get when they verify with the `role` option.');
    if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) return reply(interaction, 'error', 'Missing permission', 'I need **Manage Roles**.');
    if (role.managed || role.id === guild.id) return reply(interaction, 'error', 'Invalid role', 'Pick a normal role.');
    if (!role.editable || (unverified && !unverified.editable)) return reply(interaction, 'error', 'Role too high', 'Move my role **above** the verified/unverified roles in Server Settings → Roles.');
    let requests = null;
    let approver = null;
    if (approval) {
      requests = interaction.options.getChannel('requests_channel') ?? (v.requestsChannelId ? guild.channels.cache.get(v.requestsChannelId) ?? null : null);
      approver = interaction.options.getRole('approver_role') ?? guild.roles.cache.get(v.approverRoleId) ?? approval.defaultApprover?.(guild) ?? null;
      if (!requests) return reply(interaction, 'error', 'Pick a requests channel', 'Pick a channel only management can see with `requests_channel:`. Join requests are posted there to accept or deny.');
      if (requests.id === channel.id) return reply(interaction, 'error', 'Pick another requests channel', 'Join requests need a channel only management can see, not the panel\'s channel.');
      if (!approver) return reply(interaction, 'error', 'Pick who accepts', 'Pick the lowest role that may accept join requests with `approver_role:` (every role above it can too).');
      if (approver.position <= role.position) return reply(interaction, 'error', 'Pick a higher role', `${approver} must be above ${role}: everyone who gets in has ${role}, so they could let each other in.`);
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (v.channelId && v.messageId) {
      const old = await interaction.client.channels.fetch(v.channelId).catch(() => null);
      await old?.messages.delete(v.messageId).catch(() => null);
    }
    Object.assign(v, { channelId: channel.id, roleId: role.id, unverifiedRoleId: unverified?.id ?? null, minAccountAgeDays: minAge });
    if (approval) Object.assign(v, { requestsChannelId: requests.id, approverRoleId: approver.id });
    const msg = await channel.send(v2(panel(guild)));
    v.messageId = msg.id;
    save();
    const publicRequests = approval && requests.permissionsFor?.(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel);
    await interaction.editReply(v2(notice('ok', 'Verification panel posted', [
      `${e('hash')} ${channel} • ${e('tag')} gives ${role}${unverified ? ` • removes ${unverified}` : ''}`,
      approval ? `${e('mail')} ${approver} or higher accept each join request in ${requests}` : null,
      publicRequests ? `${e('warning')} Everyone can see ${requests}: hide it from @everyone so only ${approver} or higher see the requests.` : null,
      minAge ? `${e('calendar')} Accounts younger than **${minAge} day(s)** are blocked` : null,
      `-# ${look(v).tip(role)}`,
    ].filter(Boolean).join('\n'))));
  }

  return {
    panel,
    ready,
    setup,
    refresh: refreshPanel,
    onComponent: {
      [prefix]: (interaction, client, [what, a, b]) => {
        if (what === 'pick') return pick(interaction, client, a, b);
        if (approval && (what === 'accept' || what === 'deny')) return decide(interaction, client, what, a);
        return start(interaction, client);
      },
    },
  };
}

// ── The main bot's verification (your community server) ──
const num = (n) => Number(n ?? 0).toLocaleString('en-US');
/** The store: STORE_URL, else the store link saved with /setup vouch store: (only a real web address) */
const storeLink = () => [config.fivem.storeUrl, db.vouch?.storeUrl].find(isWebLink) ?? null;
const storeBtn = () => (storeLink() ? linkBtn(storeLink(), 'Store', 'cart') : null);

/** The line at the bottom of the panel: members, verified, today, and whether the city is up */
function panelStats(v, guild) {
  const live = liveInfo();
  const day = verifiedWithin(864e5);
  return [
    guild?.memberCount ? `${num(guild.memberCount)} members` : null,
    `${num(v.verified)} verified`,
    day ? `${num(day)} in the last 24h` : null,
    live.known ? (live.online ? `${e('online')} the city is online` : `${e('offline')} the city is offline`) : null,
  ].filter(Boolean).join(' • ');
}

/** What a new member sees after the check: welcome, where to go next, Connect / Rules / Store */
function doneCard({
  user, member, roleId, number, solveMs, guild,
}) {
  const live = liveInfo();
  const rules = rulesLink(guild?.id ?? config.guildId);
  const card = new Card(Colors.light).section([
    `## ${e('check')} You're verified!`,
    `Welcome to **${clean(config.brand)}**, **${clean(member?.displayName ?? user.globalName ?? user.username)}** ${e('sparkle')} You now have <@&${roleId}>.`,
    `-# Verified member **#${num(number)}**${solveMs != null ? ` • you got it in ${secs(solveMs)}` : ''}`,
  ], { thumbnail: avatar(user) });
  const city = live.known ? (live.online ? `It's **online** with **${live.players}/${live.max || '?'}** playing. ` : 'It\'s **offline** right now. ') : '';
  const next = [
    rules ? `${e('file')} **Read the rules** in <#${rules.channelId}>: they keep the city fun for everyone` : null,
    db.status.channelId ? `${e('online')} **Is the city up?** ${city}Live status and restarts are in <#${db.status.channelId}>` : null,
    config.fivem.joinCode ? `${e('gamepad')} **Jump in:** press **Connect** below to join the city in FiveM` : null,
    db.tickets.channelId ? `${e('ticket')} **Need help?** Open a ticket in <#${db.tickets.channelId}>` : null,
  ].filter(Boolean);
  if (next.length) card.sep().text(['### What\'s next', ...next]);
  card.buttons(
    config.fivem.joinCode ? linkBtn(`https://cfx.re/join/${config.fivem.joinCode}`, 'Connect', 'gamepad') : null,
    rules ? linkBtn(rules.url, 'Rules', 'file') : null,
    storeBtn(),
  );
  return card;
}

const main = makeVerification({
  prefix: 'verify',
  state: () => db.verify,
  rich: true,
  look: (v, guild) => {
    const rules = rulesLink(guild?.id ?? config.guildId);
    return {
      title: `Welcome to ${config.brand}`,
      subtitle: 'Verification required • takes about 5 seconds',
      lines: [
        'To unlock the server, press **Verify** and click the icon it asks for. One click and you\'re in.',
        `-# ${e('shield')} This keeps raid bots and spam accounts out of the city.`,
      ],
      steps: [
        `**1.** Read the rules${rules ? ` in <#${rules.channelId}>` : ''}`,
        '**2.** Press **Verify** below',
        '**3.** Click the icon it names, and every channel opens up',
      ],
      after: [
        `${e('chat')} The community chats and voice channels`,
        db.status.channelId ? `${e('online')} Live server status, restarts and how to connect` : null,
        db.tickets.channelId ? `${e('ticket')} Tickets for help, reports and appeals` : null,
        `${e('gift')} Giveaways, announcements and events`,
      ].filter(Boolean),
      links: [
        rules ? linkBtn(rules.url, 'Read the rules', 'file') : null,
        storeBtn(),
      ].filter(Boolean),
      stats: panelStats,
      counted: (n) => `${n} member${n === 1 ? '' : 's'} verified`,
      welcome: (role) => `Welcome to **${config.brand}** ${e('sparkle')} You now have ${role}.`,
      success: doneCard,
      tip: () => 'Tip: hide your other channels from @everyone and show them to the verified role.',
    };
  },
});

export const { panel, ready } = main;

export function register(client) {
  client.on(Events.GuildMemberAdd, async (member) => {
    const id = db.verify.unverifiedRoleId;
    if (id && !member.user.bot && member.guild.roles.cache.has(id)) await member.roles.add(id, 'Unverified').catch(() => null);
  });
  // the panel says whether the city is up
  serverEvents.on('online', () => main.refresh(client));
  serverEvents.on('offline', () => main.refresh(client));
  serverEvents.on('checked', () => main.refresh(client)); // the first check after a restart
}

export const onCommand = { 'setup.verify': main.setup };
export const onComponent = main.onComponent;
