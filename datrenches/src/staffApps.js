// Staff applications: a panel in your community server that management opens and closes, and the applications in your
// staff Discord.
//  • The panel (main bot) sits in the channel called staff-application(s): the first start posts it there by itself,
//    and /setup staffapps channel: moves it. Open: an Apply button and a few questions. Closed: the button is greyed out.
//  • Each application goes to 📝》staff-applications in your staff Discord (staff bot). It's made by itself next to
//    📥》staff-requests, with the same permissions (management and higher); /setup staffapps there picks another channel.
//    Management (the role that accepts staff join requests) or any higher role, Administrator or the server owner
//    accepts or denies it; the applicant gets a DM from the main bot (denied: the reason, if one was given, and when
//    they can apply again). No role is handed out: management takes it from there.
//  • The card at the bottom of 📝》staff-applications opens and closes applications, edits the questions and shows the
//    form. Admins can also use /setup staffapps open: in your community server. Applications start closed.
//  • One application at a time; after a denial they wait 7 days (/setup staffapps wait_days: picks another).
import {
  ButtonStyle, ChannelType, Events, LabelBuilder, MessageFlags, ModalBuilder, OverwriteType, PermissionFlagsBits,
  TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { config, mainGuild } from './config.js';
import { e, withEmojiSet } from './emojis.js';
import { mainClient, staffBot, staffServers } from './logs.js';
import { historySummary, recordsForDiscord } from './staff.js';
import { db, save } from './store.js';
import {
  btn, Card, Colors, notice, reply, v2,
} from './ui.js';
import {
  avatar, clean, quote, trunc, ts,
} from './util.js';

const P = PermissionFlagsBits;
const S = () => db.staffApps;
const DAY = 864e5;
const KEEP = 1000; // applications remembered
const ACCEPTED_DAYS = 30; // someone who was accepted can't send another application for this long
const REVIEW_NAME = '📝》staff-applications';
// the form: at most 5 questions of at most 45 characters ("Edit questions" on the card in the staff Discord changes them)
const DEFAULT_QUESTIONS = [
  { label: 'How old are you, and what is your timezone?', short: true, max: 60, placeholder: 'e.g. 19, GMT' },
  { label: 'Your in-game name, and how long you\'ve played', short: true, max: 100, placeholder: 'e.g. Tyrone Banks, 3 months' },
  { label: 'Your staff experience', hint: 'Servers you were staff on, your rank there, and for how long' },
  { label: 'Why do you want to be staff here?', hint: 'What would you bring to the team?' },
  { label: 'A player breaks a rule. What do you do?', hint: 'Walk us through how you would handle it' },
];
// what the staff bot needs in the channel it makes for the applications
const BOT_PERMS = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.EmbedLinks, P.AttachFiles, P.UseExternalEmojis];
const busy = new Set(); // people sending, and applications being answered, right now (double clicks)
let mainBot = null; // the main bot's client (the staff bot reaches it through logs.js)

const main = () => mainBot ?? mainClient();
/** Your community server (the main bot's), or null while the main bot isn't online yet */
const communityServer = () => mainGuild(main());
const bare = (name) => String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const field = (i, id) => {
  try {
    return i.fields.getTextInputValue(id)?.trim() || null;
  } catch {
    return null;
  }
};
const questions = () => (Array.isArray(S().questions) && S().questions.length ? S().questions : DEFAULT_QUESTIONS).slice(0, 5);
const waitDays = () => (Number.isFinite(S().waitDays) ? S().waitDays : 7);
const days = (n) => `${n} day${n === 1 ? '' : 's'}`;
const appsOf = (userId) => Object.values(S().apps).filter((a) => a.userId === userId);
const openAppOf = (userId) => appsOf(userId).find((a) => a.status === 'pending') ?? null;
const count = (status) => Object.values(S().apps).filter((a) => a.status === status).length;

/** Keep the newest KEEP applications (ids count up, so the first keys are the oldest) */
function trim(list) {
  const keys = Object.keys(list);
  if (keys.length > KEEP) for (const k of keys.slice(0, keys.length - KEEP)) delete list[k];
}

/** What stops them from applying again: { until, app } (an answer whose wait isn't over), or null */
function waitingAfter(userId) {
  let found = null;
  for (const a of appsOf(userId)) {
    const wait = a.status === 'denied' ? waitDays() : a.status === 'accepted' ? ACCEPTED_DAYS : null;
    if (wait === null || !a.reviewedAt) continue;
    const until = a.reviewedAt + wait * DAY;
    if (until > Date.now() && (!found || until > found.until)) found = { until, app: a };
  }
  return found;
}

