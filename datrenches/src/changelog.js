// Changelogs (staff bot → main bot): write an update in your staff Discord and the MAIN bot posts it in your community
// server, so players see it from the bot they already know.
//   /changelog post    opens a form (title, version, what changed; image: adds a picture). A preview only you can see
//                      comes back: pick who gets pinged (no one, or one or more of @everyone, @here and your ping roles),
//                      then press Post.
//                      A draft that wasn't posted is kept for 3 days and filled in again the next time.
//   /changelog edit    changes a posted changelog (the latest, or number:). Editing never pings anyone again.
//   /changelog delete  takes one down again
//   /changelog setup   the channel (default: one called changelog or updates), the ping roles in the ping menu (ping_role:
//                      adds one, remove_ping_role: takes one off), and the lowest staff role that may post (default:
//                      "management"; every role above it, Administrator and the server owner can too, like the staff
//                      verification). Only Administrator or the server owner change it.
// Development channels: a category called Development in your staff Discord (「🛠️」Development) and one in your community
// server (🪁 | Development), with channels of the same names. What the posting rank types in 🛠️》dev-updates, the main
// bot posts in 🛠️・dev-updates, pictures and files included; editing or deleting it in the staff Discord changes or removes
// it there too. A message starting with // stays in the staff Discord. /changelog post in one of them posts in its twin.
// @everyone, @here and a ping role typed by its name ("@dev changes") ping your community server.
// Reading what's typed needs "Message Content Intent" for the staff bot: index.js starts without it when it's off (then
// /changelog post still works there, and the bot says so when someone types).
// Every post, edit and delete is logged in 📣》changelogs (「🔒」Community Logs), not in 👮》staff-actions.
import {
  ButtonStyle, ChannelType, Events, GatewayIntentBits, InteractionContextType, LabelBuilder, ModalBuilder, PermissionFlagsBits,
  SlashCommandBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { mainGuild } from './config.js';
import { e, withEmojiSet } from './emojis.js';
import { logCard, mainClient, sendLog } from './logs.js';
import { managementRoleIn } from './staffVerify.js';
import { db, save } from './store.js';
import {
  btn, Card, Colors, linkBtn, notice, reply, v2,
} from './ui.js';
import {
  clean, quote, size, trunc, ts, userLine,
} from './util.js';

const C = () => db.changelog;
const MAX_IMAGE = 10 * 1024 * 1024; // what a bot may upload in a server without boosts
const MAX_TEXT = 2500; // what changed: the preview shows it with its controls, and Discord allows 4000 characters a message
const DRAFT_DAYS = 3; // a draft that wasn't posted is kept this long
const TEXT_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement];
const posting = new Set(); // people whose Post is on its way: a double click never posts twice

// ── Who may post, and where it goes ───────────────────────────
/** The lowest staff role that may post: /changelog setup poster_role:, or the role called "management" */
function posterRole(guild) {
  return (C().posterRoleId && guild?.roles?.cache.get(C().posterRoleId)) || (guild ? managementRoleIn(guild) : null) || null;
}
const posters = (guild) => {
  const role = posterRole(guild);
  return role ? `${role} or higher` : 'people with Administrator';
};

/** Changing the settings: Administrator or the server owner */
const mayConfigure = (i) => !!i.memberPermissions?.has(PermissionFlagsBits.Administrator) || i.user.id === i.guild?.ownerId;

/** Posting: the poster role or any role above it, Administrator, or the server owner */
function mayPost(i) {
  if (mayConfigure(i)) return true;
  const role = posterRole(i.guild);
  return !!role && (i.member?.roles?.highest?.position ?? -1) >= role.position;
}
const refuse = (i) => reply(i, 'error', 'Not allowed', `Only ${posters(i.guild)} can post changelogs.`);

/** The same for someone who typed a post (a member of the staff Discord) */
function memberMayPost(member) {
  const guild = member?.guild;
  if (!guild) return false;
  if (member.id === guild.ownerId || member.permissions?.has?.(PermissionFlagsBits.Administrator)) return true;
  const role = posterRole(guild);
  return !!role && (member.roles?.highest?.position ?? -1) >= role.position;
}

/** Your community server (the main bot's), or null while the main bot is offline */
function community() {
  const main = mainClient();
  return main ? mainGuild(main) : null;
}

const bare = (name) => String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
/** A channel's name without its emoji: "🛠️》dev-updates" → "dev-updates" */
const plain = (name) => String(name ?? '').replace(/^[^\p{L}\p{N}]+/u, '');

// ── The Development channels ──────────────────────────────────
const DEV = /development/i;
/** A text channel in a category called Development (in either server) */
const isDevChannel = (ch) => !!ch && TEXT_TYPES.includes(ch.type) && DEV.test(ch.parent?.name ?? '');
/** The channel with this name in the Development category of your community server */
const twinIn = (guild, name) => [...(guild?.channels?.cache?.values() ?? [])].find((c) => isDevChannel(c) && bare(c.name) === bare(name)) ?? null;

/** Where a staff Development channel posts: { guild, channel } (channel null: no channel of that name), null for others */
function devTarget(staffChannel) {
  if (!isDevChannel(staffChannel)) return null;
  const guild = community();
  if (guild && staffChannel.guild?.id === guild.id) return null; // the community server's own Development channels
  return { guild, channel: guild ? twinIn(guild, staffChannel.name) : null };
}

/**
 * Where changelogs go: written in a Development channel, its twin in your community server (dev: its name); otherwise
 * the channel /changelog setup picked, or one called changelog or updates.
 * found: picked by its name • gone: the channel picked with /changelog setup was deleted
 */
function destination(d = null) {
  const guild = community();
  if (!guild) return { guild: null, channel: null, found: false, gone: false, dev: null };
  if (d?.dev) {
    const channel = (d.dev.channelId && guild.channels.cache.get(d.dev.channelId)) || twinIn(guild, d.dev.from);
    return { guild, channel: channel ?? null, found: false, gone: false, dev: d.dev.from };
  }
  const picked = C().channelId ? guild.channels.cache.get(C().channelId) : null;
  if (picked) return { guild, channel: picked, found: false, gone: false, dev: null };
  const list = [...guild.channels.cache.values()].filter((c) => TEXT_TYPES.includes(c.type));
  const named = (re) => list.find((c) => re.test(bare(c.name)));
  const channel = named(/^changelogs?$/) ?? named(/^(server)?updates?$/) ?? named(/changelog/) ?? named(/updates?$/) ?? null;
  return { guild, channel, found: !!channel, gone: !!C().channelId, dev: null };
}

/**
 * Who may type in the staff Development channels follows the posting rank: it and every rank above it can, the ranks
 * below only read (@staff's row keeps them out). Returns how many permission rows changed.
 */
async function syncDevRights(guild) {
  const poster = posterRole(guild);
  if (!poster || !guild?.channels?.cache) return 0;
  const targets = [...guild.channels.cache.values()].filter((c) => (c.type === ChannelType.GuildCategory && DEV.test(c.name)) || isDevChannel(c));
  let changed = 0;
  for (const ch of targets) {
    for (const role of guild.roles.cache.values()) {
      if (role.managed || role.id === guild.id) continue;
      const row = ch.permissionOverwrites?.cache?.get(role.id);
      const may = role.position >= poster.position;
      if (!row && !may) continue;
      const now = row?.allow?.has(PermissionFlagsBits.SendMessages) ? true : row?.deny?.has(PermissionFlagsBits.SendMessages) ? false : null;
      if (now === may) continue;
      await ch.permissionOverwrites.edit(role, may ? { ViewChannel: true, SendMessages: true } : { SendMessages: false }, { reason: 'Changelog posting rank changed' });
      changed += 1;
    }
  }
  return changed;
}

