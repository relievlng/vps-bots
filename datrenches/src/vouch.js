// Whitelist (main bot). One panel in the vouch channel (/setup vouch) with every way in:
//  • Vouch: members with one of the picked roles (and staff) use /vouch @name in the vouch channel, and that person
//    is whitelisted on the spot: the whitelist role and a DM with the Connect button. The card about it in the channel
//    (and any tip the bot posts there) disappears after a minute, so the vouch channel only keeps the panel.
//  • Apply: everyone else presses "Apply for whitelist" and answers a few questions (staff can change them). Staff
//    approve or reject the application in the review channel. Approved: the role and a DM. Rejected: a DM with the
//    reason, and they can apply again after a wait (1 day unless you pick another).
//  • Female Verification (a ticket) and the store link.
// Every vouch and application goes to the staff bot's 🤝》whitelist log.
import {
  ButtonStyle, ChannelSelectMenuBuilder, ChannelType, Events, InteractionContextType, LabelBuilder, MessageFlags, ModalBuilder,
  PermissionFlagsBits, RoleSelectMenuBuilder, SlashCommandBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { config } from './config.js';
import { db, save } from './store.js';
import { e } from './emojis.js';
import { logCard, sendLog } from './logs.js';
import { historySummary, recordsForDiscord } from './staff.js';
import {
  bannerHash, btn, Card, Colors, linkBtn, notice, reply, v2,
} from './ui.js';
import {
  avatar, clean, isWebLink, quote, trunc, ts, userLine,
} from './util.js';

const P = PermissionFlagsBits;
const V = () => db.vouch;
const OK = '✅';
const NO = '❌';
const VOUCH_WORD = /\bvouch(?:ing|ed|es)?\b/i;
const MENTION = /<@!?\d{17,20}>/;
const KEEP = 2000; // vouches and applications remembered (each)
const HOUR = 3_600_000;
const SHOW_FOR = 60_000; // vouch cards and tips stay this long, so the vouch channel only ever keeps the panel
// the whitelist role is handed out by the bot, so it must not carry staff permissions
const DANGEROUS = ['Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'ManageWebhooks', 'ManageMessages',
  'BanMembers', 'KickMembers', 'ModerateMembers', 'MentionEveryone'].filter((p) => P[p] !== undefined);
// how long someone waits after a rejection before they can apply again (picked in /setup vouch)
const WAITS = [[0, 'No wait'], [1, '1 hour'], [12, '12 hours'], [24, '1 day'], [72, '3 days'], [168, '1 week']];
// the application form: at most 5 questions of at most 45 characters ("Edit questions" in /setup vouch changes them)
const DEFAULT_QUESTIONS = [
  { label: 'How old are you?', short: true, max: 20, placeholder: 'e.g. 19' },
  { label: 'How did you find our server?', short: true, max: 100, placeholder: 'TikTok, YouTube, a friend…' },
  { label: 'Your RP experience', hint: 'Servers you played on, and for how long' },
  { label: 'Your character: name and backstory', hint: 'Who will you play in the city?' },
  { label: 'What do RDM, VDM and metagaming mean?', hint: 'Shows us you know the basic RP rules' },
];
let client = null;
const busy = new Set(); // players and applications being handled right now (double clicks, two vouches at once)

// a member from the cache has roles.cache, one Discord sends with an interaction may only have a list of role IDs
const hasRole = (member, id) => !!id && (Array.isArray(member?.roles) ? member.roles.includes(id) : !!member?.roles?.cache?.has(id));
// staff = Manage Roles, or the ticket staff role from /setup tickets
const isStaff = (member) => !!member && (!!member.permissions?.has?.(P.ManageRoles) || hasRole(member, db.tickets.staffRoleId));
const canVouch = (member) => isStaff(member) || V().voucherRoleIds.some((id) => hasRole(member, id));
/** Can this member use /vouch right now? (/help only lists it for them) */
export const canUseVouch = (member) => !!V().enabled && !!V().channelId && canVouch(member);
const storeUrl = () => V().storeUrl || config.fivem.storeUrl || null;
const host = (url) => {
  try { return new URL(url).host.replace(/^www\./, ''); } catch { return url; }
};
const joinUrl = () => (config.fivem.joinCode ? `https://cfx.re/join/${config.fivem.joinCode}` : null);
const reviewUrl = (a) => `https://discord.com/channels/${a.guildId}/${a.reviewChannelId}/${a.reviewMessageId}`;
const rolesText = () => (V().voucherRoleIds.length ? V().voucherRoleIds.map((id) => `<@&${id}>`).join(' · ') : null);
const appsOn = () => !!V().enabled && !!V().reviewChannelId;
const waitHours = () => (Number.isFinite(V().cooldownHours) ? V().cooldownHours : 24);
const waitText = () => WAITS.find(([h]) => h === waitHours())?.[1] ?? `${waitHours()} hours`;
const questions = () => (Array.isArray(V().questions) && V().questions.length ? V().questions : DEFAULT_QUESTIONS).slice(0, 5);
const orList = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} or ${xs.at(-1)}` : xs[0] ?? '');
const field = (interaction, id) => {
  try {
    return interaction.fields.getTextInputValue(id)?.trim() || null;
  } catch {
    return null;
  }
};
const applyBtn = () => btn('vouch:apply', 'Apply for whitelist', { style: ButtonStyle.Primary, emoji: 'file' });

/** "/vouch" as a clickable command (a click fills it in) once Discord has given it an ID, otherwise `/vouch` */
function vouchCmd(guild = null) {
  const g = guild ?? client?.channels?.cache?.get?.(V().channelId)?.guild ?? null;
  const id = g?.commands?.cache?.find?.((c) => c.name === 'vouch')?.id;
  return id ? `</vouch:${id}>` : '`/vouch`';
}

/** The other ways in, for people without a vouch */
function waysIn() {
  const ways = [
    appsOn() ? 'press **Apply for whitelist**' : null,
    'do **Female Verification** in a ticket',
    storeUrl() ? `buy it at **${host(storeUrl())}**` : null,
  ].filter(Boolean);
  return `To get in without a vouch: ${orList(ways)}.`;
}

/** Keep the newest KEEP entries (ids count up, so the first keys are the oldest) */
function trim(list) {
  const keys = Object.keys(list);
  if (keys.length > KEEP) for (const k of keys.slice(0, keys.length - KEEP)) delete list[k];
}

const appsOf = (userId) => Object.values(V().apps).filter((a) => a.userId === userId);
const openAppOf = (userId) => appsOf(userId).find((a) => a.status === 'pending') ?? null;
/** When they can apply again (0 = now): after a rejection they wait */
function nextTry(userId) {
  const last = appsOf(userId).filter((a) => a.status === 'rejected').reduce((max, a) => Math.max(max, a.reviewedAt ?? 0), 0);
  return last ? last + waitHours() * HOUR : 0;
}

// ── The panel in the vouch channel ────────────────────────────
export function vouchPanel() {
  const store = storeUrl();
  const card = new Card(Colors.primary).banner();
  card.title('Whitelist', 'shieldcheck', `How to get whitelisted on ${config.brand}`);
  card.sep();
  const cmd = vouchCmd();
  card.text([
    `### ${e('crown')} Get vouched: instant whitelist`,
    'If someone with one of these roles vouches for you, you\'re whitelisted straight away:',
    rolesText() ?? '*Staff are still picking the roles.*',
    `All they do is use ${cmd} in this channel and pick you:`,
    `> ${cmd} @username`,
    '-# Only those roles can use it. You get a DM with the Connect button the moment you\'re whitelisted.',
  ]);
  card.sep();
  if (appsOn()) {
    const n = questions().length;
    card.text([`### ${e('file')} No vouch? Apply`, `Press **Apply for whitelist** and answer ${n} quick question${n === 1 ? '' : 's'}. Staff read every application, and you get a DM with the answer.`]);
  }
  card.text([`### ${e('flower')} Females`, 'If you are a **Female**, you can get **FREE** whitelist by opening a ticket and completing **Female Verification**! It comes with extra benefits too.']);
  if (store) card.text([`### ${e('cart')} Want to skip the wait?`, `Don't want to wait on a vouch? You can buy the whitelist instantly at **${host(store)}**.`]);
  card.buttons(
    appsOn() ? applyBtn() : null,
    db.tickets.channelId ? btn('ticket:new:female', 'Female Verification', { emoji: 'flower' }) : null,
    store ? linkBtn(store, 'Buy whitelist', 'cart') : null,
  );
  return card;
}