// ── Who answers them (in your staff Discord) ──────────────────
/** The lowest role that may answer, open and close applications: the one that accepts staff join requests, or "management" */
function approverRole(guild) {
  const id = db.staffVerify?.approverRoleId;
  return (id && guild?.roles?.cache?.get(id))
    || guild?.roles?.cache?.find((r) => !r.managed && r.id !== guild.id && String(r.name ?? '').trim().toLowerCase() === 'management')
    || null;
}
/** "@management or higher" (mention: false spells the name out, for your community server) */
function managers(guild, { mention = true } = {}) {
  const role = approverRole(guild);
  if (!role) return 'admins';
  return mention ? `${role} or higher` : `**@${clean(role.name)}** or higher`;
}
/** That role or any role above it, Administrator, or the server owner */
function mayManage(i) {
  if (i.memberPermissions?.has(P.Administrator) || i.user.id === i.guild?.ownerId) return true;
  const role = approverRole(i.guild);
  return !!role && (i.member?.roles?.highest?.position ?? -1) >= role.position;
}

// ── The panel in your community server (main bot) ─────────────
export function staffAppsPanel() {
  const s = S();
  const n = questions().length;
  const card = new Card(Colors.primary).banner();
  card.title('Staff Applications', 'staff', `Join the ${config.brand} staff team`);
  card.sep();
  card.text(s.open
    ? [`### ${e('unlock')} Applications are open`, `Press **Apply** and answer ${n} question${n === 1 ? '' : 's'}. Management reads every application, and you get a **DM** with the answer.`]
    : [`### ${e('lock')} Applications are closed`, 'We aren\'t taking staff applications right now. The **Apply** button lights up here as soon as they open.']);
  card.text([
    `### ${e('info')} Before you apply`,
    '- Take your time: your answers are all management sees.',
    '- One application at a time.',
    `- Not accepted? You can apply again ${waitDays() ? `${days(waitDays())} later` : 'straight away'}.`,
    '- Keep your DMs open, so the answer reaches you.',
  ]);
  return card.buttons(s.open
    ? btn('sapp:apply', 'Apply', { style: ButtonStyle.Primary, emoji: 'file' })
    : btn('sapp:apply', 'Applications closed', { emoji: 'lock', disabled: true }));
}

/** Edit the posted panel (open/closed, questions). False when it can't be reached. */
async function refreshPanel() {
  const s = S();
  const m = main();
  if (!m || !s.channelId || !s.messageId) return false;
  const channel = await m.channels.fetch(s.channelId).catch(() => null);
  if (!channel) return false;
  return channel.messages.edit(s.messageId, withEmojiSet('main', () => v2(staffAppsPanel()))).then(() => true, () => false);
}

/** Post the panel in a channel and remove the old one (only once the new one is up). False when it couldn't be posted. */
async function postPanel(client, channel) {
  const s = S();
  const msg = await channel.send(withEmojiSet('main', () => v2(staffAppsPanel()))).catch(() => null);
  if (!msg) return false;
  if (s.channelId && s.messageId && s.messageId !== msg.id) {
    const before = await client.channels.fetch(s.channelId).catch(() => null);
    await before?.messages.delete(s.messageId).catch(() => null);
  }
  Object.assign(s, {
    guildId: channel.guild?.id ?? channel.guildId ?? null, channelId: channel.id, messageId: msg.id, autoPosted: true,
  });
  save();
  return true;
}

/** The channel called staff-application(s) in your community server */
const panelChannelIn = (guild) => [...(guild?.channels?.cache?.values() ?? [])]
  .find((c) => c.type === ChannelType.GuildText && /^staffapp(lication)?s?$/.test(bare(c.name))) ?? null;

/** The first start: the panel goes in the channel called staff-application(s), closed. Only once. */
async function autoPanel(client) {
  const channel = panelChannelIn(mainGuild(client));
  if (!channel) return null; // no such channel (yet): tried again on the next start
  const s = S();
  s.autoPosted = true; // only ever once, even if posting fails
  save();
  if (!await postPanel(client, channel)) return null;
  console.log(`[staffapps] Posted the staff application panel in #${channel.name} (applications are ${s.open ? 'open' : 'closed'})`);
  return channel;
}

/** A link to the panel, for your staff Discord (a #channel from another server doesn't show there) */
function panelLink() {
  const s = S();
  if (!s.channelId || !s.messageId) return null;
  const guild = communityServer();
  const name = guild?.channels?.cache?.get(s.channelId)?.name;
  return `[${name ? `#${clean(name)}` : 'the panel'}](https://discord.com/channels/${s.guildId ?? guild?.id ?? '@me'}/${s.channelId}/${s.messageId})`;
}