// ── Ping roles ────────────────────────────────────────────────
const MAX_PING_ROLES = 22; // a menu holds 25 options: no ping, @everyone, @here and these
const isRoleId = (v) => /^\d{15,25}$/.test(String(v ?? ''));
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The roles of your community server the ping menu offers (/changelog setup ping_role: adds one, remove_ping_role:
 * takes one off). Older versions kept one "updates role" (pingRoleId): it becomes the first ping role, and the
 * changelogs and drafts that pinged it keep pinging it.
 */
function pingRoleIds() {
  const c = C();
  if (!Array.isArray(c.pingRoleIds)) c.pingRoleIds = [];
  if (c.pingRoleId) {
    const old = c.pingRoleId;
    if (!c.pingRoleIds.includes(old)) c.pingRoleIds.unshift(old);
    for (const x of [...Object.values(c.posts ?? {}), ...Object.values(c.drafts ?? {})]) {
      if (x?.ping === 'role' && !Array.isArray(x.pings)) x.pings = [old];
    }
    c.pingRoleId = null;
    save();
  }
  return c.pingRoleIds;
}
/** The ping roles that still exist in your community server, in menu order */
const pingRoles = (guild = community()) => pingRoleIds().map((id) => guild?.roles?.cache?.get(id)).filter(Boolean);

/** Who a draft or changelog pings: 'everyone', 'here' and role IDs (older ones kept one choice in `ping`) */
function pingsOf(x) {
  pingRoleIds(); // an older "updates role" is moved over first
  if (Array.isArray(x?.pings)) return x.pings;
  return ['everyone', 'here'].includes(x?.ping) ? [x.ping] : [];
}
/** Picked in the ping menu (or kept in a draft): only @everyone, @here and the ping roles, in menu order */
function validPings(list) {
  const picked = new Set(list ?? []);
  return ['everyone', 'here', ...pingRoleIds()].filter((v) => picked.has(v));
}

/** Who a changelog pings: the line at the bottom of the post, the mentions Discord may notify, and a name for it */
function pingOf(pings, guild = community()) {
  const all = ['everyone', 'here'].filter((v) => pings.includes(v));
  const roles = pings.filter(isRoleId).map((id) => guild?.roles?.cache?.get(id)).filter(Boolean);
  const text = [...all.map((v) => `@${v}`), ...roles.map((r) => `<@&${r.id}>`)].join(' ');
  return {
    text: text || null,
    allowed: { parse: all.length ? ['everyone'] : [], ...(roles.length ? { roles: roles.map((r) => r.id) } : {}) },
    label: [...all.map((v) => `@${v}`), ...roles.map((r) => `@${r.name}`)].join(', ') || 'no one',
  };
}

/**
 * "@dev changes" typed in a Development post becomes that ping role's mention (longer names first; not in the middle of
 * a word or an email address)
 */
function rolePingsIn(text, guild) {
  const ids = [];
  let out = String(text ?? '');
  for (const r of pingRoles(guild).sort((a, b) => b.name.length - a.name.length)) {
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}_.\\-])@${escapeRe(r.name)}(?![\\p{L}\\p{N}_])`, 'giu'), () => {
      ids.push(r.id);
      return `<@&${r.id}>`;
    });
  }
  return { text: out, roles: [...new Set(ids)] };
}

/** What stops the main bot from posting there (blocking), and whether the ping would notify nobody (silentPing) */
function problemsIn(channel, d) {
  const me = channel.guild?.members?.me;
  const perms = me ? channel.permissionsFor(me) : null;
  if (!perms) return { blocking: ['View Channel'], silentPing: false };
  const names = { ViewChannel: 'View Channel', SendMessages: 'Send Messages', AttachFiles: 'Attach Files' };
  const blocking = ['ViewChannel', 'SendMessages', ...(d.image ? ['AttachFiles'] : [])]
    .filter((p) => !perms.has(PermissionFlagsBits[p])).map((p) => names[p]);
  const pings = pingsOf(d);
  const roles = pings.filter(isRoleId).map((id) => channel.guild?.roles?.cache?.get(id)).filter(Boolean);
  const pingsAll = pings.includes('everyone') || pings.includes('here') || roles.some((r) => !r.mentionable);
  return { blocking, silentPing: pingsAll && !perms.has(PermissionFlagsBits.MentionEveryone) };
}

// ── The changelog ─────────────────────────────────────────────
/** A changelog as players see it. image: the picture's web link (the preview) or attachment://name (the post) */
export function changelogCard(p, { image = null, ping = null } = {}) {
  const card = new Card(Colors.primary)
    .text([`## ${e('megaphone')} ${clean(p.title)}`, `-# ${p.version ? `Version ${clean(p.version)} • ` : ''}${ts(p.at ?? Date.now(), 'D')}`])
    .sep()
    .text(p.text);
  if (image) card.gallery([image]);
  return card.text([`-# Posted by **${clean(p.byName ?? 'the staff team')}**`, ping]);
}

const nameOf = (i) => i.member?.displayName ?? i.user.globalName ?? i.user.username;

function form(customId, d = {}) {
  const title = new TextInputBuilder().setCustomId('title').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(100)
    .setPlaceholder('e.g. New cars and a bigger police station');
  const version = new TextInputBuilder().setCustomId('version').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(30)
    .setPlaceholder('e.g. 1.4');
  const text = new TextInputBuilder().setCustomId('changes').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(MAX_TEXT)
    .setPlaceholder('- Added 5 new cars\n- Fixed the bank robbery\n- Bigger police station');
  if (d.title) title.setValue(trunc(d.title, 100));
  if (d.version) version.setValue(trunc(d.version, 30));
  if (d.text) text.setValue(trunc(d.text, MAX_TEXT));
  return new ModalBuilder().setCustomId(customId).setTitle('Changelog').addLabelComponents(
    new LabelBuilder().setLabel('Title').setTextInputComponent(title),
    new LabelBuilder().setLabel('Version (optional)').setTextInputComponent(version),
    new LabelBuilder().setLabel('What changed')
      .setDescription('One change per line. Start a line with - for a bullet; **bold**, links and #channels work.')
      .setTextInputComponent(text),
  );
}

function readForm(i) {
  const get = (id) => {
    try {
      return String(i.fields.getTextInputValue(id) ?? '').trim();
    } catch {
      return '';
    }
  };
  return { title: get('title'), version: get('version').replace(/^v(?=\d)/i, '') || null, text: get('changes') };
}

/** Their draft that wasn't posted yet (drafts older than DRAFT_DAYS are dropped) */
function draftOf(userId) {
  const drafts = C().drafts;
  for (const [id, d] of Object.entries(drafts)) if (Date.now() - (d.at ?? 0) > DRAFT_DAYS * 864e5) delete drafts[id];
  return drafts[userId] ?? null;
}
const draftGone = () => notice('warn', 'Draft gone', 'This changelog was already posted or thrown away. Start a new one with `/changelog post`.');