/** Edit the posted panel (the banner is only sent again when it changed). False when it's gone. */
async function refreshPanel() {
  const v = V();
  if (!client || !v.channelId || !v.messageId) return false;
  const channel = await client.channels.fetch(v.channelId).catch(() => null);
  const banner = bannerHash();
  const upload = v.banner !== banner;
  const ok = (await channel?.messages.edit(v.messageId, v2(vouchPanel(), { upload })).then(() => true, () => false)) ?? false;
  if (ok && upload) {
    v.banner = banner;
    save();
  }
  return ok;
}

/** Post the panel in a channel and remove the old one (only once the new one is up). False when it couldn't be posted. */
async function postPanel(c, channelId) {
  const v = V();
  const target = await c.channels.fetch(channelId).catch(() => null);
  const msg = await target?.send(v2(vouchPanel())).catch(() => null);
  if (!msg) return false;
  if (v.channelId && v.messageId) {
    const before = await c.channels.fetch(v.channelId).catch(() => null);
    await before?.messages.delete(v.messageId).catch(() => null);
  }
  Object.assign(v, { channelId, messageId: msg.id, banner: bannerHash() });
  save();
  return true;
}

// ── Keeping the vouch channel clean: only the panel stays ─────
/** Delete these messages in a minute. Saved with the data, so a restart doesn't leave them behind. */
function expire(channelId, ...messageIds) {
  const ids = messageIds.filter(Boolean);
  if (!channelId || !ids.length) return;
  const v = V();
  const at = Date.now() + SHOW_FOR;
  v.expiring = [...(v.expiring ?? []), ...ids.map((messageId) => ({ channelId, messageId, at }))].slice(-200);
  save();
  setTimeout(() => sweep().catch(() => null), SHOW_FOR + 500).unref?.();
}

/** Delete the vouch cards and tips whose minute is up. Returns how many. */
export async function sweep(now = Date.now()) {
  const v = V();
  const due = (v.expiring ?? []).filter((x) => x.at <= now);
  if (!client || !due.length) return 0;
  for (const x of due) {
    const channel = await client.channels.fetch(x.channelId).catch(() => null);
    await channel?.messages.delete(x.messageId).catch(() => null);
  }
  v.expiring = v.expiring.filter((x) => !due.includes(x));
  save();
  return due.length;
}