// ── Applying (main bot) ───────────────────────────────────────
/** The pop-up form. Long answers share the room a review card has (about 2700 characters for all answers). */
function applyForm(customId = 'sapp:send') {
  const list = questions();
  const shortRoom = list.filter((q) => q.short).reduce((n, q) => n + (q.max ?? 100), 0);
  const longs = list.filter((q) => !q.short).length;
  const longMax = Math.max(200, Math.min(1000, Math.floor((2700 - shortRoom) / Math.max(1, longs))));
  return new ModalBuilder().setCustomId(customId).setTitle(trunc(`${config.brand} staff application`, 45))
    .addLabelComponents(...list.map((q, n) => {
      const input = new TextInputBuilder().setCustomId(`q${n}`).setStyle(q.short ? TextInputStyle.Short : TextInputStyle.Paragraph)
        .setRequired(true).setMaxLength(q.short ? (q.max ?? 100) : longMax);
      if (q.placeholder) input.setPlaceholder(q.placeholder);
      const label = new LabelBuilder().setLabel(trunc(q.label, 45)).setTextInputComponent(input);
      if (q.hint) label.setDescription(trunc(q.hint, 100));
      return label;
    }));
}

const readAnswers = (i) => questions()
  .map((q, n) => ({ q: q.label, a: field(i, `q${n}`) }))
  .filter((x) => x.a)
  .map((x) => ({ q: x.q, a: trunc(x.a, 1000) }));

/**
 * A waiting application whose card was deleted in your staff Discord no longer counts (it's marked 'removed', so they
 * can apply again). While the staff bot is offline it keeps counting.
 */
async function stillWaiting(app) {
  const sc = staffBot();
  if (!sc || !app.reviewChannelId || !app.reviewMessageId) return true;
  let gone = false;
  const channel = await sc.channels.fetch(app.reviewChannelId).catch((err) => {
    gone = err?.code === 10003; // Unknown Channel
    return null;
  });
  if (channel) gone = await channel.messages.fetch(app.reviewMessageId).then(() => false, (err) => err?.code === 10008);
  if (!gone) return true;
  app.status = 'removed';
  save();
  return false;
}

/** "Apply": the form, unless applications are closed, theirs is still waiting, or they have to wait */
async function startApply(i) {
  if (!S().open) return reply(i, 'info', 'Applications are closed', 'We aren\'t taking staff applications right now. The **Apply** button lights up again as soon as they open.');
  const me = i.user.id;
  const open = openAppOf(me);
  if (open && await stillWaiting(open)) {
    return reply(i, 'info', 'Your application is in review', `You sent application **#${open.id}** ${ts(open.at)}. Management will get to it, and you'll get a **DM** with the answer.`);
  }
  const wait = waitingAfter(me);
  if (wait?.app.status === 'accepted') {
    return reply(i, 'ok', 'You were already accepted', `Your application was accepted ${ts(wait.app.reviewedAt)}. Management will message you about the next steps.`);
  }
  if (wait) return reply(i, 'warn', 'Not yet', `Your last application wasn't accepted. You can apply again ${ts(wait.until)}.`);
  if (!staffBot()) return reply(i, 'warn', 'Try again later', 'Applications can\'t be sent right now. Please try again in a few minutes.');
  return i.showModal(applyForm());
}

/** The form was sent: the staff bot posts it in 📝》staff-applications, and the open/close card goes back to the bottom */
async function submitApp(i) {
  const s = S();
  const me = i.user.id;
  if (!s.open) return reply(i, 'info', 'Applications are closed', 'They were closed while you were writing, so your answers weren\'t sent.');
  const open = openAppOf(me);
  if (busy.has(`a${me}`) || (open && await stillWaiting(open))) return reply(i, 'info', 'Already sent', 'Your application is already in review. You\'ll get a **DM** with the answer.');
  const answers = readAnswers(i);
  if (!answers.length) return reply(i, 'error', 'Nothing to send', 'Answer the questions, then press Submit.');
  busy.add(`a${me}`);
  try {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const sc = staffBot();
    const channel = sc ? await reviewChannel(sc).catch((err) => {
      console.warn(`[staffapps] Could not make ${REVIEW_NAME} in the staff Discord: ${err.message}`);
      return null;
    }) : null;
    const app = {
      id: s.counter + 1, guildId: i.guildId, userId: me, answers, at: Date.now(), status: 'pending',
      reviewChannelId: channel?.id ?? null, reviewMessageId: null, reviewedBy: null, reviewedAt: null, reason: null, dmed: null,
    };
    // built with the STAFF bot's emojis: it's the one posting
    const sent = channel ? await channel.send(withEmojiSet('logs', () => v2(appCard(app, i.user, i.member)))).catch(() => null) : null;
    if (!sent) {
      console.warn(`[staffapps] Could not post ${i.user.username}'s staff application in the staff Discord`);
      return i.editReply(v2(notice('error', 'Couldn\'t send it', 'Something went wrong on our side. Please try again in a few minutes.')));
    }
    s.counter = app.id;
    app.reviewMessageId = sent.id;
    s.apps[app.id] = app;
    trim(s.apps);
    save();
    console.log(`[staffapps] Staff application #${app.id} from ${i.user.username}`);
    await putControl(sc, { bottom: true }).catch((err) => console.warn(`[staffapps] Could not move the open/close card: ${err.message}`));
    return i.editReply(v2(notice('ok', 'Application sent', `${e('check')} Management will read it soon. You'll get a **DM** with the answer, so keep your DMs open.\n-# Application #${app.id}`)));
  } finally {
    busy.delete(`a${me}`);
  }
}