/** Who gets pinged: no one, or one or more of @everyone, @here and the ping roles */
function pingMenu(current = []) {
  const options = [
    { label: 'No ping', value: 'none', description: 'Posted quietly' },
    { label: '@everyone', value: 'everyone', description: 'Everyone in the server gets a notification' },
    { label: '@here', value: 'here', description: 'Only people who are online right now' },
    ...pingRoles().slice(0, MAX_PING_ROLES).map((r) => ({
      label: trunc(`@${r.name}`, 100), value: r.id, description: 'Everyone with this role gets a notification',
    })),
  ];
  const picked = new Set(current.length ? current : ['none']);
  return new StringSelectMenuBuilder().setCustomId('clog:ping').setPlaceholder('Who gets pinged? Pick one or more')
    .setMinValues(1).setMaxValues(options.length)
    .addOptions(options.map((o) => ({ ...o, default: picked.has(o.value) })));
}

/** The preview only the writer sees: the changelog exactly as it will look, then where it goes, the ping menu, the buttons */
function previewCards(d) {
  const {
    guild, channel, found, gone, dev,
  } = destination(d);
  const ping = pingOf(pingsOf(d), guild);
  const problems = channel ? problemsIn(channel, d) : { blocking: [], silentPing: false };
  let where;
  if (!guild) where = `${e('warning')} The main bot isn't online right now, so nothing can be posted yet.`;
  else if (!channel && dev) where = `${e('warning')} There's no **${clean(plain(dev))}** channel in the Development category of **${clean(guild.name)}**: make one with the same name there.`;
  else if (!channel) where = `${e('warning')} There's no channel called changelog or updates in **${clean(guild.name)}**: pick one with \`/changelog setup channel:\`.`;
  else {
    where = `${e('hash')} Goes to **#${clean(channel.name)}** in **${clean(guild.name)}**`
      + `${found ? ` (found by its name${gone ? ': the channel picked before is gone' : ''}; pick another with \`/changelog setup\`)` : ''}`;
  }
  const picture = d.image ? trunc(String(d.image.name ?? 'image').replace(/`/g, ''), 60) : null;
  const controls = new Card(Colors.light).title('Preview', 'pencil', 'Only you can see this. Nothing is posted until you press Post.').text([
    where,
    `${e('ping')} Pings **${clean(ping.label)}**${problems.silentPing ? ` ${e('warning')} but the main bot can't ping there (it needs **Mention @everyone, @here and All Roles**), so nobody gets a notification` : ''}`,
    problems.blocking.length ? `${e('warning')} The main bot needs **${problems.blocking.join('**, **')}** in that channel first.` : null,
    picture ? `${e('camera')} Picture: \`${picture}\`${d.image.size ? ` (${size(d.image.size)})` : ''}` : null,
  ]);
  controls.select(pingMenu(pingsOf(d))).buttons(
    btn('clog:post', channel ? trunc(`Post in #${channel.name}`, 80) : 'Post', {
      style: ButtonStyle.Success, emoji: 'megaphone', disabled: !channel || problems.blocking.length > 0,
    }),
    btn('clog:edit', 'Edit', { emoji: 'pencil' }),
    d.image ? btn('clog:noimg', 'Remove picture', { emoji: 'camera' }) : null,
    btn('clog:cancel', 'Throw away', { style: ButtonStyle.Danger, emoji: 'trash' }),
  );
  const preview = changelogCard(d, { image: d.image?.url ?? null, ping: ping.text });
  return [preview.build({ brand: true }), controls.build()]; // the preview gets the brand line, as the post will
}

/** What the writer sees once it's up (and after an edit): a link to it, Edit and Delete */
function postedCard(p, { edited = false } = {}) {
  return new Card(Colors.light)
    .title(`Changelog #${p.n} ${edited ? 'updated' : 'posted'}`, 'check', clean(trunc(p.title, 90)))
    .text([
      `${e('hash')} ${edited ? 'Changed' : 'Posted'} in **#${clean(p.channelName ?? '?')}**${edited ? ' (editing never pings anyone again)' : ` • pinged **${clean(p.pingLabel ?? 'no one')}**`}`,
      '-# Change it with **Edit** or `/changelog edit`, take it down with **Delete** or `/changelog delete`.',
    ])
    .buttons(
      p.url ? linkBtn(p.url, 'Open it', 'link') : null,
      btn(`clog:fix:${p.n}`, 'Edit', { emoji: 'pencil' }),
      btn(`clog:del:${p.n}`, 'Delete', { style: ButtonStyle.Danger, emoji: 'trash' }),
    );
}

function deleteAsk(p) {
  return new Card(Colors.magenta).title(`Delete changelog #${p.n}?`, 'trash', clean(trunc(p.title, 90)))
    .text(`It's removed from **#${clean(p.channelName ?? '?')}** in your community server. This can't be undone.`)
    .buttons(
      btn(`clog:delyes:${p.n}`, 'Delete it', { style: ButtonStyle.Danger, emoji: 'trash' }),
      btn(`clog:delno:${p.n}`, 'Keep it', { emoji: 'check' }),
    );
}

/** In 📣》changelogs: who did it, which changelog, where */
function logChange(i, title, p, extra = []) {
  return sendLog(i.client, 'changelogs', logCard('changelogs', title, 'megaphone').text([
    `${e('crown')} **By:** ${userLine(i.user)}`,
    `${e('file')} **#${p.n} ${clean(trunc(p.title, 100))}**${p.version ? ` • version ${clean(p.version)}` : ''}`,
    `${e('hash')} **Where:** #${clean(p.channelName ?? '?')}${p.url && !p.deletedAt ? ` • [open it](${p.url})` : ''}`,
  ]).text(extra)).catch(() => null);
}

// ── Posted changelogs ─────────────────────────────────────────
const livePosts = () => Object.values(C().posts).filter((p) => !p.deletedAt).sort((a, b) => b.n - a.n);
/** Changelog number n if it's still up, or the latest */
const postOf = (n) => (n ? livePosts().find((p) => p.n === n) ?? null : livePosts()[0] ?? null);
const noPost = (n) => (n ? `There's no changelog #${n} up right now (it may have been deleted).` : 'There\'s no changelog up right now: post one with `/changelog post`.');

/** The channel a changelog was posted in, through the main bot */
async function postChannel(p) {
  const main = mainClient();
  if (!main) return { channel: null, offline: true, error: 'The main bot isn\'t online right now.' };
  const channel = await main.channels.fetch(p.channelId).catch(() => null);
  return channel
    ? { channel, offline: false, error: null }
    : { channel: null, offline: false, error: `The main bot can't find **#${clean(p.channelName ?? '?')}** any more (deleted, or it lost access).` };
}

const extOf = (img) => String(/\.(png|jpe?g|gif|webp)$/i.exec(img.name ?? '')?.[1] ?? /image\/(png|jpe?g|gif|webp)/i.exec(img.type ?? '')?.[1] ?? 'png')
  .toLowerCase().replace('jpeg', 'jpg');

async function download(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = Buffer.from(await res.arrayBuffer());
  if (!data.length) throw new Error('the file was empty');
  if (data.length > MAX_IMAGE) throw new Error(`it's ${size(data.length)}, more than 10 MB`);
  return data;
}