// ── Vouches: /vouch @name, instant whitelist ──────────────────
export const commands = [
  new SlashCommandBuilder().setName('vouch').setDescription('Vouch for someone: they\'re whitelisted right away (only the roles staff picked can vouch)')
    .setContexts(InteractionContextType.Guild)
    .addUserOption((o) => o.setName('user').setDescription('Who you\'re vouching for').setRequired(true)),
];

/** The "you're whitelisted" DM with the Connect button */
async function welcomeDm(user, why) {
  const code = config.fivem.joinCode;
  const dm = new Card(Colors.light).title(`You're whitelisted on ${config.brand}!`, 'check')
    .text([why, `${e('gamepad')} You can join the city now${code ? `: \`F8 connect ${code}\`` : '.'}`])
    .buttons(joinUrl() ? linkBtn(joinUrl(), 'Connect', 'gamepad') : null);
  if (!user?.send) return false;
  return user.send(v2(dm)).then(() => true, () => false);
}

/** A tip under a vouch typed as a message. A minute later the tip and their message are both gone. */
async function tell(msg, text, { button = null } = {}) {
  const card = new Card(Colors.orchid).text(text);
  if (button) card.buttons(button);
  const sent = await msg.channel.send({ ...v2(card), allowedMentions: { users: [msg.author.id] } }).catch(() => null);
  expire(msg.channelId, sent?.id, msg.id);
  return sent;
}

/** A vouch typed as a message ("Vouch @name") doesn't count: show them /vouch */
async function onMessage(msg) {
  const v = V();
  if (!v.enabled || !v.channelId || msg.channelId !== v.channelId || !msg.guild) return null;
  if (msg.author?.bot || msg.webhookId || msg.system) return null;
  const content = String(msg.content ?? '');
  if (!VOUCH_WORD.test(content) || !MENTION.test(content)) return null; // normal chat
  const member = msg.member ?? await msg.guild.members.fetch(msg.author.id).catch(() => null);
  const cmd = vouchCmd(msg.guild);
  if (canVouch(member)) return tell(msg, `${e('info')} ${msg.author}, vouches are done with ${cmd} now: type \`/vouch\` and pick the person. That message didn't whitelist anyone.`);
  const who = rolesText() ? `only ${rolesText()} can vouch` : 'staff haven\'t picked who can vouch yet';
  return tell(msg, `${e('info')} ${msg.author}, ${who}, with ${cmd}. ${waysIn()}`, { button: appsOn() ? applyBtn() : null });
}

/** /vouch user: — only in the vouch channel, only for the picked roles (and staff) */
async function vouchCommand(interaction, c) {
  client ??= c;
  const v = V();
  const cmd = vouchCmd(interaction.guild);
  if (!v.enabled || !v.channelId) return reply(interaction, 'info', 'Vouching is off', 'Staff haven\'t turned on the whitelist yet.');
  if (interaction.channelId !== v.channelId) return reply(interaction, 'info', 'Wrong channel', `Use ${cmd} in <#${v.channelId}>.`);
  const member = interaction.member ?? await interaction.guild?.members.fetch(interaction.user.id).catch(() => null);
  if (!canVouch(member)) {
    const who = rolesText() ? `Only ${rolesText()} can use ${cmd}.` : 'Staff haven\'t picked who can vouch yet.';
    const whitelisted = hasRole(member, v.roleId);
    const card = notice('error', 'You can\'t vouch', whitelisted ? who : `${who}\n${waysIn()}`);
    if (!whitelisted && appsOn()) card.buttons(applyBtn());
    return interaction.reply(v2(card, { ephemeral: true }));
  }
  const user = interaction.options.getUser('user');
  if (!user) return reply(interaction, 'error', 'Pick someone', `Type ${cmd} and pick the person you're vouching for.`);
  if (user.id === interaction.user.id) return reply(interaction, 'error', 'Not yourself', 'You can\'t vouch for yourself.');
  if (user.bot) return reply(interaction, 'error', 'That\'s a bot', 'Bots don\'t need a whitelist.');
  const target = await interaction.guild?.members.fetch(user.id).catch(() => null);
  if (!target) return reply(interaction, 'error', 'Not in the server', `<@${user.id}> isn't in the server.`);
  if (!v.roleId) return reply(interaction, 'warn', 'No whitelist role', 'There\'s no whitelist role yet. Staff need to run `/setup vouch`.');
  if (hasRole(target, v.roleId) || busy.has(`p${target.id}`)) return reply(interaction, 'ok', 'Already whitelisted', `<@${target.id}> is already whitelisted.`);
  busy.add(`p${target.id}`);
  try {
    return await vouchFor(interaction, target);
  } finally {
    busy.delete(`p${target.id}`);
  }
}