// ── The applications in your staff Discord (staff bot) ────────
/** An application as management see it (status 'preview': what "Preview the form" shows) */
function appCard(app, user = null, member = null) {
  const color = app.status === 'accepted' ? Colors.light : app.status === 'denied' ? Colors.magenta : Colors.primary;
  const rec = recordsForDiscord(app.userId)[0] ?? null;
  const earlier = appsOf(app.userId).filter((x) => x.id !== app.id && x.at < app.at && x.status !== 'removed');
  const card = new Card(color).section([
    `## ${e('file')} Staff Application${app.id ? ` #${app.id}` : ''}`,
    `${e('staff')} **Applicant:** <@${app.userId}>${user ? ` \`${clean(user.username)}\`` : ''}`,
    [
      user?.createdTimestamp ? `${e('calendar')} Account made ${ts(user.createdTimestamp)}` : null,
      member?.joinedTimestamp ? `joined the community server ${ts(member.joinedTimestamp)}` : null,
    ].filter(Boolean).join(' • ') || null,
  ], { thumbnail: avatar(user) });
  card.sep();
  for (const { q, a } of app.answers) card.text([`**${clean(q)}**`, quote(a, 1000)]);
  card.sep();
  card.text([
    rec ? `${e('gamepad')} **In the city as** ${clean(trunc(rec.names[0] ?? '?', 32))} • ${historySummary(rec)}` : `-# ${e('gamepad')} Never seen on the FiveM server with this Discord linked`,
    earlier.length
      ? `-# Applied ${earlier.length} time${earlier.length === 1 ? '' : 's'} before (${earlier.filter((x) => x.status === 'denied').length} denied) • sent ${ts(app.at)}`
      : `-# First application • sent ${ts(app.at)}`,
  ]);
  const dm = app.dmed ? `${e('mail')} they got a DM` : `${e('warning')} their DMs are closed, so tell them yourself`;
  switch (app.status) {
    case 'pending':
      return card.buttons(
        btn(`sappr:accept:${app.id}`, 'Accept', { style: ButtonStyle.Success, emoji: 'check' }),
        btn(`sappr:deny:${app.id}`, 'Deny', { style: ButtonStyle.Danger, emoji: 'cross' }),
      );
    case 'accepted':
      return card.text(`✅ **Accepted** by <@${app.reviewedBy}> ${ts(app.reviewedAt)} • ${dm}`);
    case 'denied':
      return card.text([
        `❌ **Denied** by <@${app.reviewedBy}> ${ts(app.reviewedAt)} • ${dm}`,
        app.reason ? `> ${clean(trunc(app.reason, 300)).replace(/\n/g, '\n> ')}` : null,
      ]);
    default:
      return card.text(`-# ${e('info')} Management get **Accept** and **Deny** buttons here.`);
  }
}