// ── What the buttons and forms do ─────────────────────────────
async function saveDraft(i) {
  const f = readForm(i);
  if (!f.title || !f.text) return reply(i, 'error', 'Something is missing', 'A changelog needs a title and what changed.');
  const d = { ...(draftOf(i.user.id) ?? {}), ...f, byName: nameOf(i), at: Date.now() };
  d.pings = validPings(pingsOf(d)); // a role taken off the ping menu since is dropped
  delete d.ping;
  C().drafts[i.user.id] = d;
  save();
  const cards = previewCards(d);
  return i.isFromMessage?.() ? i.update(v2(cards)) : i.reply(v2(cards, { ephemeral: true }));
}

async function postDraft(i) {
  const d = draftOf(i.user.id);
  if (!d?.title) return i.update(v2(draftGone()));
  const { guild, channel } = destination(d);
  if (!channel || problemsIn(channel, d).blocking.length) return i.update(v2(previewCards(d))); // says what's wrong
  if (posting.has(i.user.id)) return i.deferUpdate();
  posting.add(i.user.id);
  try {
    await i.deferUpdate();
    let files = [];
    let image = null;
    if (d.image) {
      try {
        image = `changelog.${extOf(d.image)}`;
        files = [{ attachment: await download(d.image.url), name: image }];
      } catch (err) {
        return i.followUp(v2(notice('error', 'Not posted', `The picture couldn't be fetched again (${clean(err.message)}). Discord's links to uploads run out after a while: run \`/changelog post\` again with the picture, or press **Remove picture**.`), { ephemeral: true }));
      }
    }
    const n = C().counter + 1;
    const pings = validPings(pingsOf(d));
    const ping = pingOf(pings, guild);
    const p = {
      n, title: d.title, version: d.version ?? null, text: d.text, image: image ? { name: image } : null, pings, pingLabel: ping.label,
      guildId: guild.id, channelId: channel.id, channelName: channel.name, messageId: null, url: null, by: i.user.id, byName: d.byName ?? nameOf(i), at: Date.now(),
    };
    // built with the MAIN bot's emojis: it's the one posting
    const payload = withEmojiSet('main', () => v2(changelogCard(p, { image: image ? `attachment://${image}` : null, ping: ping.text }), { files }));
    payload.allowedMentions = ping.allowed;
    let msg;
    try {
      msg = await channel.send(payload);
    } catch (err) {
      return i.followUp(v2(notice('error', 'Not posted', `Discord refused it: \`${trunc(err.message, 300)}\`. Your draft is still here.`), { ephemeral: true }));
    }
    Object.assign(p, { messageId: msg.id, url: msg.url ?? null });
    C().counter = n;
    C().posts[n] = p;
    delete C().drafts[i.user.id];
    save();
    console.log(`[changelog] #${n} "${p.title}" posted in #${channel.name} by ${i.user.username}`);
    await logChange(i, 'Changelog Posted', p, [`${e('ping')} **Pinged:** ${clean(p.pingLabel)}`, quote(p.text, 800)]);
    return i.editReply(v2(postedCard(p)));
  } finally {
    posting.delete(i.user.id);
  }
}

async function saveEdit(i, n) {
  const answer = (card) => (i.isFromMessage?.() ? i.update(v2(card)) : i.reply(v2(card, { ephemeral: true })));
  const p = postOf(n);
  if (!p) return answer(notice('warn', 'Not changed', noPost(n)));
  const f = readForm(i);
  if (!f.title || !f.text) return answer(notice('error', 'Something is missing', 'A changelog needs a title and what changed.'));
  const { channel, error } = await postChannel(p);
  if (!channel) return answer(notice('error', 'Not changed', error));
  const next = { ...p, ...f, editedAt: Date.now(), editedBy: i.user.id };
  // the picture stays (an edit doesn't upload it again), and no one is pinged again (v2 lets no mentions through)
  const payload = withEmojiSet('main', () => v2(changelogCard(next, { image: next.image ? `attachment://${next.image.name}` : null, ping: pingOf(pingsOf(next)).text }), { upload: false }));
  try {
    await channel.messages.edit(p.messageId, payload);
  } catch (err) {
    if (err?.code === 10008) { // Unknown Message: it was deleted in Discord
      Object.assign(p, { deletedAt: Date.now(), deletedBy: null });
      save();
      return answer(notice('warn', 'It\'s gone', `Changelog #${p.n} was deleted in Discord, so there's nothing to change.`));
    }
    return answer(notice('error', 'Not changed', `Discord refused it: \`${trunc(err.message, 300)}\``));
  }
  Object.assign(p, next);
  save();
  await logChange(i, 'Changelog Edited', p, [quote(p.text, 800)]);
  return answer(postedCard(p, { edited: true }));
}

async function deletePost(i, n) {
  const p = postOf(n);
  if (!p) return i.update(v2(notice('info', 'Already gone', noPost(n))));
  const { channel, offline, error } = await postChannel(p);
  if (offline) return i.update(v2(notice('error', 'Not deleted', error)));
  if (channel) {
    try {
      await channel.messages.delete(p.messageId);
    } catch (err) {
      if (err?.code !== 10008) return i.update(v2(notice('error', 'Not deleted', `Discord refused it: \`${trunc(err.message, 300)}\``)));
    }
  } // no channel: it was deleted, and the changelog with it
  Object.assign(p, { deletedAt: Date.now(), deletedBy: i.user.id });
  save();
  await logChange(i, 'Changelog Deleted', p);
  return i.update(v2(notice('ok', `Changelog #${p.n} deleted`, `It's gone from **#${clean(p.channelName ?? '?')}**.`)));
}

function settingsCard(i) {
  const { guild, channel, found, gone } = destination();
  const roles = guild ? pingRoles(guild) : [];
  const up = livePosts().length;
  let where;
  if (!guild) where = `${e('warning')} **Channel:** can't be checked while the main bot is offline`;
  else if (channel) where = `${e('hash')} **Channel:** #${clean(channel.name)} in **${clean(guild.name)}**${found ? ' (found by its name)' : ''}`;
  else where = `${e('warning')} **Channel:** none. There's no channel called changelog or updates: pick one with \`/changelog setup channel:\``;
  const devs = [...(i.guild?.channels?.cache?.values() ?? [])].filter(isDevChannel);
  const lonely = guild ? devs.filter((c) => !twinIn(guild, c.name)) : [];
  return new Card(Colors.primary).title('Changelogs', 'megaphone', 'Written here, posted by the main bot in your community server').text([
    where,
    gone ? `${e('warning')} The channel picked before was deleted.` : null,
    devs.length ? `${e('hash')} **Development channels:** ${devs.length} here post in the channels of the same name in your community server's Development category${lonely.length ? ` (${e('warning')} none there for ${lonely.map((c) => `#${clean(c.name)}`).join(', ')})` : ''}` : null,
    `${e('ping')} **Ping roles:** ${roles.length ? roles.map((r) => `@${clean(r.name)}`).join(', ') : '*none* (add one with `/changelog setup ping_role:`)'}. The ping menu always has @everyone and @here too, and you can pick several at once.`,
    `${e('crown')} **Who can post:** ${posters(i.guild)}, plus Administrator and the server owner`,
    `${e('list')} **Up right now:** ${up} changelog${up === 1 ? '' : 's'}`,
  ]).text('-# Write one with `/changelog post`, or type it in a Development channel.');
}