/** Someone with an approved role vouched: whitelist them now. The card shows for a minute, the staff log keeps the vouch. */
async function vouchFor(interaction, target) {
  const v = V();
  const voucher = interaction.user;
  await interaction.deferReply(); // everyone in the channel sees it (for a minute)
  const show = async (card) => {
    const sent = await interaction.editReply(v2(card)).catch(() => null);
    expire(interaction.channelId, sent?.id);
  };
  const added = await target.roles.add(v.roleId, `Vouched by ${voucher.username}`).then(() => true, () => false);
  if (!added) return show(notice('warn', 'Couldn\'t whitelist them', `I couldn't give <@${target.id}> the whitelist role. Staff: move my role above <@&${v.roleId}> in Server Settings → Roles.`));
  const vouch = {
    id: ++v.counter, guildId: interaction.guildId, channelId: interaction.channelId, voucherId: voucher.id, targetId: target.id, at: Date.now(), status: 'approved',
  };
  v.list[vouch.id] = vouch;
  trim(v.list);
  // an application they sent is answered by the vouch
  const app = openAppOf(target.id);
  if (app) Object.assign(app, { status: 'approved', reviewedBy: null, reviewedAt: Date.now(), byVouch: vouch.id, voucherId: voucher.id });
  save();
  const dmed = await welcomeDm(target.user, `${e('crown')} <@${voucher.id}> vouched for you.`);
  const dmLine = dmed ? 'They got a DM with the Connect button' : `Their DMs are closed${joinUrl() ? ', so here\'s the Connect button' : ''}`;
  const card = new Card(Colors.light).section([
    `### ${e('check')} <@${target.id}> is whitelisted`,
    `${e('crown')} Vouched by <@${voucher.id}>`,
    `-# ${e('mail')} ${dmLine} • this card disappears ${ts(Date.now() + SHOW_FOR)}`,
  ], { thumbnail: avatar(target.user) });
  if (!dmed && joinUrl()) card.buttons(linkBtn(joinUrl(), 'Connect', 'gamepad'));
  await show(card);
  if (app) await refreshReview(app);
  const count = Object.values(v.list).filter((x) => x.voucherId === voucher.id).length;
  await sendLog(client, 'vouches', logCard('vouches', `Vouch #${vouch.id} • Whitelisted`, 'check', Colors.light).section([
    `${e('staff')} **Player:** ${userLine(target.user)} • got <@&${v.roleId}>`,
    `${e('crown')} **Vouched by:** ${userLine(voucher)} • ${count} vouch${count === 1 ? '' : 'es'} so far`,
    app ? `${e('file')} Their application #${app.id} was closed: this vouch whitelisted them` : null,
    `${e('mail')} **DM delivered:** ${dmed ? 'yes' : 'no'} • in <#${vouch.channelId}>`,
  ].filter(Boolean), { thumbnail: avatar(target.user) }));
  return vouch;
}

// ── Applications ──────────────────────────────────────────────
/** The pop-up form. Long answers share the room a review card has (about 2700 characters for all answers). */
function applyForm(customId = 'vouch:applysend') {
  const list = questions();
  const shortRoom = list.filter((q) => q.short).reduce((n, q) => n + (q.max ?? 100), 0);
  const longs = list.filter((q) => !q.short).length;
  const longMax = Math.max(200, Math.min(1000, Math.floor((2700 - shortRoom) / Math.max(1, longs))));
  return new ModalBuilder().setCustomId(customId).setTitle(trunc(`${config.brand} whitelist application`, 45))
    .addLabelComponents(...list.map((q, n) => {
      const input = new TextInputBuilder().setCustomId(`q${n}`).setStyle(q.short ? TextInputStyle.Short : TextInputStyle.Paragraph)
        .setRequired(true).setMaxLength(q.short ? (q.max ?? 100) : longMax);
      if (q.placeholder) input.setPlaceholder(q.placeholder);
      const label = new LabelBuilder().setLabel(trunc(q.label, 45)).setTextInputComponent(input);
      if (q.hint) label.setDescription(trunc(q.hint, 100));
      return label;
    }));
}

const readAnswers = (interaction) => questions()
  .map((q, n) => ({ q: q.label, a: field(interaction, `q${n}`) }))
  .filter((x) => x.a)
  .map((x) => ({ q: x.q, a: trunc(x.a, 1000) }));

/** The application as staff see it in the review channel (status 'preview': what /setup vouch shows) */
function appCard(app, user = null, member = null) {
  const color = app.status === 'approved' ? Colors.light : app.status === 'rejected' ? Colors.magenta : Colors.primary;
  const rec = recordsForDiscord(app.userId)[0] ?? null;
  const earlier = appsOf(app.userId).filter((x) => x.id !== app.id && x.at < app.at);
  const card = new Card(color).section([
    `## ${e('file')} Whitelist Application${app.id ? ` #${app.id}` : ''}`,
    `${e('staff')} **Player:** <@${app.userId}>${user ? ` \`${clean(user.username)}\`` : ''}`,
    [
      user?.createdTimestamp ? `${e('calendar')} Account made ${ts(user.createdTimestamp)}` : null,
      member?.joinedTimestamp ? `joined the Discord ${ts(member.joinedTimestamp)}` : null,
    ].filter(Boolean).join(' • ') || null,
  ], { thumbnail: avatar(user) });
  card.sep();
  for (const { q, a } of app.answers) card.text([`**${clean(q)}**`, quote(a, 1000)]);
  card.sep();
  card.text([
    rec ? `${e('gamepad')} **In the city as** ${clean(trunc(rec.names[0] ?? '?', 32))} • ${historySummary(rec)}` : `-# ${e('gamepad')} Never seen on the FiveM server with this Discord linked`,
    earlier.length
      ? `-# Applied ${earlier.length} time${earlier.length === 1 ? '' : 's'} before (${earlier.filter((x) => x.status === 'rejected').length} rejected) • sent ${ts(app.at)}`
      : `-# First application • sent ${ts(app.at)}`,
  ]);
  switch (app.status) {
    case 'pending':
      return card.buttons(
        btn(`vouch:approve:${app.id}`, 'Approve', { style: ButtonStyle.Success, emoji: 'check' }),
        btn(`vouch:reject:${app.id}`, 'Reject', { style: ButtonStyle.Danger, emoji: 'cross' }),
      );
    case 'approved':
      return card.text(app.byVouch
        ? `${OK} **Whitelisted by a vouch** from <@${app.voucherId}> ${ts(app.reviewedAt)}`
        : `${OK} **Approved** by <@${app.reviewedBy}> ${ts(app.reviewedAt)} • they got <@&${V().roleId}>`);
    case 'rejected':
      return card.text(`${NO} **Rejected** by <@${app.reviewedBy}> ${ts(app.reviewedAt)}${app.reason ? `\n> ${clean(trunc(app.reason, 300))}` : ''}`);
    default:
      return card.text(`-# ${e('info')} Staff get **Approve** and **Reject** buttons here.`);
  }
}