/** The card at the bottom of 📝》staff-applications: open or closed, the counts, and its buttons */
function controlCard(guild) {
  const s = S();
  const n = questions().length;
  const where = panelLink();
  const card = new Card(s.open ? Colors.light : Colors.primary).title('Staff Applications', 'file', where
    ? `Members apply with the panel in ${where} in your community server, and their applications land here`
    : 'There\'s no panel in your community server yet: an admin posts it there with /setup staffapps');
  card.text([
    s.open ? `${e('unlock')} **Open:** members can apply right now.` : `${e('lock')} **Closed:** the Apply button is greyed out, so nobody can apply.`,
    s.changedBy ? `-# ${s.open ? 'Opened' : 'Closed'} by <@${s.changedBy}> ${ts(s.changedAt)}` : null,
  ]);
  card.text([
    `${e('clock')} **Waiting:** ${count('pending')} • ${e('check')} **Accepted:** ${count('accepted')} • ${e('cross')} **Denied:** ${count('denied')}`,
    `${e('list')} **${n} question${n === 1 ? '' : 's'}** • after a denial they wait ${waitDays() ? days(waitDays()) : 'no time at all'} before applying again`,
  ]);
  card.buttons(
    s.open
      ? btn('sappr:close', 'Close applications', { style: ButtonStyle.Danger, emoji: 'lock' })
      : btn('sappr:open', 'Open applications', { style: ButtonStyle.Success, emoji: 'unlock' }),
    btn('sappr:questions', 'Edit questions', { emoji: 'pencil' }),
    btn('sappr:preview', 'Preview the form', { emoji: 'file' }),
  );
  return card.text(`-# Only ${managers(guild)} can open, close or answer applications • this card stays at the bottom`);
}

/** Your staff Discord: the server with the staff verify panel, or the first server only the staff bot is in */
function staffHome(sc) {
  const sv = db.staffVerify ?? {};
  const guilds = [...(sc?.guilds?.cache?.values() ?? [])];
  return guilds.find((g) => [sv.requestsChannelId, sv.channelId].some((id) => id && g.channels?.cache?.has(id)))
    ?? staffServers(sc, main())[0] ?? null;
}

/** 📝》staff-applications: one with that name, or a new one next to 📥》staff-requests with its permissions */
async function makeReviewChannel(sc) {
  const guild = staffHome(sc);
  if (!guild) return null;
  const existing = guild.channels.cache.find((c) => c.type === ChannelType.GuildText && bare(c.name) === 'staffapplications');
  if (existing) return existing;
  const requests = guild.channels.cache.get(db.staffVerify?.requestsChannelId) ?? null;
  const me = guild.members?.me?.id ?? sc.user.id;
  const role = approverRole(guild);
  const rows = requests
    ? [...requests.permissionOverwrites.cache.values()].filter((o) => o.id !== me).map((o) => ({
      id: o.id, type: o.type, allow: o.allow, deny: o.deny,
    }))
    : [
      { id: guild.id, type: OverwriteType.Role, deny: [P.ViewChannel] },
      ...(role ? [{ id: role.id, type: OverwriteType.Role, allow: [P.ViewChannel, P.ReadMessageHistory, P.SendMessages] }] : []),
    ];
  return guild.channels.create({
    name: REVIEW_NAME,
    type: ChannelType.GuildText,
    parent: requests?.parentId ?? null,
    topic: 'Staff applications from the community server: management accepts or denies them here',
    permissionOverwrites: [...rows, { id: me, type: OverwriteType.Member, allow: BOT_PERMS }],
    reason: 'Staff applications',
  });
}

let making = null;
/** Where applications go (made when there's none yet, unless create is false) */
async function reviewChannel(sc, { create = true } = {}) {
  const s = S();
  const known = s.reviewChannelId ? await sc.channels.fetch(s.reviewChannelId).catch(() => null) : null;
  if (known || !create) return known;
  making ??= makeReviewChannel(sc).then((ch) => {
    if (ch && ch.id !== s.reviewChannelId) {
      Object.assign(s, { reviewChannelId: ch.id, controlMessageId: null });
      save();
      console.log(`[staffapps] Staff applications go to #${ch.name} in ${ch.guild?.name ?? 'the staff Discord'}`);
    }
    return ch;
  }).finally(() => { making = null; });
  return making;
}

/** Edit the open/close card where it is (bottom: post a new one at the bottom and delete the old one) */
async function placeControl(sc, { bottom = false } = {}) {
  const s = S();
  const channel = await reviewChannel(sc);
  if (!channel) return null;
  const payload = v2(controlCard(channel.guild));
  if (s.controlMessageId && !bottom) {
    const ok = await channel.messages.edit(s.controlMessageId, payload).then(() => true, () => false);
    if (ok) return s.controlMessageId;
  }
  const old = s.controlMessageId;
  const msg = await channel.send(payload);
  s.controlMessageId = msg.id;
  save();
  if (old && old !== msg.id) await channel.messages.delete(old).catch(() => null);
  return msg.id;
}

let queue = Promise.resolve();
/** One at a time (both bots starting together never make two channels or two cards), built with the staff bot's emojis */
function putControl(sc, opts = {}) {
  if (!sc) return Promise.resolve(null);
  const run = queue.then(() => withEmojiSet('logs', () => placeControl(sc, opts)));
  queue = run.catch(() => null);
  return run;
}