async function setup(i) {
  if (!mayConfigure(i)) return reply(i, 'error', 'Not allowed', 'Only the server owner or someone with Administrator can change where changelogs go and who may post them.');
  const guild = community();
  const channelArg = i.options.getString('channel');
  const roleArg = i.options.getString('ping_role');
  const removeArg = i.options.getString('remove_ping_role');
  const poster = i.options.getRole('poster_role');
  if ((channelArg || roleArg || removeArg) && !guild) return reply(i, 'error', 'Main bot offline', 'The main bot has to be online to look at your community server\'s channels and roles.');
  let channel = null;
  if (channelArg) {
    channel = guild.channels.cache.get(channelArg)
      ?? [...guild.channels.cache.values()].find((c) => TEXT_TYPES.includes(c.type) && bare(c.name) === bare(channelArg)) ?? null;
    if (!channel || !TEXT_TYPES.includes(channel.type)) return reply(i, 'error', 'Pick a channel', 'Pick a text or announcement channel from the list: they\'re the channels of your community server.');
  }
  let role = null;
  if (roleArg && roleArg !== 'none') {
    role = guild.roles.cache.get(roleArg) ?? [...guild.roles.cache.values()].find((r) => bare(r.name) === bare(roleArg)) ?? null;
    if (!role || role.id === guild.id || role.managed) return reply(i, 'error', 'Pick a role', 'Pick a role from the list. For everyone, pick @everyone in the ping menu instead.');
  }
  if (poster?.id === i.guild.id) return reply(i, 'error', 'Pick a rank', '@everyone can\'t post changelogs: pick a staff rank (every rank above it can post too).');
  // ping_role: adds a role to the ping menu, remove_ping_role: takes one off ("all": every one)
  const list = pingRoleIds();
  let off = null;
  if (removeArg && removeArg !== 'all') {
    off = list.find((id) => id === removeArg) ?? list.find((id) => bare(guild.roles.cache.get(id)?.name) === bare(removeArg)) ?? null;
    if (!off) return reply(i, 'error', 'Not a ping role', 'Pick one of the ping roles from the list (or **All of them**).');
  }
  const pingList = removeArg === 'all' || roleArg === 'none' ? [] : list.filter((id) => id !== off);
  if (role && !pingList.includes(role.id)) {
    if (pingList.length >= MAX_PING_ROLES) return reply(i, 'error', 'The ping menu is full', `It holds ${MAX_PING_ROLES} roles: take one off with \`remove_ping_role:\` first.`);
    pingList.push(role.id);
  }
  if (channel) C().channelId = channel.id;
  if (roleArg || removeArg) C().pingRoleIds = pingList;
  if (poster) C().posterRoleId = poster.id;
  save();
  if (poster) { // who may type in the Development channels follows the new rank (in the background: it's a few API calls)
    syncDevRights(i.guild)
      .then((n) => n && console.log(`[changelog] Development channels: ${n} permission row${n === 1 ? '' : 's'} changed for the new posting rank`))
      .catch((err) => console.warn(`[changelog] Could not update who may post in the Development channels: ${err.message}`));
  }
  if (poster || roleArg || removeArg) refreshHowtos(i.client); // they say who can post and which roles can be pinged
  return i.reply(v2(settingsCard(i), { ephemeral: true }));
}

// ── Commands ──────────────────────────────────────────────────
export const commands = [
  new SlashCommandBuilder()
    .setName('changelog')
    .setDescription('Write a changelog here: the main bot posts it in your community server')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) => s.setName('post').setDescription('Write a changelog: you see a preview first, pick who gets pinged, then post it')
      .addAttachmentOption((o) => o.setName('image').setDescription('A picture to show under the changes (PNG, JPG, GIF or WebP, up to 10 MB)')))
    .addSubcommand((s) => s.setName('edit').setDescription('Change a changelog that is already posted (default: the latest)')
      .addIntegerOption((o) => o.setName('number').setDescription('Which one (start typing to see them)').setMinValue(1).setAutocomplete(true)))
    .addSubcommand((s) => s.setName('delete').setDescription('Take a posted changelog down again (default: the latest)')
      .addIntegerOption((o) => o.setName('number').setDescription('Which one (start typing to see them)').setMinValue(1).setAutocomplete(true)))
    .addSubcommand((s) => s.setName('setup').setDescription('Where changelogs go, the ping roles, and who may post them')
      .addStringOption((o) => o.setName('channel').setDescription('Channel in your community server (default: one called changelog or updates)').setAutocomplete(true).setMaxLength(100))
      .addStringOption((o) => o.setName('ping_role').setDescription('Add a role from your community server to the ping menu (run it again to add more)').setAutocomplete(true).setMaxLength(100))
      .addStringOption((o) => o.setName('remove_ping_role').setDescription('Take a role off the ping menu').setAutocomplete(true).setMaxLength(100))
      .addRoleOption((o) => o.setName('poster_role').setDescription('Lowest staff rank that may post (default: "management"; every rank above it can too)'))),
];

export const onCommand = {
  'changelog.post': async (i) => {
    if (!mayPost(i)) return refuse(i);
    const att = i.options.getAttachment('image');
    if (att) {
      if (!/^image\/(png|jpe?g|gif|webp)\b/i.test(att.contentType ?? '') && !/\.(png|jpe?g|gif|webp)$/i.test(att.name ?? '')) {
        return reply(i, 'error', 'Not a picture', 'The image has to be a PNG, JPG, GIF or WebP.');
      }
      if ((att.size ?? 0) > MAX_IMAGE) return reply(i, 'error', 'Picture too big', `It's ${size(att.size)}: the bot can upload up to 10 MB.`);
    }
    const d = draftOf(i.user.id) ?? {}; // a draft that wasn't posted is filled in again
    if (att) d.image = { url: att.url, name: att.name ?? 'image.png', size: att.size ?? 0, type: att.contentType ?? null };
    // in a Development channel it goes to the channel of the same name in your community server
    d.dev = isDevChannel(i.channel) ? { from: i.channel.name, channelId: devTarget(i.channel)?.channel?.id ?? null } : null;
    d.at = Date.now();
    C().drafts[i.user.id] = d;
    save();
    return i.showModal(form('clog:form', d));
  },
  'changelog.edit': async (i) => {
    if (!mayPost(i)) return refuse(i);
    const n = i.options.getInteger('number');
    const p = postOf(n);
    if (!p) return reply(i, 'warn', 'Nothing to change', noPost(n));
    return i.showModal(form(`clog:save:${p.n}`, p));
  },
  'changelog.delete': async (i) => {
    if (!mayPost(i)) return refuse(i);
    const n = i.options.getInteger('number');
    const p = postOf(n);
    if (!p) return reply(i, 'warn', 'Nothing to delete', noPost(n));
    return i.reply(v2(deleteAsk(p), { ephemeral: true }));
  },
  'changelog.setup': setup,
};