async function refreshReview(app) {
  if (!app.reviewMessageId) return;
  const channel = await client.channels.fetch(app.reviewChannelId).catch(() => null);
  const user = await client.users.fetch(app.userId).catch(() => null);
  const member = await channel?.guild?.members.fetch(app.userId).catch(() => null);
  await channel?.messages.edit(app.reviewMessageId, v2(appCard(app, user, member))).catch(() => null);
}

/** "Apply for whitelist": the form, unless they're whitelisted, already waiting, or have to wait after a rejection */
async function startApply(interaction) {
  const v = V();
  if (!appsOn()) return reply(interaction, 'info', 'Applications are closed', 'Whitelist applications aren\'t open right now. Get vouched by one of the approved roles instead, or ask staff.');
  const member = interaction.member ?? await interaction.guild?.members.fetch(interaction.user.id).catch(() => null);
  if (hasRole(member, v.roleId)) return reply(interaction, 'ok', 'You\'re already whitelisted', 'You can join the city already. See you there!');
  const open = openAppOf(interaction.user.id);
  if (open) return reply(interaction, 'info', 'Your application is in review', `You sent application **#${open.id}** ${ts(open.at)}. Staff will get to it soon, and you'll get a **DM** with the answer.`);
  const again = nextTry(interaction.user.id);
  if (again > Date.now()) return reply(interaction, 'warn', 'Not yet', `Your last application wasn't approved. You can apply again ${ts(again)}.`);
  return interaction.showModal(applyForm());
}

async function submitApp(interaction) {
  const v = V();
  const me = interaction.user.id;
  if (!appsOn()) return reply(interaction, 'info', 'Applications are closed', 'Whitelist applications aren\'t open right now.');
  if (openAppOf(me) || busy.has(`a${me}`)) return reply(interaction, 'info', 'Already sent', 'Your application is already in review. You\'ll get a **DM** with the answer.');
  const answers = readAnswers(interaction);
  if (!answers.length) return reply(interaction, 'error', 'Nothing to send', 'Answer the questions, then press Submit.');
  busy.add(`a${me}`);
  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const channel = await client.channels.fetch(v.reviewChannelId).catch(() => null);
    const app = {
      id: v.appCounter + 1, guildId: interaction.guildId, userId: me, answers, at: Date.now(), status: 'pending',
      reviewChannelId: channel?.id ?? null, reviewMessageId: null, reviewedBy: null, reviewedAt: null, reason: null, byVouch: null,
    };
    const sent = await channel?.send(v2(appCard(app, interaction.user, interaction.member))).catch(() => null);
    if (!sent) {
      console.warn('[vouch] Could not post a whitelist application in the review channel');
      return interaction.editReply(v2(notice('error', 'Couldn\'t send it', 'Something is wrong with the application channel. Please tell staff, and try again later.')));
    }
    v.appCounter = app.id;
    app.reviewMessageId = sent.id;
    v.apps[app.id] = app;
    trim(v.apps);
    save();
    await sendLog(client, 'vouches', logCard('vouches', `Application #${app.id} • Sent`, 'file', Colors.primary).section([
      `${e('staff')} **Player:** ${userLine(interaction.user)}`,
      `${e('hash')} **Review:** [open the application](${reviewUrl(app)})`,
    ], { thumbnail: avatar(interaction.user) }).text(app.answers.map(({ q, a }) => `**${clean(q)}**\n${quote(a, 400)}`)));
    return interaction.editReply(v2(notice('ok', 'Application sent', `${e('check')} Staff will read it soon. You'll get a **DM** with the answer, so keep your DMs open.\n-# Application #${app.id}`)));
  } finally {
    busy.delete(`a${me}`);
  }
}

function rejectDm(app) {
  const wait = waitHours();
  return new Card(Colors.magenta).title('Your whitelist application wasn\'t approved', 'cross', config.brand).text([
    app.reason ? `${e('file')} **Why:** ${clean(trunc(app.reason, 300))}` : null,
    wait ? `${e('clock')} You can apply again ${ts(app.reviewedAt + wait * HOUR)}.` : `${e('clock')} You can apply again whenever you're ready.`,
    V().voucherRoleIds.length ? `${e('crown')} A vouch from one of the approved roles whitelists you straight away.` : null,
    `${e('flower')} Female? You can get free whitelist with **Female Verification** in a ticket.`,
    storeUrl() ? `${e('cart')} Or buy the whitelist instantly at **${host(storeUrl())}**.` : null,
  ]);
}