const DM = {
  accepted: () => new Card(Colors.light).title('Your staff application was accepted!', 'check', config.brand)
    .text([`${e('sparkle')} Management will message you soon about the next steps.`, '-# Keep your DMs open so they can reach you.']),
  denied: (app) => new Card(Colors.magenta).title('Your staff application wasn\'t accepted', 'cross', config.brand).text([
    app.reason ? `${e('file')} **Why:** ${clean(trunc(app.reason, 300))}` : null,
    waitDays()
      ? `${e('clock')} You can apply again ${ts(app.reviewedAt + waitDays() * DAY)} if applications are open then.`
      : `${e('clock')} You can apply again whenever applications are open.`,
  ]),
};

/** Accept or deny: saved, then the main bot DMs them (it shares your community server with them) */
async function decide(app, {
  accept, by, reason = null, user = null,
}) {
  Object.assign(app, {
    status: accept ? 'accepted' : 'denied', reviewedBy: by.id, reviewedAt: Date.now(), reason: reason || null,
  });
  save();
  const dm = withEmojiSet('main', () => v2(accept ? DM.accepted() : DM.denied(app)));
  app.dmed = user?.send ? await user.send(dm).then(() => true, () => false) : false;
  save();
  console.log(`[staffapps] Staff application #${app.id} ${accept ? 'accepted' : 'denied'} by ${by.username}${app.dmed ? '' : ' (their DMs are closed)'}`);
}

const denyForm = (app) => new ModalBuilder().setCustomId(`sappr:denysave:${app.id}`).setTitle(`Deny application #${app.id}`)
  .addLabelComponents(new LabelBuilder().setLabel('Reason (optional)').setDescription('They see this in their DM')
    .setTextInputComponent(new TextInputBuilder().setCustomId('reason').setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(300)));

/** Accept / Deny on an application (management or higher) */
async function onReview(i, what, id) {
  if (!mayManage(i)) return reply(i, 'error', 'Not allowed', `Only ${managers(i.guild)} can accept or deny staff applications.`);
  const app = S().apps[id];
  if (!app) return reply(i, 'error', 'Application not found', 'That application is too old or was removed.');
  const user = (await main()?.users?.fetch(app.userId).catch(() => null)) ?? null; // through the main bot: it can DM them
  const member = (await communityServer()?.members?.fetch(app.userId).catch(() => null)) ?? null;
  if (app.status !== 'pending') return i.update(v2(appCard(app, user, member))); // someone answered it already
  if (what === 'deny') return i.showModal(denyForm(app));
  if (busy.has(`r${app.id}`)) return reply(i, 'info', 'Already being handled', 'Someone else is answering this application right now.');
  busy.add(`r${app.id}`);
  try {
    await i.deferUpdate();
    await decide(app, {
      accept: what === 'accept', by: i.user, reason: what === 'denysave' ? field(i, 'reason') : null, user,
    });
    await i.editReply(v2(appCard(app, user, member)));
    await putControl(i.client).catch(() => null); // the counts
    return null;
  } finally {
    busy.delete(`r${app.id}`);
  }
}

function questionsForm() {
  const list = questions();
  return new ModalBuilder().setCustomId('sappr:qsave').setTitle('Staff application questions').addLabelComponents(...[0, 1, 2, 3, 4].map((n) => {
    const input = new TextInputBuilder().setCustomId(`q${n}`).setStyle(TextInputStyle.Short).setRequired(n === 0).setMaxLength(45);
    if (list[n]) input.setValue(list[n].label);
    return new LabelBuilder().setLabel(`Question ${n + 1}`).setDescription(n === 0 ? 'At most 45 characters' : 'Leave it empty to remove it')
      .setTextInputComponent(input);
  }));
}