/** number: the changelogs that are up • channel / ping_role: your community server's channels and roles */
export const onAutocomplete = {
  changelog: (i) => {
    const focused = i.options.getFocused(true);
    const name = typeof focused === 'object' ? focused?.name : null;
    const q = String((typeof focused === 'object' ? focused?.value : focused) ?? '').toLowerCase().trim();
    if (name === 'number') {
      return i.respond(livePosts().filter((p) => !q || String(p.n).startsWith(q) || p.title.toLowerCase().includes(q)).slice(0, 25)
        .map((p) => ({ name: trunc(`#${p.n} ${p.title} (${new Date(p.at).toISOString().slice(0, 10)})`, 100), value: p.n })));
    }
    const guild = community();
    if (!guild) return i.respond([]);
    if (name === 'ping_role') { // the roles that aren't on the ping menu yet
      const on = new Set(pingRoleIds());
      const roles = [...guild.roles.cache.values()]
        .filter((r) => r.id !== guild.id && !r.managed && !on.has(r.id) && r.name.toLowerCase().includes(q))
        .sort((a, b) => b.position - a.position).slice(0, 25);
      return i.respond(roles.map((r) => ({ name: trunc(`@${r.name}`, 100), value: r.id })));
    }
    if (name === 'remove_ping_role') {
      const roles = pingRoles(guild).filter((r) => r.name.toLowerCase().includes(q)).slice(0, 24);
      return i.respond([{ name: 'All of them', value: 'all' }, ...roles.map((r) => ({ name: trunc(`@${r.name}`, 100), value: r.id }))]);
    }
    const isNews = (c) => Number(c.type === ChannelType.GuildAnnouncement);
    const list = [...guild.channels.cache.values()]
      .filter((c) => TEXT_TYPES.includes(c.type) && c.name.toLowerCase().includes(q))
      .sort((a, b) => isNews(b) - isNews(a) || (a.rawPosition ?? a.position ?? 0) - (b.rawPosition ?? b.position ?? 0))
      .slice(0, 25);
    return i.respond(list.map((c) => ({
      name: trunc(`#${c.name}${isNews(c) ? ' (announcement)' : ''}${c.parent?.name ? ` in ${c.parent.name}` : ''}`, 100),
      value: c.id,
    })));
  },
};

export const onComponent = {
  clog: async (i, _client, [what, arg]) => {
    if (!mayPost(i)) return refuse(i);
    const n = Number(arg) || null;
    switch (what) {
      case 'form': return saveDraft(i); // the form was sent: show the preview
      case 'save': return saveEdit(i, n); // the edit form of a posted changelog was sent
      case 'post': return postDraft(i);
      case 'edit': {
        const d = draftOf(i.user.id);
        return d?.title ? i.showModal(form('clog:form', d)) : i.update(v2(draftGone()));
      }
      case 'ping':
      case 'noimg': {
        const d = draftOf(i.user.id);
        if (!d?.title) return i.update(v2(draftGone()));
        if (what === 'ping') {
          d.pings = validPings(i.values); // "No ping" picked next to others: the others win
          delete d.ping;
        } else d.image = null;
        d.at = Date.now();
        save();
        return i.update(v2(previewCards(d)));
      }
      case 'cancel':
        delete C().drafts[i.user.id];
        save();
        return i.update(v2(notice('info', 'Thrown away', 'Nothing was posted. Start again with `/changelog post`.')));
      case 'fix': {
        const p = postOf(n);
        return p ? i.showModal(form(`clog:save:${p.n}`, p)) : i.update(v2(notice('warn', 'Nothing to change', noPost(n))));
      }
      case 'del': {
        const p = postOf(n);
        return i.update(v2(p ? deleteAsk(p) : notice('warn', 'Nothing to delete', noPost(n))));
      }
      case 'delyes': return deletePost(i, n);
      case 'delno': {
        const p = postOf(n);
        return i.update(v2(p ? postedCard(p) : notice('info', 'Kept', 'Nothing was deleted.')));
      }
      default: return null;
    }
  },
};

// ── Posts typed in the Development channels ───────────────────
const MAX_KEPT = 200; // Development posts remembered, so an edit or delete in the staff Discord can follow them
const relayed = () => (C().relayed ??= {});
const inFlight = new Map(); // staff message id -> its post on the way (an edit or delete right after it waits for it)
const hinted = new Map(); // channel id -> when the bot last said it can't read what's typed
const MEDIA = /\.(png|jpe?g|gif|webp|mp4|mov|webm)$/i;
const fileLabel = (name) => `\`${trunc(String(name ?? 'file').replace(/`/g, '\''), 60)}\``;

/** A staff mention means nothing in your community server: roles become their name, Development channels their twin */
function forCommunity(text, staffGuild) {
  return String(text ?? '')
    .replace(/<@&(\d+)>/g, (_, id) => `@${staffGuild?.roles?.cache?.get(id)?.name ?? 'role'}`)
    .replace(/<#(\d+)>/g, (tag, id) => {
      const ch = staffGuild?.channels?.cache?.get(id);
      if (!ch) return tag; // not a staff channel (one of your community server's, pasted in)
      const twin = devTarget(ch)?.channel;
      return twin ? `<#${twin.id}>` : `#${ch.name}`;
    });
}

/** The post's pictures and videos (a gallery) and other files, downloaded so the main bot can upload them itself */
async function filesOf(m) {
  const media = [];
  const files = [];
  const skipped = [];
  let k = 0;
  for (const a of [...(m.attachments?.values() ?? [])].slice(0, 10)) {
    if ((a.size ?? 0) > MAX_IMAGE) {
      skipped.push(`${fileLabel(a.name)} (${size(a.size)}, more than 10 MB)`);
      continue;
    }
    try {
      const data = await download(a.url);
      k += 1;
      const isMedia = /^(image|video)\//i.test(a.contentType ?? '') || MEDIA.test(a.name ?? '');
      const ext = (/\.([a-z0-9]{1,5})$/i.exec(a.name ?? '')?.[1] ?? (isMedia ? 'png' : 'bin')).toLowerCase();
      const base = String(a.name ?? 'file').replace(/\.[^.]*$/, '').replace(/[^\w-]+/g, '_').slice(0, 40) || 'file';
      (isMedia ? media : files).push({ attachment: data, name: isMedia ? `media-${k}.${ext}` : `${k}-${base}.${ext}` });
    } catch (err) {
      skipped.push(`${fileLabel(a.name)} (${clean(err.message)})`);
    }
  }
  return { media, files, skipped };
}

/** A Development post as players see it: what was typed, the pictures, the files, who posted it */
function devCard({
  text, media = [], files = [], byName,
}) {
  const card = new Card(Colors.primary);
  if (String(text ?? '').trim()) card.text(text);
  if (media.length) card.gallery(media.map((n) => `attachment://${n}`));
  for (const f of files) card.file(f);
  return card.text(`-# Posted by **${clean(byName ?? 'the staff team')}**`);
}

/** An answer under the post in the staff Discord, gone again after a while (nobody else needs it) */
function tell(m, kind, title, body, ms = 60_000) {
  return Promise.resolve(m.reply?.({ ...v2(notice(kind, title, body)), allowedMentions: { parse: [], repliedUser: false } }))
    .then((r) => {
      const t = setTimeout(() => r?.delete?.().catch(() => null), ms);
      t.unref?.();
      return r;
    })
    .catch(() => null);
}

/** In 📣》changelogs */
function logDev(client, title, rec, extra = []) {
  return sendLog(client, 'changelogs', logCard('changelogs', title, 'megaphone').text([
    `${e('crown')} **Posted by:** <@${rec.by}> (${clean(rec.byName ?? '?')})`,
    `${e('hash')} **Where:** #${clean(rec.channelName ?? '?')}${rec.url && !rec.deletedAt ? ` • [open it](${rec.url})` : ''}`,
    rec.pinged ? `${e('ping')} **Pinged:** ${rec.pinged}` : null,
  ]).text(extra)).catch(() => null);
}