/** Approve or reject an application. Returns { error } when the whitelist role couldn't be given. */
async function decideApp(app, { approve, by, reason = null }) {
  const v = V();
  const guild = client.guilds.cache.get(app.guildId);
  const member = await guild?.members.fetch(app.userId).catch(() => null);
  if (approve) {
    if (!member) return { error: 'They left the server, so I can\'t give them the whitelist role. Reject it instead.' };
    if (!v.roleId) return { error: 'There\'s no whitelist role yet. Run `/setup vouch` first.' };
    if (!member.roles.cache.has(v.roleId)) {
      const ok = await member.roles.add(v.roleId, `Whitelist application #${app.id}`).then(() => true, () => false);
      if (!ok) return { error: `I couldn't give them <@&${v.roleId}>. Move my role above it in Server Settings → Roles.` };
    }
  }
  Object.assign(app, { status: approve ? 'approved' : 'rejected', reviewedBy: by, reviewedAt: Date.now(), reason: reason || null });
  save();
  const user = member?.user ?? await client.users.fetch(app.userId).catch(() => null);
  let dmed = false;
  if (approve) dmed = await welcomeDm(user, `${e('file')} Your whitelist application was approved.`);
  else if (user?.send) dmed = await user.send(v2(rejectDm(app))).then(() => true, () => false);
  await sendLog(client, 'vouches', logCard('vouches', `Application #${app.id} • ${approve ? 'Approved' : 'Rejected'}`, approve ? 'check' : 'cross', approve ? Colors.light : Colors.magenta).section([
    `${e('staff')} **Player:** ${userLine(user)}${approve ? ` • got <@&${v.roleId}>` : ''}`,
    `${e('shieldcheck')} **${approve ? 'Approved' : 'Rejected'} by:** <@${by}>`,
    reason ? `${e('file')} **Reason:** ${clean(trunc(reason, 300))}` : null,
    !approve && waitHours() ? `${e('clock')} Can apply again ${ts(app.reviewedAt + waitHours() * HOUR)}` : null,
    `${e('mail')} **DM delivered:** ${dmed ? 'yes' : 'no'} • [the application](${reviewUrl(app)})`,
  ].filter(Boolean), { thumbnail: avatar(user) }));
  return { ok: true };
}

const rejectForm = (app) => new ModalBuilder().setCustomId(`vouch:rejectsave:${app.id}`).setTitle(`Reject application #${app.id}`)
  .addLabelComponents(new LabelBuilder().setLabel('Reason (optional)').setDescription('They see this in their DM')
    .setTextInputComponent(new TextInputBuilder().setCustomId('reason').setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(300)));

/** Approve / Reject on a review card (staff only) */
async function onReview(interaction, what, id) {
  if (!isStaff(interaction.member)) return reply(interaction, 'error', 'Staff only', 'You need **Manage Roles** (or the ticket staff role) to review applications.');
  const app = V().apps[id];
  if (!app) return reply(interaction, 'error', 'Application not found', 'That application is too old or was removed.');
  const user = await client.users.fetch(app.userId).catch(() => null);
  const member = await interaction.guild?.members.fetch(app.userId).catch(() => null);
  if (app.status !== 'pending') return interaction.update(v2(appCard(app, user, member)));
  if (what === 'reject') return interaction.showModal(rejectForm(app));
  if (busy.has(`r${app.id}`)) return reply(interaction, 'info', 'Already being handled', 'Someone else is answering this application right now.');
  busy.add(`r${app.id}`);
  try {
    await interaction.deferUpdate();
    const res = await decideApp(app, { approve: what === 'approve', by: interaction.user.id, reason: what === 'rejectsave' ? field(interaction, 'reason') : null });
    if (res.error) return interaction.followUp(v2(notice('error', 'Not approved yet', res.error), { ephemeral: true }));
    return interaction.editReply(v2(appCard(app, user, member)));
  } finally {
    busy.delete(`r${app.id}`);
  }
}

// ── /setup vouch ──────────────────────────────────────────────
export const setupVouchOptions = (s) => s.setName('vouch').setDescription('Whitelist: picked roles /vouch people in instantly, everyone else applies')
  .addChannelOption((o) => o.setName('channel').setDescription('The vouch channel: the panel is posted here, and /vouch only works here').addChannelTypes(ChannelType.GuildText))
  .addRoleOption((o) => o.setName('whitelist_role').setDescription('Role a vouch or an approved application gives'))
  .addChannelOption((o) => o.setName('review_channel').setDescription('Staff-only channel where whitelist applications go').addChannelTypes(ChannelType.GuildText))
  .addStringOption((o) => o.setName('store').setDescription('Your store link for "Want to skip the wait?" (or "off")').setMaxLength(200))
  .addBooleanOption((o) => o.setName('enabled').setDescription('False turns vouching and applications off'));

/** A warning when the bot can't post in the review channel, or when everyone can read it */
function channelWarning(guild, channelId) {
  const ch = guild?.channels?.cache?.get(channelId);
  if (!ch?.permissionsFor) return null;
  const me = guild.members?.me;
  if (me && !ch.permissionsFor(me)?.has?.([P.ViewChannel, P.SendMessages])) {
    return `${e('warning')} I can't post in <#${channelId}>: give me **View Channel** and **Send Messages** there.`;
  }
  if (guild.roles?.everyone && ch.permissionsFor(guild.roles.everyone)?.has?.(P.ViewChannel)) {
    return `${e('warning')} Everyone can see <#${channelId}>. Make it staff-only, so applications stay private.`;
  }
  return null;
}