/** The buttons on the open/close card (management or higher) */
async function onControl(i, what) {
  if (!mayManage(i)) return reply(i, 'error', 'Not allowed', `Only ${managers(i.guild)} can open, close or change staff applications.`);
  const s = S();
  switch (what) {
    case 'open':
    case 'close': {
      const open = what === 'open';
      if (open !== !!s.open) {
        Object.assign(s, { open, changedBy: i.user.id, changedAt: Date.now() });
        save();
        console.log(`[staffapps] Staff applications ${open ? 'opened' : 'closed'} by ${i.user.username}`);
      }
      await i.update(v2(controlCard(i.guild)));
      if (i.message?.id && s.controlMessageId && i.message.id !== s.controlMessageId) await putControl(i.client).catch(() => null);
      if (s.messageId && !await refreshPanel()) {
        await i.followUp(v2(notice('warn', 'The panel isn\'t updated yet', `Saved: applications are **${s.open ? 'open' : 'closed'}**. The panel in your community server couldn't be changed right now (is the main bot online?). It catches up when the main bot starts.`), { ephemeral: true }));
      }
      return null;
    }
    case 'questions':
      return i.showModal(questionsForm());
    case 'qsave': {
      const old = questions();
      const next = [];
      for (let n = 0; n < 5; n += 1) {
        const text = field(i, `q${n}`);
        if (text) next.push(old.find((q) => q.label === text) ?? { label: trunc(text, 45) }); // an unchanged question keeps its settings
      }
      if (!next.length) return reply(i, 'error', 'Keep at least one question', 'The form needs at least one question.');
      s.questions = next;
      save();
      await i.update(v2(controlCard(i.guild)));
      await refreshPanel(); // it says how many questions there are
      return null;
    }
    case 'preview':
      return i.showModal(applyForm('sappr:previewsend'));
    case 'previewsend': {
      const sample = {
        id: 0, userId: i.user.id, answers: readAnswers(i), at: Date.now(), status: 'preview',
      };
      return i.reply(v2([
        notice('info', 'Preview', 'This is what management see here when someone applies. Nothing was sent.'),
        appCard(sample, i.user, null),
      ], { ephemeral: true }));
    }
    default:
      return null;
  }
}

// ── /setup staffapps (both bots) ──────────────────────────────
/** In your community server: the panel, open or closed, and the wait after a denial */
export function setupStaffAppsOptions(s) {
  return s.setName('staffapps').setDescription('Staff applications: post the panel, open or close them')
    .addChannelOption((o) => o.setName('channel').setDescription('Where the panel goes (default: the channel called staff-application)').addChannelTypes(ChannelType.GuildText))
    .addBooleanOption((o) => o.setName('open').setDescription('True opens applications, False closes them'))
    .addIntegerOption((o) => o.setName('wait_days').setDescription('Days someone waits after a denial before applying again (default 7)').setMinValue(0).setMaxValue(60));
}

/** In your staff Discord: where the applications go */
export function setupStaffAppsReviewOptions(s) {
  return s.setName('staffapps').setDescription('Where staff applications from your community server go (management answers them there)')
    .addChannelOption((o) => o.setName('channel').setDescription('A channel only management can see').setRequired(true).addChannelTypes(ChannelType.GuildText));
}

/** Where applications go right now, as the staff bot sees it: { guild, channel } or null */
function reviewWhere() {
  const sc = staffBot();
  const id = S().reviewChannelId;
  if (!sc || !id) return null;
  for (const guild of sc.guilds?.cache?.values() ?? []) {
    const channel = guild.channels?.cache?.get(id);
    if (channel) return { guild, channel };
  }
  return null;
}

function setupSummary(note = null) {
  const s = S();
  const review = reviewWhere();
  return new Card(s.open ? Colors.light : Colors.primary).title('Staff applications', 'staff', s.open ? 'Open' : 'Closed').text(note).text([
    s.messageId ? `${e('hash')} **Panel:** <#${s.channelId}>` : `${e('warning')} **Panel:** not posted yet. Pick its channel with \`channel:\`.`,
    s.open ? `${e('unlock')} **Open:** members can apply. Close them with \`open: False\`.` : `${e('lock')} **Closed:** nobody can apply. Open them with \`open: True\`.`,
    review
      ? `${e('file')} **Applications go to** #${clean(review.channel.name)} in **${clean(review.guild.name)}**, where ${managers(review.guild, { mention: false })} accept or deny them. The card at the bottom there opens and closes them too.`
      : `${e('warning')} **Applications can't be sent right now:** the staff bot is offline, or couldn't make ${REVIEW_NAME} in your staff Discord.`,
    `${e('list')} **${questions().length} questions** (edit them on that card) • after a denial they wait ${waitDays() ? days(waitDays()) : 'no time at all'}`,
  ]);
}

async function setupPanelCommand(i, client) {
  mainBot ??= client;
  const s = S();
  const channel = i.options.getChannel('channel');
  const open = i.options.getBoolean('open');
  const wait = i.options.getInteger('wait_days');
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  if (wait !== null && wait !== undefined) s.waitDays = wait;
  if (open !== null && open !== undefined && open !== !!s.open) {
    Object.assign(s, { open, changedBy: i.user.id, changedAt: Date.now() });
    console.log(`[staffapps] Staff applications ${open ? 'opened' : 'closed'} by ${i.user.username} (/setup staffapps)`);
  }
  save();
  // a channel given: the panel goes there. None: the one that's up is updated (or posted in staff-application).
  let target = channel ?? (s.messageId ? null : panelChannelIn(i.guild));
  if (!target && s.messageId && !await refreshPanel()) target = await client.channels.fetch(s.channelId).catch(() => null); // deleted: post it again
  if (target && !await postPanel(client, target)) {
    return i.editReply(v2(notice('error', 'Couldn\'t post the panel', `Check that I can send messages in ${target}.`)));
  }
  if (s.messageId) await putControl(staffBot()).catch((err) => console.warn(`[staffapps] Could not update the card in the staff Discord: ${err.message}`));
  return i.editReply(v2(setupSummary(target ? `${e('check')} The panel is posted in ${target}.` : `${e('check')} Saved.`)));
}