/** Only the newest MAX_KEPT posts are remembered */
function forget() {
  const all = Object.entries(relayed());
  if (all.length <= MAX_KEPT) return;
  all.sort((a, b) => (a[1].at ?? 0) - (b[1].at ?? 0)).slice(0, all.length - MAX_KEPT).forEach(([id]) => delete relayed()[id]);
}

/** Someone typed in a staff Development channel: the main bot posts it in the channel of the same name */
async function postFromStaff(m) {
  const target = devTarget(m.channel);
  if (!target) return null;
  if (m.content?.startsWith('//')) return null; // a note for the staff: it stays here
  if (!memberMayPost(m.member)) return tell(m, 'error', 'Not posted', `Only ${posters(m.guild)} can post here, so this stays in the staff Discord.`, 30_000);
  if (!m.content && !m.attachments?.size) {
    // without Message Content Intent, Discord shows the bot an empty message
    const reads = m.client?.options?.intents?.has?.(GatewayIntentBits.MessageContent) ?? true;
    if (reads || Date.now() - (hinted.get(m.channelId) ?? 0) < 10 * 60_000) return null; // a sticker: nothing to post
    hinted.set(m.channelId, Date.now());
    return tell(m, 'warn', 'Not posted: I can\'t read posts yet', '**Message Content Intent** is off for the staff bot, so Discord doesn\'t show it what\'s typed here. '
      + 'Turn it on in the Discord Developer Portal (the staff bot → **Bot** → **Message Content Intent** → **Save Changes**), then restart the bots. '
      + 'Until then, `/changelog post` in this channel posts in the same channel of your community server.', 10 * 60_000);
  }
  const { guild, channel } = target;
  if (!guild) return tell(m, 'error', 'Not posted', 'The main bot isn\'t online right now. Post it again in a minute.');
  if (!channel) return tell(m, 'error', 'Not posted', `There's no **${clean(plain(m.channel.name))}** channel in the Development category of **${clean(guild.name)}**. Make one with the same name there.`);
  const { blocking } = problemsIn(channel, { image: m.attachments?.size > 0 });
  if (blocking.length) return tell(m, 'error', 'Not posted', `The main bot needs **${blocking.join('**, **')}** in #${clean(channel.name)} first.`);

  const { media, files, skipped } = await filesOf(m);
  const { text, roles } = rolePingsIn(forCommunity(m.content, m.guild), guild); // "@dev changes" pings that ping role
  if (!text.trim() && !media.length && !files.length) return tell(m, 'error', 'Not posted', `Nothing could be posted: ${skipped.join(', ')}.`);
  const byName = m.member?.displayName ?? m.author?.globalName ?? m.author?.username ?? 'the staff team';
  const all = /@everyone\b/.test(text) ? '@everyone' : /@here\b/.test(text) ? '@here' : null;
  const pinged = [all, ...roles.map((id) => `@${guild.roles.cache.get(id)?.name ?? 'role'}`)].filter(Boolean).join(', ') || null;
  const users = [...new Set([...text.matchAll(/<@!?(\d{15,25})>/g)].map((x) => x[1]))].slice(0, 100);
  // built with the MAIN bot's emojis: it's the one posting
  const payload = withEmojiSet('main', () => v2(devCard({
    text, media: media.map((f) => f.name), files: files.map((f) => f.name), byName,
  }), { files: [...media, ...files] }));
  payload.allowedMentions = { parse: all ? ['everyone'] : [], users, ...(roles.length ? { roles } : {}) };
  let msg;
  try {
    msg = await channel.send(payload);
  } catch (err) {
    return tell(m, 'error', 'Not posted', `Discord refused it: \`${trunc(err.message, 300)}\``);
  }
  const rec = {
    staffChannelId: m.channelId, guildId: guild.id, channelId: channel.id, channelName: channel.name, messageId: msg.id, url: msg.url ?? null,
    by: m.author.id, byName, text, media: media.map((f) => f.name), files: files.map((f) => f.name), pinged, at: Date.now(),
  };
  relayed()[m.id] = rec;
  forget();
  save();
  console.log(`[changelog] ${m.author.username}'s post in #${m.channel.name} is up in #${channel.name}`);
  await m.react?.('✅').catch(() => null);
  if (skipped.length) tell(m, 'warn', 'Posted without some files', `Left out: ${skipped.join(', ')}. The bot can upload files up to 10 MB.`, 120_000);
  return logDev(m.client, 'Development Post', rec, [quote(text || '(pictures only)', 800)]);
}

/** The post was edited in the staff Discord: the same text there (nobody is pinged again; the pictures stay) */
async function editFromStaff(m) {
  if (!relayed()[m.id] && !inFlight.has(m.id)) return null;
  await inFlight.get(m.id);
  const rec = relayed()[m.id];
  if (!rec) return null;
  const now = m.partial ? await m.fetch().catch(() => null) : m;
  if (!now) return null;
  const text = rolePingsIn(forCommunity(now.content, now.guild), community()).text; // the same mentions (an edit never pings)
  // a link preview showing up is an "edit" too; and a post can't be emptied
  if (text === rec.text || (!text.trim() && !rec.media?.length && !rec.files?.length)) return null;
  const { channel, error } = await postChannel(rec);
  if (!channel) return console.warn(`[changelog] A Development post was edited, but not in your community server: ${error.replace(/\*/g, '')}`);
  const payload = withEmojiSet('main', () => v2(devCard({
    text, media: rec.media, files: rec.files, byName: rec.byName,
  }), { upload: false }));
  try {
    await channel.messages.edit(rec.messageId, payload);
  } catch (err) {
    if (err?.code === 10008) { // it was deleted in your community server
      delete relayed()[m.id];
      save();
      return null;
    }
    return console.warn(`[changelog] Could not change a Development post: ${err.message}`);
  }
  Object.assign(rec, { text, editedAt: Date.now() });
  save();
  return logDev(now.client ?? m.client, 'Development Post Edited', rec, [quote(text || '(pictures only)', 800)]);
}

/** The post was deleted in the staff Discord: it comes down in your community server too */
async function deleteFromStaff(m) {
  if (!relayed()[m.id] && !inFlight.has(m.id)) return null;
  await inFlight.get(m.id);
  const rec = relayed()[m.id];
  if (!rec) return null;
  const { channel, offline } = await postChannel(rec);
  if (offline) return console.warn(`[changelog] A Development post was deleted in the staff Discord while the main bot was offline: it's still up in #${rec.channelName}`);
  if (channel) {
    try {
      await channel.messages.delete(rec.messageId);
    } catch (err) {
      if (err?.code !== 10008) return console.warn(`[changelog] Could not delete a Development post: ${err.message}`);
    }
  }
  delete relayed()[m.id];
  save();
  return logDev(m.client, 'Development Post Deleted', { ...rec, deletedAt: Date.now() }, [quote(rec.text || '(pictures only)', 800)]);
}

/** Wait for the Development posts on their way (tests) */
export const devPostsSettled = () => Promise.all([...inFlight.values()]);