function setupCard(note) {
  const v = V();
  const card = new Card(Colors.light).title('Whitelist setup', 'shieldcheck', v.enabled ? 'On' : 'Off');
  if (note) card.text(note);
  card.sep().text([
    `${e('shieldcheck')} **Whitelist role:** ${v.roleId ? `<@&${v.roleId}>` : '*not set*'} (a vouch or an approved application gives it)`,
    `${e('cart')} **Store link:** ${storeUrl() ? host(storeUrl()) : '*none* (add one with `store:`)'}`,
  ]);
  card.sep();
  card.text(`${e('hash')} **Vouch channel.** The panel is posted here, and \`/vouch\` only works here:`);
  const vouchChannel = new ChannelSelectMenuBuilder().setCustomId('vouch:channel').setPlaceholder('Pick the vouch channel')
    .setChannelTypes(ChannelType.GuildText).setMinValues(1).setMaxValues(1);
  if (v.channelId) vouchChannel.setDefaultChannels(v.channelId);
  card.select(vouchChannel);
  card.text(`${e('crown')} **Who can vouch.** Only these roles can use \`/vouch\`, and their vouch whitelists someone instantly (staff always can):`);
  const roles = new RoleSelectMenuBuilder().setCustomId('vouch:roles').setPlaceholder('Pick the roles that can vouch').setMinValues(0).setMaxValues(10);
  if (v.voucherRoleIds.length) roles.setDefaultRoles(...v.voucherRoleIds.slice(0, 10));
  card.select(roles);
  card.text(`${e('file')} **Where applications go.** Staff approve or reject them there (empty = no applications):`);
  const channel = new ChannelSelectMenuBuilder().setCustomId('vouch:review').setPlaceholder('Pick a staff-only channel for applications')
    .setChannelTypes(ChannelType.GuildText).setMinValues(0).setMaxValues(1);
  if (v.reviewChannelId) channel.setDefaultChannels(v.reviewChannelId);
  card.select(channel);
  card.text(`${e('clock')} **After a rejection,** they can apply again after:`);
  card.select(new StringSelectMenuBuilder().setCustomId('vouch:wait').setPlaceholder('How long they wait')
    .addOptions(WAITS.map(([hours, label]) => ({ label, value: String(hours), default: hours === waitHours() }))));
  return card.buttons(
    btn('vouch:questions', `Edit questions (${questions().length})`, { emoji: 'pencil' }),
    btn('vouch:preview', 'Preview the form', { emoji: 'file' }),
  );
}