async function setupReviewCommand(i, client) {
  const channel = i.options.getChannel('channel', true);
  const s = S();
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const before = { reviewChannelId: s.reviewChannelId, controlMessageId: s.controlMessageId };
  Object.assign(s, { reviewChannelId: channel.id, controlMessageId: null });
  save();
  const id = await putControl(client).catch(() => null);
  if (!id) {
    Object.assign(s, before);
    save();
    return i.editReply(v2(notice('error', 'Couldn\'t post there', `Give me **View Channel** and **Send Messages** in ${channel}, then try again.`)));
  }
  if (before.reviewChannelId && before.controlMessageId && before.controlMessageId !== id) {
    const old = await client.channels.fetch(before.reviewChannelId).catch(() => null);
    await old?.messages.delete(before.controlMessageId).catch(() => null);
  }
  const everyone = channel.permissionsFor?.(i.guild.roles.everyone)?.has?.(P.ViewChannel);
  return i.editReply(v2(notice('ok', 'Staff applications go here now', [
    `${e('file')} New applications are posted in ${channel}. The card at the bottom opens and closes them.`,
    `${e('crown')} ${managers(i.guild)} can accept or deny them.`,
    everyone ? `${e('warning')} Everyone can see ${channel}: hide it from @everyone so only management reads the applications.` : null,
  ].filter(Boolean).join('\n'))));
}

// ── Startup ───────────────────────────────────────────────────
/** Main bot: re-render the panel (open/closed, emojis), or post it the first time; then the staff side's card */
async function panelReady(client) {
  mainBot = client;
  const s = S();
  if (s.channelId && s.messageId) await refreshPanel();
  else if (!s.autoPosted) await autoPanel(client).catch((err) => console.warn(`[staffapps] Could not post the staff application panel: ${err.message}`));
  if (s.messageId) await putControl(staffBot()).catch((err) => console.warn(`[staffapps] Could not set up ${REVIEW_NAME} in the staff Discord: ${err.message}`));
}

/**
 * Staff bot: once the main bot is online too (its server tells the staff Discord apart), make 📝》staff-applications
 * if it's missing and put its open/close card there (refreshed in place)
 */
async function reviewReady(client, { tries = 24 } = {}) {
  if (!communityServer() && tries > 0) {
    const t = setTimeout(() => withEmojiSet('logs', () => reviewReady(client, { tries: tries - 1 })).catch(() => null), 5000);
    t.unref?.();
    return;
  }
  if (!S().messageId && !S().reviewChannelId) return; // no panel, nothing to review
  await putControl(client).catch((err) => console.warn(`[staffapps] Could not set up ${REVIEW_NAME} in the staff Discord: ${err.message}`));
}

/** The main bot's half: the panel, Apply and the form, /setup staffapps in your community server */
export const mainSide = {
  onCommand: { 'setup.staffapps': setupPanelCommand },
  onComponent: {
    sapp: (i, client, [what]) => {
      mainBot ??= client;
      if (what === 'apply') return startApply(i);
      if (what === 'send') return submitApp(i);
      return null;
    },
  },
  register(client) {
    mainBot = client;
    client.on?.(Events.ChannelDelete, (ch) => {
      if (ch.id !== S().channelId) return; // the panel's channel was deleted: /setup staffapps channel: posts it again
      Object.assign(S(), { channelId: null, messageId: null });
      save();
    });
  },
  ready: panelReady,
};

/** The staff bot's half: the applications, Accept / Deny, the open/close card, /setup staffapps in your staff Discord */
export const staffSide = {
  onCommand: { 'setup.staffapps': setupReviewCommand },
  onComponent: {
    sappr: (i, _client, [what, id]) => (['accept', 'deny', 'denysave'].includes(what) ? onReview(i, what, id) : onControl(i, what)),
  },
  register(client) {
    client.on?.(Events.ChannelDelete, (ch) => {
      if (ch.id !== S().reviewChannelId) return; // made again for the next application (or at the next start)
      Object.assign(S(), { reviewChannelId: null, controlMessageId: null });
      save();
    });
  },
  ready: reviewReady,
};
