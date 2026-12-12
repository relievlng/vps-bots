// Payment mode's changes in Discord, and putting them back.
//  • payment.js (payment mode): applyHold() swaps every panel and card the bots keep (verify, tickets, rules, status,
//    staff applications, giveaways, the faction cards…) for the payment notice, and posts the notice once in every log
//    channel. Each message is saved as it was in data/payment-hold.json BEFORE it's changed.
//  • bots.js (normal start): restoreHold() puts every saved message back exactly as it was and deletes the notices,
//    before the features refresh their own panels. Once everything is back the file goes.
import fs from 'node:fs';
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, MessageFlags, Routes, SectionBuilder, SeparatorBuilder,
  SeparatorSpacingSize, TextDisplayBuilder, ThumbnailBuilder,
} from 'discord.js';
import { config } from './config.js';
import { CONTACT, DEFAULT_MESSAGE, HOLD_FILE } from './paymentFlag.js';

const COLOR = 0xf59e0b; // amber: stands out next to the purple and red cards
const TITLE = 'Payment not received';
const V2 = MessageFlags.IsComponentsV2;
const EDITABLE_FLAGS = MessageFlags.SuppressEmbeds | MessageFlags.IsComponentsV2; // the only flags an edit may set
export const GONE = new Set([10003, 10008, 50001]); // Unknown Channel, Unknown Message, Missing Access: nothing to put back

// ── The notice ───────────────────────────────────────────────
// ┃ ## ⚠️ Payment not received                                       [the bot's picture]
// ┃ Payment was not received. Please contact the bot owner **@pmxl** for assistance.
// ┃ ─────────────────────────────────────────────
// ┃ 🔒 **On hold:** commands, buttons, panels and logs
// ┃ ✅ **Once it's paid:** everything comes back exactly as it was
// ┃ -# Da Trenches · on hold since <the time payment mode went on>
// ┃ [💬 Contact @pmxl]  (opens their Discord profile)
// look: { since: when payment mode went on (ISO), icon: the bot's picture (noticeIcon), logs: a log channel's copy }

/** "@pmxl" in bold, so the contact stands out (names that are bold already stay as they are) */
export const boldHandles = (text) => String(text).replace(/(^|[\s(])(@[\w.]{0,31}\w)(?![\w*])/g, '$1**$2**');

const unix = (iso) => {
  const t = Date.parse(iso ?? '');
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
};

const HELD = '🔒 **On hold:** commands, buttons, panels and logs';
const BACK = "✅ **Once it's paid:** everything comes back exactly as it was";
const CONTACT_URL = `https://discord.com/users/${CONTACT.id}`;

/** The bot's picture for the notice (its server's icon if it has none); null when there's neither */
export function noticeIcon(client) {
  if (client?.user?.avatar) return client.user.displayAvatarURL({ extension: 'png', size: 256 });
  return client?.guilds?.cache?.first?.()?.iconURL({ extension: 'png', size: 256 }) ?? null;
}

const footer = ({ logs = false, since = null } = {}) => {
  const t = unix(since);
  return `-# ${logs ? 'No logs are posted here until then' : config.brand}${t ? ` · on hold since <t:${t}:f>` : ''}`;
};

/** Does the notice name the contact ("@pmxl")? A text set in Bot Control that names someone else gets no button */
const namesContact = (message) => new RegExp(String.raw`(^|[^\w])@${CONTACT.name}(?!\w)`, 'i').test(message || DEFAULT_MESSAGE);

/** The "Contact @pmxl" button (it opens their Discord profile), null when the notice doesn't name them */
const contactRow = (message) => (namesContact(message)
  ? new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(CONTACT_URL)
    .setLabel(`Contact @${CONTACT.name}`).setEmoji('💬'))
  : null);