// ── The how-to at the bottom of each staff Development channel ───
// Kept at the bottom like a sticky message: once people have posted and it's quiet for a moment, a new copy goes at
// the bottom and the old one is deleted. After a restart it's refreshed in place (its text may have changed).
const HOWTO_QUIET_MS = 4000; // put it back once the channel has been quiet this long…
const HOWTO_MAX_WAIT_MS = 20_000; // …but never wait longer than this
const howtos = () => (C().howto ??= {}); // staff channel id -> message id of its how-to
const howtoTimers = new Map(); // channel id -> { timer, first }
const howtoDeletes = new Set(); // old copies the bot deleted itself

/** What the how-to says in one staff Development channel */
export function howtoCard(channel, client) {
  const target = devTarget(channel);
  const twin = target?.channel;
  const where = twin
    ? `[#${clean(twin.name)}](https://discord.com/channels/${target.guild.id}/${twin.id}) in **${clean(target.guild.name)}**`
    : `**#${clean(plain(channel.name))}** in your community server's Development category`;
  const reads = client?.options?.intents?.has?.(GatewayIntentBits.MessageContent) ?? true;
  const roleNames = target?.guild ? pingRoles(target.guild).map((r) => `**@${clean(r.name)}**`) : [];
  return new Card(Colors.light).title('How to post here', 'pushpin', `Everything posted here goes to ${where}, sent by the main bot`).text([
    !twin && target?.guild ? `${e('warning')} There's no channel with this name in the Development category of **${clean(target.guild.name)}** yet, so nothing can be posted until there is.` : null,
    reads ? null : `${e('warning')} **Typing doesn't work yet:** the staff bot needs **Message Content Intent** (Discord Developer Portal → the staff bot → **Bot**). Until it's on, use \`/changelog post\` here.`,
  ]).text([
    '**1.** Type your post here like a normal message. Pictures, videos and files you attach go with it (up to 10 MB each).',
    '**2.** ✅ under your message means it\'s up. **Bold**, lists, links and # headings work.',
    `**3.** Put **@everyone** or **@here** in it to ping the community server${roleNames.length ? `, or type a ping role's name: ${roleNames.join(', ')}` : ''}. Without one it's posted quietly.`,
    '**4.** Edit your message here and it changes there too. Delete it here and it comes down there.',
    '**5.** Start a message with **//** to keep it here as a note for staff: it\'s never posted.',
  ]).text(`-# Want a title, a version and a preview first? Use \`/changelog post\` in this channel. Who can post here: ${posters(channel.guild)}.`);
}

/** Put the how-to at the bottom (a new copy, then the old one goes). refresh: rewrite it where it is if it's already last. */
async function putHowto(client, channelId, { refresh = false } = {}) {
  const channel = client?.channels?.cache?.get(channelId) ?? await client?.channels?.fetch?.(channelId).catch(() => null);
  if (!channel || !devTarget(channel)) return null; // not a staff Development channel (any more)
  const old = howtos()[channelId] ?? null;
  const payload = v2(howtoCard(channel, client));
  if (old && channel.lastMessageId === old) {
    if (!refresh) return old; // already at the bottom
    try {
      await channel.messages.edit(old, payload);
      return old;
    } catch {
      /* it was deleted: a new copy below */
    }
  }
  const msg = await channel.send(payload);
  howtos()[channelId] = msg.id;
  save();
  if (old && old !== msg.id) {
    howtoDeletes.add(old);
    await channel.messages.delete(old).catch(() => null);
  }
  return msg.id;
}

function scheduleHowto(client, channelId, wait = HOWTO_QUIET_MS) {
  const t = howtoTimers.get(channelId);
  if (t) clearTimeout(t.timer);
  const first = t?.first ?? Date.now();
  const delay = Math.max(0, Math.min(wait, first + HOWTO_MAX_WAIT_MS - Date.now()));
  const timer = setTimeout(() => {
    howtoTimers.delete(channelId);
    withEmojiSet('logs', () => putHowto(client, channelId)).catch((err) => console.warn(`[changelog] How-to in a Development channel: ${err.message}`));
  }, delay);
  timer.unref?.();
  howtoTimers.set(channelId, { first, timer });
}

/** Every how-to rewritten where it is (e.g. the posting rank changed), or put back at the bottom */
function refreshHowtos(client) {
  for (const id of Object.keys(howtos())) {
    withEmojiSet('logs', () => putHowto(client, id, { refresh: true })).catch(() => null);
  }
}

/** Wait for the how-tos about to be put back (tests) */
export async function howtosSettled(client) {
  const ids = [...howtoTimers.keys()];
  for (const id of ids) {
    clearTimeout(howtoTimers.get(id).timer);
    howtoTimers.delete(id);
    await withEmojiSet('logs', () => putHowto(client, id));
  }
}

/**
 * After a restart: every staff Development channel gets its how-to (refreshed in place, or put back at the bottom).
 * The main bot may still be starting (its server tells where each channel posts), so this waits for it a little.
 */
export async function ready(client, { tries = 24 } = {}) {
  if (!community() && tries > 0) {
    const t = setTimeout(() => withEmojiSet('logs', () => ready(client, { tries: tries - 1 })).catch(() => null), 5000);
    t.unref?.();
    return;
  }
  for (const guild of client.guilds?.cache?.values() ?? []) {
    for (const channel of guild.channels?.cache?.values() ?? []) {
      if (!isDevChannel(channel) || !devTarget(channel)) continue;
      await putHowto(client, channel.id, { refresh: true }).catch((err) => console.warn(`[changelog] How-to in #${channel.name}: ${err.message}`));
    }
  }
}

/** Posts, edits and deletes in the staff Development channels (index.js gives the staff bot the intents for them) */
export function register(client) {
  const warn = (err) => console.warn(`[changelog] Development post: ${err?.message ?? err}`);
  client.on?.(Events.MessageCreate, (m) => {
    if (!m.guild || !isDevChannel(m.channel)) return;
    if (m.author?.id !== client.user?.id) scheduleHowto(client, m.channelId); // the how-to goes back to the bottom
    if (m.author?.bot || m.webhookId || m.system) return;
    const run = withEmojiSet('logs', () => postFromStaff(m)).catch(warn).finally(() => inFlight.delete(m.id));
    inFlight.set(m.id, run);
  });
  client.on?.(Events.MessageUpdate, (_before, m) => withEmojiSet('logs', () => editFromStaff(m)).catch(warn));
  const deleted = async (m) => {
    if (howtoDeletes.delete(m.id)) return;
    if (howtos()[m.channelId] === m.id) { // someone deleted the how-to: it comes back
      delete howtos()[m.channelId];
      save();
      scheduleHowto(client, m.channelId, 2000);
      return;
    }
    await deleteFromStaff(m);
  };
  client.on?.(Events.MessageDelete, (m) => withEmojiSet('logs', () => deleted(m)).catch(warn));
  client.on?.(Events.MessageBulkDelete, (list) => withEmojiSet('logs', async () => {
    for (const m of list.values()) await deleted(m);
  }).catch(warn));
  // a channel made in (or moved into) the Development category gets its how-to too
  const maybeNew = (ch) => {
    if (isDevChannel(ch) && devTarget(ch) && !howtos()[ch.id]) scheduleHowto(client, ch.id, 2000);
  };
  client.on?.(Events.ChannelCreate, maybeNew);
  client.on?.(Events.ChannelUpdate, (_before, ch) => maybeNew(ch));
  client.on?.(Events.ChannelDelete, (ch) => {
    if (!howtos()[ch.id]) return;
    delete howtos()[ch.id];
    save();
  });
}