async function setupVouch(interaction, c) {
  client ??= c;
  const v = V();
  if (interaction.options.getBoolean('enabled') === false) {
    v.enabled = false;
    save();
    await refreshPanel();
    return reply(interaction, 'ok', 'Whitelist off', '`/vouch` doesn\'t work any more, and the **Apply for whitelist** button is gone from the panel. Run `/setup vouch` again to turn it back on.');
  }
  const channel = interaction.options.getChannel('channel');
  const role = interaction.options.getRole('whitelist_role');
  const review = interaction.options.getChannel('review_channel');
  const store = interaction.options.getString('store')?.trim();
  if (!(channel || v.channelId) || !(role || v.roleId)) {
    return reply(interaction, 'error', 'Pick a channel and a role', 'The first time, give me the vouch `channel` and the `whitelist_role`.');
  }
  if (role) {
    if (role.managed || role.id === interaction.guildId) return reply(interaction, 'error', 'Pick another role', 'Pick a normal role, like **Whitelisted**.');
    const bad = DANGEROUS.filter((p) => role.permissions?.has?.(p));
    if (bad.length) return reply(interaction, 'error', 'That role has staff permissions', `**${clean(role.name)}** has ${bad.slice(0, 3).join(', ')}. The whitelist role is handed out by the bot, so pick a role without staff permissions.`);
    if (role.editable === false) return reply(interaction, 'error', 'My role is too low', `Move my role above **${clean(role.name)}** in Server Settings → Roles, so I can give it out.`);
  }
  let storeLink = v.storeUrl;
  if (store) {
    if (/^off$/i.test(store)) storeLink = null;
    else {
      try {
        storeLink = new URL(/^https?:\/\//i.test(store) ? store : `https://${store}`).href;
      } catch {
        storeLink = null;
      }
      if (!isWebLink(storeLink)) return reply(interaction, 'error', 'Check the store link', 'Type a link like `https://datrenches.tebex.io`.');
    }
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  Object.assign(v, {
    enabled: true, roleId: role?.id ?? v.roleId, reviewChannelId: review?.id ?? v.reviewChannelId ?? null, storeUrl: storeLink,
  });
  save();
  // a channel given: post the panel (again) there. Nothing given: update the one that's up.
  const updated = !channel && await refreshPanel();
  if (!updated) {
    const where = channel?.id ?? v.channelId;
    if (!await postPanel(interaction.client, where)) {
      return interaction.editReply(v2(notice('error', 'Couldn\'t post the panel', `Check that I can send messages in <#${where}>.`)));
    }
  }
  const todo = [!v.voucherRoleIds.length ? '**who can vouch**' : null, !v.reviewChannelId ? '**where applications go**' : null].filter(Boolean);
  return interaction.editReply(v2(setupCard([
    updated ? `${e('check')} Saved. The panel in <#${v.channelId}> is updated.` : `${e('check')} The whitelist panel is posted in <#${v.channelId}>.`,
    todo.length ? `Now pick ${todo.join(' and ')} below.` : null,
    review ? channelWarning(interaction.guild, review.id) : null,
  ])));
}

function questionsForm() {
  const list = questions();
  return new ModalBuilder().setCustomId('vouch:qsave').setTitle('Application questions').addLabelComponents(...[0, 1, 2, 3, 4].map((n) => {
    const input = new TextInputBuilder().setCustomId(`q${n}`).setStyle(TextInputStyle.Short).setRequired(n === 0).setMaxLength(45);
    if (list[n]) input.setValue(list[n].label);
    return new LabelBuilder().setLabel(`Question ${n + 1}`).setDescription(n === 0 ? 'At most 45 characters' : 'Leave it empty to remove it')
      .setTextInputComponent(input);
  }));
}

/** The menus and buttons on the /setup vouch card (Manage Server) */
async function setupComponent(interaction, what) {
  if (!interaction.memberPermissions?.has(P.ManageGuild)) return reply(interaction, 'error', 'No permission', 'You need **Manage Server** to change the whitelist setup.');
  const v = V();
  switch (what) {
    case 'channel': {
      const id = interaction.values?.[0] ?? null;
      if (!id) return interaction.update(v2(setupCard()));
      if (id === v.channelId && await refreshPanel()) return interaction.update(v2(setupCard(`${e('check')} The panel is already in <#${id}>, and \`/vouch\` works there.`)));
      await interaction.deferUpdate(); // posting the panel (with its banner) can take a moment
      const moved = await postPanel(interaction.client, id);
      return interaction.editReply(v2(setupCard(moved
        ? `${e('check')} The panel is now in <#${id}>, and \`/vouch\` only works there.`
        : `${e('warning')} I couldn't post in <#${id}>: give me **View Channel** and **Send Messages** there. The vouch channel is still <#${v.channelId}>.`)));
    }
    case 'roles': {
      v.voucherRoleIds = (interaction.values ?? []).filter((r) => r !== interaction.guildId).slice(0, 10);
      save();
      await refreshPanel();
      return interaction.update(v2(setupCard(`${e('check')} Saved: ${rolesText() ?? 'only staff'} can use \`/vouch\`, and their vouches whitelist people instantly. The panel is updated.`)));
    }
    case 'review': {
      const id = interaction.values?.[0] ?? null;
      v.reviewChannelId = id;
      save();
      await refreshPanel();
      return interaction.update(v2(setupCard(id
        ? [`${e('check')} Applications now go to <#${id}>. The panel has an **Apply for whitelist** button.`, channelWarning(interaction.guild, id)]
        : `${e('minus')} Applications are off: the **Apply for whitelist** button is gone from the panel.`)));
    }
    case 'wait': {
      const hours = Number(interaction.values?.[0]);
      if (WAITS.some(([h]) => h === hours)) v.cooldownHours = hours;
      save();
      return interaction.update(v2(setupCard(`${e('check')} After a rejection, they can apply again ${waitHours() ? `after **${waitText()}**` : '**right away**'}.`)));
    }
    case 'questions':
      return interaction.showModal(questionsForm());
    case 'qsave': {
      const old = questions();
      const next = [];
      for (let n = 0; n < 5; n += 1) {
        const text = field(interaction, `q${n}`);
        if (text) next.push(old.find((q) => q.label === text) ?? { label: trunc(text, 45) }); // an unchanged question keeps its settings
      }
      if (!next.length) return reply(interaction, 'error', 'Keep at least one question', 'The form needs at least one question.');
      v.questions = next;
      save();
      await refreshPanel();
      return interaction.update(v2(setupCard(`${e('check')} Saved ${next.length} question${next.length === 1 ? '' : 's'}. Press **Preview the form** to try it.`)));
    }
    case 'preview':
      return interaction.showModal(applyForm('vouch:previewsend'));
    case 'previewsend': {
      const sample = { id: 0, userId: interaction.user.id, answers: readAnswers(interaction), at: Date.now(), status: 'preview' };
      return interaction.reply(v2([
        notice('info', 'Preview', 'This is what staff see in the review channel. Nothing was sent.'),
        appCard(sample, interaction.user, interaction.member),
      ], { ephemeral: true }));
    }
    default:
      return null;
  }
}

export const onCommand = { vouch: vouchCommand, 'setup.vouch': setupVouch };

export const onComponent = {
  vouch: async (interaction, c, [what, id]) => {
    client ??= c;
    switch (what) {
      case 'apply': return startApply(interaction);
      case 'applysend': return submitApp(interaction);
      case 'approve':
      case 'reject':
      case 'rejectsave': return onReview(interaction, what, id);
      default: return setupComponent(interaction, what);
    }
  },
};

export function register(c) {
  client = c;
  c.on(Events.MessageCreate, (msg) => onMessage(msg).catch((err) => console.warn('[vouch]', err.message)));
}

/** On startup: re-render the posted panel (picks up role, store, brand or emoji changes) and finish removing the
 *  vouch cards and tips that were still showing when the bot stopped */
export async function ready(c) {
  client = c;
  await refreshPanel();
  await sweep();
  if (V().expiring?.length) setTimeout(() => sweep().catch(() => null), SHOW_FOR + 500).unref?.();
}