/** The notice as a Components V2 card */
export function noticeCard(message, look = {}) {
  const head = new TextDisplayBuilder().setContent(`## ⚠️ ${TITLE}\n${boldHandles(message || DEFAULT_MESSAGE)}`);
  const card = new ContainerBuilder().setAccentColor(COLOR);
  if (look.icon) {
    card.addSectionComponents(new SectionBuilder().addTextDisplayComponents(head)
      .setThumbnailAccessory(new ThumbnailBuilder().setURL(look.icon).setDescription(config.brand)));
  } else {
    card.addTextDisplayComponents(head);
  }
  card.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`${HELD}\n${BACK}\n${footer(look)}`));
  const row = contactRow(message);
  if (row) card.addActionRowComponents(row);
  return card;
}

/** The notice as an ephemeral reply (discord.js interaction.reply) */
export const noticeReply = (message, look) => ({ components: [noticeCard(message, look)], flags: V2 | MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

/** The notice as a new message (REST body) */
const noticeMessage = (message, look) => ({ components: [noticeCard(message, look).toJSON()], flags: V2, allowed_mentions: { parse: [] } });

/** The edit that swaps a message for the notice: a card on Components V2 messages, an embed on older ones */
export function noticeEdit(original, message, look = {}) {
  if (original.flags & V2) return noticeMessage(message, look);
  const t = unix(look.since);
  return {
    content: '',
    embeds: [{
      color: COLOR,
      title: `⚠️ ${TITLE}`,
      description: boldHandles(message || DEFAULT_MESSAGE),
      fields: [
        { name: '🔒 On hold', value: 'Commands, buttons, panels and logs', inline: true },
        { name: "✅ Once it's paid", value: 'Everything comes back exactly as it was', inline: true },
      ],
      ...(look.icon ? { thumbnail: { url: look.icon } } : {}),
      footer: { text: config.brand },
      ...(t ? { timestamp: new Date(t * 1000).toISOString() } : {}),
    }],
    components: [contactRow(message)?.toJSON()].filter(Boolean),
    allowed_mentions: { parse: [] },
  };
}

/** A message that already shows the notice (it must never be saved as "how it was") */
export const isNotice = (raw) => JSON.stringify([raw?.components ?? [], raw?.embeds ?? []]).includes(`⚠️ ${TITLE}`);

/** The notice as a web page: the bots' own pages (e.g. the turf drawing page) while payment mode is on */
export function noticePage(message, look = {}) {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const bold = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  const t = unix(look.since);
  const since = t ? ` · on hold since ${new Date(t * 1000).toUTCString().replace(/:\d\d GMT$/, ' UTC')}` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${TITLE}</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0e0e13;color:#dbdee1;font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:560px;margin:24px;padding:24px 28px;border-radius:10px;background:#2b2d31;border-left:4px solid #f59e0b;box-shadow:0 10px 40px #0008}
h1{margin:0 0 6px;font-size:22px;color:#fff}p{margin:0}b{color:#fff}hr{border:0;border-top:1px solid #ffffff1a;margin:16px 0}
.small{margin-top:6px;font-size:13px;color:#949ba4}
a{display:inline-block;margin-top:16px;padding:7px 14px;border-radius:4px;background:#4e5058;color:#fff;text-decoration:none;font-size:14px;font-weight:500}
a:hover{background:#6d6f78}
</style></head>
<body><main><h1>⚠️ ${TITLE}</h1><p>${bold(boldHandles(message || DEFAULT_MESSAGE))}</p><hr>
<p>${bold(HELD)}</p><p>${bold(BACK)}</p><p class="small">${esc(config.brand)}${esc(since)}</p>
${namesContact(message) ? `<a href="${CONTACT_URL}">💬 Contact @${esc(CONTACT.name)}</a>` : ''}</main></body></html>`;
}

// ── What payment mode changes ────────────────────────────────
const isId = (v) => typeof v === 'string' && /^\d{17,20}$/.test(v);
const entries = (obj) => Object.entries(obj && typeof obj === 'object' ? obj : {});

/** Every panel and card the bots keep in data/db.json: [{ what, channelId, messageId }] (never the relay's address) */
export function panelRefs(db) {
  const refs = new Map();
  const add = (what, channelId, messageId) => {
    if (isId(channelId) && isId(messageId) && !refs.has(messageId)) refs.set(messageId, { what, channelId, messageId });
  };
  const one = (what, o) => add(what, o?.channelId, o?.messageId);
  one('verify panel', db.verify);
  one('ticket panel', db.tickets);
  one('development ticket panel', db.tickets?.dev);
  for (const [channelId, t] of entries(db.tickets?.open)) add('ticket', channelId, t?.messageId);
  for (const id of Array.isArray(db.rules?.messageIds) ? db.rules.messageIds : []) add('rules', db.rules.channelId, id);
  one('server status panel', db.status);
  one('staff application panel', db.staffApps);
  add('staff applications card', db.staffApps?.reviewChannelId, db.staffApps?.controlMessageId);
  for (const [, a] of entries(db.staffApps?.apps)) add('staff application', a?.reviewChannelId ?? db.staffApps?.reviewChannelId, a?.reviewMessageId);
  one('staff verify panel', db.staffVerify);
  one('vouch panel', db.vouch);
  for (const [, a] of entries(db.vouch?.apps)) add('vouch application', a?.reviewChannelId ?? db.vouch?.reviewChannelId, a?.reviewMessageId);
  one('honeypot', db.honeypot);
  for (const [, g] of entries(db.giveaways)) one('giveaway', g);
  for (const [channelId, s] of entries(db.sticky)) add('sticky message', channelId, s?.messageId);
  for (const [, p] of entries(db.changelog?.posts)) if (!p?.deletedAt) one('changelog', p);
  one('restart announcement', db.restarts?.last);
  for (const [messageId, r] of entries(db.reactionRoles)) add('reaction roles', r?.channelId, messageId);
  for (const [name, c] of entries(db.faction?.layout?.cards)) one(`faction ${name} card`, c);
  one('faction application panel', db.faction?.tickets?.apply);
  one('faction support panel', db.faction?.tickets?.support);
  for (const [channelId, t] of entries(db.faction?.tickets?.open)) add('faction ticket', channelId, t?.messageId);
  one('faction verify panel', db.faction?.verify);
  for (const [, gang] of entries(db.faction?.gangs)) {
    for (const s of Array.isArray(gang?.strikes) ? gang.strikes : []) {
      one('strike card', s);
      add('strike card', gang.channels?.strike ?? gang.posts?.strike, s?.postMessageId); // the copy in the gang's own channel
    }
  }
  if (isId(db.relay?.messageId)) refs.delete(db.relay.messageId); // the FiveM bridge reads the relay's address there
  return [...refs.values()];
}

/** The log channels: each gets the notice once, then no logs until payment mode is off */
export function logChannelIds(db) {
  return [...new Set(Object.values(db.logs && typeof db.logs === 'object' ? db.logs : {})
    .filter((t) => t && typeof t === 'object' && !t.off)
    .flatMap((t) => [t.channelId, t.webhookChannelId])
    .filter(isId))];
}

// ── data/payment-hold.json ───────────────────────────────────
// { since, messages: [{ bot, what, channelId, messageId, original }], notices: [{ bot, channelId, messageId }] }
let hold = null;

function loadHold() {
  if (hold) return hold;
  hold = { since: null, messages: [], notices: [] };
  let text;
  try {
    text = fs.readFileSync(HOLD_FILE, 'utf8');
  } catch {
    return hold; // nothing saved
  }
  try {
    const j = JSON.parse(text);
    hold = { since: j.since ?? null, messages: Array.isArray(j.messages) ? j.messages : [], notices: Array.isArray(j.notices) ? j.notices : [] };
  } catch (err) {
    const copy = `${HOLD_FILE}.broken-${Date.now()}`;
    fs.copyFileSync(HOLD_FILE, copy);
    console.warn(`[payment] data/payment-hold.json could not be read (${err.message}). A copy was kept: ${copy}`);
  }
  return hold;
}

function saveHold() {
  const h = loadHold();
  if (!h.messages.length && !h.notices.length) {
    fs.rmSync(HOLD_FILE, { force: true });
    return;
  }
  const tmp = `${HOLD_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(h));
  fs.renameSync(tmp, HOLD_FILE); // all or nothing: a half-written file never replaces a good one
}

/** Is anything waiting to be put back for this bot ('main' | 'staff' | 'faction'), or for any bot */
export function heldFor(key) {
  if (!hold && !fs.existsSync(HOLD_FILE)) return false;
  const h = loadHold();
  return [...h.messages, ...h.notices].some((m) => !key || m.bot === key);
}

const drop = (list, item) => {
  const i = list.indexOf(item);
  if (i >= 0) list.splice(i, 1);
};

/** Runs fn on every item, at most `limit` at a time */
export async function eachLimited(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

// ── Saving a message, and putting it back ────────────────────
/** What's needed to put a message back as it was (from Discord's copy of it) */
export function asItWas(raw) {
  return {
    flags: raw.flags ?? 0,
    content: raw.content ?? '',
    embeds: (raw.embeds ?? []).filter((e) => !e.type || e.type === 'rich'), // link previews come back by themselves
    components: raw.components ?? [],
    attachments: (raw.attachments ?? []).map((a) => ({ id: a.id, filename: a.filename })),
  };
}

/**
 * The edit that puts a saved message back. Not everything Discord sends when a message is read is accepted in an edit:
 * component ids go (Discord gives them out) and pictures keep only their link. The message's own files (pictures and
 * files the bot uploaded with it) are attachment://name again: they stay on the message while it shows the notice (an
 * edit without "attachments" keeps them, the way the bots' own edits keep a banner), and their web links expire after a
 * day or so. links: their web links instead, for when Discord can't find a file any more (a file box becomes a line
 * with its link: a file box only takes attachment://).
 */
export function restoreEdit(o, { links = false } = {}) {
  const files = new Map((o.attachments ?? []).map((a) => [a.id, a.filename]));
  const ref = (url, attachmentId) => {
    const id = attachmentId ?? /\/attachments\/\d+\/(\d+)\//.exec(String(url ?? ''))?.[1];
    return id && files.has(id) ? `attachment://${files.get(id)}` : url;
  };
  /** The name of the message's own file in a picture or file box (Discord marks those with attachment_id), else null */
  const ownName = (media) => {
    if (!media?.attachment_id) return null;
    const seg = /\/attachments\/\d+\/\d+\/([^/?#]+)/.exec(String(media.url ?? ''))?.[1];
    if (!seg) return null;
    try {
      return decodeURIComponent(seg);
    } catch {
      return seg;
    }
  };
  const media = (v) => {
    const name = files.has(v.attachment_id) ? null : ownName(v);
    return { url: name && !links ? `attachment://${name}` : ref(v.url, v.attachment_id) };
  };
  const clean = (node) => {
    if (Array.isArray(node)) return node.map(clean);
    if (!node || typeof node !== 'object') return node;
    if (links && node.type === 13 && node.file?.url && !String(node.file.url).startsWith('attachment://') && ownName(node.file)) {
      return { type: 10, content: `📎 [${ownName(node.file)}](${node.file.url})` };
    }
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === 'id' && typeof node.type === 'number') continue; // a component's id (an emoji's id stays)
      if ((k === 'media' || k === 'file') && v && typeof v === 'object' && !Array.isArray(v)) out[k] = media(v);
      else out[k] = clean(v);
    }
    if (node.type === 13) { // a file's name and size are Discord's
      delete out.name;
      delete out.size;
    }
    return out;
  };
  const flags = (o.flags ?? 0) & EDITABLE_FLAGS;
  if (flags & V2) return { components: clean(o.components ?? []), flags, allowed_mentions: { parse: [] } };
  const cleanEmbed = (e) => {
    const out = {};
    for (const k of ['title', 'description', 'url', 'timestamp', 'color', 'fields']) if (e[k] != null) out[k] = e[k];
    if (e.author?.name) out.author = { name: e.author.name, ...(e.author.url ? { url: e.author.url } : {}), ...(e.author.icon_url ? { icon_url: ref(e.author.icon_url) } : {}) };
    if (e.footer?.text) out.footer = { text: e.footer.text, ...(e.footer.icon_url ? { icon_url: ref(e.footer.icon_url) } : {}) };
    if (e.image?.url) out.image = { url: ref(e.image.url) };
    if (e.thumbnail?.url) out.thumbnail = { url: ref(e.thumbnail.url) };
    return out;
  };
  return { content: o.content ?? '', embeds: (o.embeds ?? []).map(cleanEmbed), components: clean(o.components ?? []), flags, allowed_mentions: { parse: [] } };
}

/** Which of our bots wrote this message: { key, raw } (null when it's gone, or none of them did) */
async function findOwn(clients, ref) {
  const keys = Object.keys(clients).filter((k) => clients[k]?.isReady?.());
  // each bot is in its own server: ask the one that has the channel first
  keys.sort((a, b) => Number(clients[b].channels.cache.has(ref.channelId)) - Number(clients[a].channels.cache.has(ref.channelId)));
  for (const key of keys) {
    const client = clients[key];
    const raw = await client.rest.get(Routes.channelMessage(ref.channelId, ref.messageId)).catch(() => null);
    if (raw?.author?.id === client.user.id) return { key, raw };
  }
  return null;
}

/** Reads one message the way Discord sends it (for checks) */
export const readMessage = (client, channelId, messageId) => client.rest.get(Routes.channelMessage(channelId, messageId));

/**
 * Payment mode: swaps every panel and card for the notice, and posts it once in every log channel. clients: { main,
 * staff, faction } (logged in; a bot that isn't is left out). Safe to run again after a restart in payment mode: a
 * message saved before keeps what was saved then. warn(line) gets each problem. since: when payment mode went on (the
 * notice says so). Returns counts for the console.
 */
export async function applyHold(clients, db, message, warn, { since = null } = {}) {
  const h = loadHold();
  h.since ??= new Date().toISOString();
  const saved = new Map(h.messages.map((m) => [m.messageId, m]));
  const res = { changed: 0, notices: 0, failed: 0 };
  for (const ref of panelRefs(db)) {
    try {
      let entry = saved.get(ref.messageId);
      if (!entry) {
        const own = await findOwn(clients, ref);
        if (!own || isNotice(own.raw)) continue; // deleted, not one of ours, or already the notice with nothing saved
        entry = { bot: own.key, what: ref.what, channelId: ref.channelId, messageId: ref.messageId, original: asItWas(own.raw) };
        h.messages.push(entry);
        saved.set(entry.messageId, entry);
        saveHold(); // saved before it changes, so it can always be put back
      }
      const client = clients[entry.bot];
      if (!client?.isReady?.()) continue;
      await client.rest.patch(Routes.channelMessage(entry.channelId, entry.messageId), { body: noticeEdit(entry.original, message, { since, icon: noticeIcon(client) }) });
      res.changed += 1;
    } catch (err) {
      res.failed += 1;
      warn(`Could not show the notice on the ${ref.what} (channel ${ref.channelId}): ${err.message}`);
    }
  }
  const staff = clients.staff;
  if (staff?.isReady?.()) {
    const posted = new Set(h.notices.filter((n) => n.messageId).map((n) => n.channelId));
    await eachLimited(logChannelIds(db).filter((id) => !posted.has(id)), 4, async (channelId) => {
      let n = h.notices.find((x) => x.channelId === channelId);
      try {
        if (n) {
          // posted before, but the bots stopped before Discord's answer came: it may be there already
          const [there] = await postedNotices(staff, channelId, h.since);
          if (there) {
            n.messageId = there.id;
            saveHold();
            return;
          }
        } else {
          n = { bot: 'staff', channelId, messageId: null };
          h.notices.push(n);
          saveHold(); // saved before it's posted: if the bots stop while it's on its way, the put-back still finds it
        }
        const msg = await staff.rest.post(Routes.channelMessages(channelId), { body: noticeMessage(message, { logs: true, since, icon: noticeIcon(staff) }) });
        n.messageId = msg.id;
        saveHold();
      } catch (err) {
        if (GONE.has(err?.code)) { // a log channel that was deleted, or one the bot can't see any more
          drop(h.notices, n);
          saveHold();
          return;
        }
        res.failed += 1;
        warn(`Could not post the notice in log channel ${channelId}: ${err.message}`);
      }
    });
  }
  res.notices = h.notices.filter((n) => n.messageId).length;
  return res;
}

/**
 * This bot's payment notices in a channel that were posted as new messages. They were never edited, unlike a message
 * that was swapped for the notice (that one goes back as it was, never deleted). Finds a notice whose id never came
 * back because the bots stopped while it was on its way. Only this round's (since: when payment mode went on): a
 * notice left over from an earlier round stays where it is.
 */
async function postedNotices(client, channelId, since) {
  const list = await client.rest.get(Routes.channelMessages(channelId), { query: new URLSearchParams({ limit: '50' }) });
  const from = Date.parse(since ?? '') - 60_000; // a minute's slack for the VPS clock
  return (Array.isArray(list) ? list : [])
    .filter((m) => m.author?.id === client.user?.id && !m.webhook_id && !m.edited_timestamp && isNotice(m)
      && !(Date.parse(m.timestamp) < from));
}

/**
 * Normal start after payment mode: puts back every message this bot swapped (key: 'main' | 'staff' | 'faction'), then
 * deletes its notices in the log channels in the background. null when there's nothing for this bot.
 */
export async function restoreHold(client, key, warn) {
  if (!heldFor(key)) return null;
  const h = loadHold();
  const mine = h.messages.filter((m) => m.bot === key);
  const notices = h.notices.filter((n) => n.bot === key);
  const res = { restored: 0, gone: 0, failed: 0, notices: notices.length };
  for (const entry of mine) {
    try {
      await client.rest.patch(Routes.channelMessage(entry.channelId, entry.messageId), { body: restoreEdit(entry.original) });
      res.restored += 1;
      drop(h.messages, entry);
    } catch (err) {
      if (GONE.has(err?.code)) {
        res.gone += 1;
        drop(h.messages, entry);
      } else {
        res.failed += 1;
        entry.tries = (entry.tries ?? 0) + 1;
        if (entry.tries >= 3) drop(h.messages, entry); // tried at three starts: let it go (its feature can post it again)
        warn(`Could not put the ${entry.what} back (channel ${entry.channelId}): ${err.message}${entry.tries >= 3 ? '. Gave up on it: set it up again if it still shows the notice.' : '. Trying again at the next start.'}`);
      }
    }
    saveHold();
  }
  // the notices in the log channels: deleted while the bots carry on starting
  eachLimited(notices, 4, async (n) => {
    try {
      // one whose id never came back (the bots stopped while it was on its way) is looked for in its channel
      const ids = n.messageId ? [n.messageId] : (await postedNotices(client, n.channelId, h.since)).map((m) => m.id);
      for (const id of ids) await client.rest.delete(Routes.channelMessage(n.channelId, id));
      drop(h.notices, n);
    } catch (err) {
      n.tries = (n.tries ?? 0) + 1;
      if (GONE.has(err?.code) || n.tries >= 3) drop(h.notices, n);
      else warn(`Could not delete the payment notice in log channel ${n.channelId}: ${err.message}. Trying again at the next start.`);
    }
    saveHold();
  }).catch((err) => warn(`Deleting the payment notices stopped: ${err.message}`));
  return res;
}
