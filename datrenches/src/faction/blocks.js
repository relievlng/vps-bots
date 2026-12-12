// Gang blocks (faction bot): the part of the map each gang holds (its turf), and the live map of every gang's blocks in
// 🏠︱official-blocks.
//  • A gang's leader draws its turf with /gang → Draw turf (faction staff: /faction → the gang → Draw turf). Someone
//    applying for a gang draws it in their application ticket (Draw turf); it's claimed when faction staff accept it.
//  • Draw turf gives a private link to the drawing page (turf.js): the map in a browser, where they draw around the area
//    they want and press Save. When the page can't be opened (no relay running), or they'd rather, they pick on pictures
//    in Discord instead: an overview of 5×5 numbered squares (750 m each) → pick a square → tick its blocks (150 m
//    each, A1-E5 on the picture) in a menu. Either way the turf is blocks of 150 m, and every change saves.
//  • One gang per block, first come first served. A gang holds up to `blockLimit` blocks (Setup → Tiers, strikes &
//    blocks; 0 = no limit); faction staff aren't held to it and can clear a gang's blocks.
//  • The live map (the whole island with every gang's blocks in its role colour and its name) is edited a few seconds
//    after any change, and each gang's changes are logged in the faction logs with a close-up (one log per gang per 20
//    seconds of changes).
// The grid is in blockGrid.js, the pictures in blockMap.js, the drawing page in turf.js and turf.html.
import {
  ButtonStyle, Events, MessageFlags, StringSelectMenuBuilder,
} from 'discord.js';
import { save } from '../store.js';
import { e } from '../emojis.js';
import { logCard } from '../logs.js';
import {
  btn, Card, linkBtn, notice, reply, v2,
} from '../ui.js';
import { clean, trunc } from '../util.js';
import {
  allGangs, channelLink, F, factionHandler, flog, gangById, gangOf, inFaction, isFactionStaff, layoutChannel,
} from './common.js';
import {
  aroundText, cellKey, clampSquare, clampWindow, gridLabel, nearestArea, REGIONS, regionWindow, SQUARE, squareCells,
  squareRect, startWindow, validCells, WINDOW, windowAround,
} from './blockGrid.js';
import {
  closeUpPicture, distinctColor, fullMapPicture, gangRgb, overviewPicture, squarePicture,
} from './blockMap.js';
import {
  LINK_MINUTES, turfLink, warmTurfTiles,
} from './turf.js';

const MAP_WAIT = 3_000; // the live map is edited this long after the last change
const LOG_WAIT = 20_000; // a gang's changes this close together make one log
const STEP = 2; // squares the overview moves per arrow press
let bot = null; // the faction bot (set in register)

const TK = () => F().tickets;
/** How many blocks a gang may hold (0 = no limit) */
export function blockLimit() {
  const n = Number(F().blockLimit ?? 9);
  return Number.isInteger(n) && n >= 0 ? n : 9;
}
/** A gang's (or an application's) blocks */
export const blocksOf = (holder) => validCells(holder?.blocks);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Where the live map is posted: { channelId, messageId } (in the server layout's cards) */
function slot() {
  const layout = (F().layout ??= {});
  const cards = (layout.cards ??= {});
  return (cards.blocks ??= { channelId: null, messageId: null });
}
function liveMapUrl() {
  const s = slot();
  const guildId = s.channelId ? bot?.channels?.cache?.get(s.channelId)?.guildId : null;
  return guildId && s.messageId ? `https://discord.com/channels/${guildId}/${s.channelId}/${s.messageId}` : null;
}

// ── Who holds what, in which colour ──
/** Every held block: cell -> gang */
function holders() {
  const out = new Map();
  for (const g of allGangs()) for (const k of blocksOf(g)) if (!out.has(k)) out.set(k, g);
  return out;
}

const guildOf = (gang) => (gang?.guildId && bot?.guilds?.cache?.get(gang.guildId)) || bot?.guilds?.cache?.first?.() || null;
/** A gang's own colour: its role's as it is now, else the one it was made with (0 = none) */
function ownColor(gang) {
  const role = gang.roleId ? guildOf(gang)?.roles?.cache?.get(gang.roleId) : null;
  return role?.colors?.primaryColor || role?.color || gang.color || 0;
}
/** Every gang's colour on the maps ([r, g, b]): its own, or (none) a palette colour unlike the others' */
export function gangColors() {
  const out = new Map();
  const gangs = allGangs().sort((a, b) => Number(a.id) - Number(b.id) || String(a.id).localeCompare(String(b.id)));
  for (const g of gangs) {
    const c = ownColor(g);
    if (c) out.set(g.id, gangRgb(c));
  }
  const used = [...out.values()];
  for (const g of gangs) {
    if (out.has(g.id)) continue;
    const rgb = distinctColor(used);
    out.set(g.id, rgb);
    used.push(rgb);
  }
  return out;
}

/** For the pictures: every gang's blocks (but the gang `except`'s) as cell -> { id, name, color } */
function takenBlocks(except = null) {
  const colors = gangColors();
  const out = new Map();
  for (const g of allGangs()) {
    if (g.id === except) continue;
    const info = { id: g.id, name: g.name, color: colors.get(g.id) };
    for (const k of blocksOf(g)) if (!out.has(k)) out.set(k, info);
  }
  return out;
}

// ── Lines and buttons for the other cards ──
/** The gang card's line: "Blocks: 9/9 around Grove Street • live map in #official-blocks" */
export function blocksLine(gang) {
  const keys = blocksOf(gang);
  const where = channelLink('officialBlocks');
  const limit = blockLimit();
  return keys.length
    ? `${e('map')} **Blocks:** ${keys.length}${limit ? `/${limit}` : ''} ${aroundText(keys)}${where ? ` • live map in ${where}` : ''}`
    : `${e('map')} **Blocks:** *none picked yet*${gang.leaderId ? ': the leader draws the gang\'s turf with **Draw turf**' : ''}`;
}
/** The Draw turf button on a gang's card (mode 'm': its leader, 's': faction staff) */
export const blocksButton = (gang, mode) => btn(`fblocks:open:g${gang.id}:${mode === 's' ? 's' : 'm'}`, 'Draw turf', { emoji: 'map' });

/** An application ticket's line about the blocks picked in it */
export function applicationBlocksLine(ticket) {
  const keys = blocksOf(ticket);
  if (!keys.length) return `${e('map')} **Blocks:** none picked yet. <@${ticket.userId}>, press **Draw turf** to draw your gang's turf on the map.`;
  const held = holders();
  const gone = keys.filter((k) => held.has(k)).length;
  return `${e('map')} **Blocks:** ${plural(keys.length, 'block')} picked ${aroundText(keys)}${gone ? ` • ${e('warning')} ${gone} of them ${gone === 1 ? 'is' : 'are'} another gang's now` : ''}`;
}
/** The Draw turf button in an application ticket */
export const applicationBlocksButton = () => btn('fblocks:open:a:a', 'Draw turf', { emoji: 'map' });

// ── Changing blocks ──
/**
 * An accepted application's picks become the new gang's blocks: the ones nobody holds now, up to the limit.
 * Returns { got, taken, over } (cells).
 */
export function claimApplicationBlocks(gang, ticket) {
  const held = holders();
  const want = blocksOf(ticket);
  const free = want.filter((k) => !held.has(k));
  const limit = blockLimit();
  const got = limit ? free.slice(0, limit) : free;
  gang.blocks = got;
  save();
  if (got.length) {
    noteChange(gang, [], ticket.userId);
    queueLiveMap();
  }
  return { got, taken: want.filter((k) => held.has(k)), over: free.slice(got.length) };
}

/** A gang was disbanded: its blocks are free again (the live map drops it; its pending change log is dropped) */
export function gangGone(gang) {
  const p = pending.get(gang.id);
  if (p) clearTimeout(p.timer);
  pending.delete(gang.id);
  if (blocksOf(gang).length) queueLiveMap();
}

// One log per gang for changes close together: what it held before the first, compared when the log is written
const pending = new Map(); // gang id -> { before, by: Set of user IDs, staff, timer }
function noteChange(gang, before, byId, { staff = false } = {}) {
  let p = pending.get(gang.id);
  if (!p) pending.set(gang.id, (p = { before: [...before], by: new Set(), staff: false, timer: null }));
  if (byId) p.by.add(byId);
  p.staff ||= staff;
  clearTimeout(p.timer);
  p.timer = setTimeout(() => inFaction(() => writeLog(gang.id)).catch((err) => console.warn(`[faction-bot] blocks log: ${err.message}`)), LOG_WAIT);
  p.timer.unref?.();
}

async function writeLog(id) {
  const p = pending.get(id);
  if (!p) return;
  clearTimeout(p.timer);
  pending.delete(id);
  const gang = gangById(id);
  if (!gang) return;
  const now = blocksOf(gang);
  const had = new Set(p.before);
  const has = new Set(now);
  const added = now.filter((k) => !had.has(k));
  const removed = p.before.filter((k) => !has.has(k));
  if (!added.length && !removed.length) return;
  const limit = blockLimit();
  const color = gangColors().get(gang.id);
  const pic = now.length ? closeUpPicture({ taken: new Map(now.map((k) => [k, { id: gang.id, name: gang.name, color }])), title: `${gang.name} blocks`, name: 'gang-blocks-log.png' }) : null;
  const card = logCard('faction_blocks', `Blocks Changed • ${gang.name}`, 'map').text([
    `${e('map')} **Now:** ${plural(now.length, 'block')}${now.length ? ` ${aroundText(now)}` : ''}${limit ? ` (a gang can hold ${limit})` : ''}`,
    added.length ? `${e('plus')} **Picked:** ${plural(added.length, 'block')} ${aroundText(added)}` : null,
    removed.length ? `${e('minus')} **Let go:** ${plural(removed.length, 'block')} ${aroundText(removed)}` : null,
    `${e('staff')} **By:** ${[...p.by].map((u) => `<@${u}>`).join(', ') || '*unknown*'}${p.staff ? ' (faction staff)' : ''}`,
  ]);
  if (pic) card.gallery([`attachment://${pic.name}`]);
  flog('faction_blocks', card, pic ? { files: [{ name: pic.name, data: pic.data }] } : undefined);
}

// ── The live map in 🏠︱official-blocks ──
/** The live map card: the whole island with every gang's blocks in its colour, the gangs and their blocks, and a button for leaders */
export function blocksPanel() {
  const pic = fullMapPicture({ taken: takenBlocks() });
  const gangs = allGangs().map((g) => ({ g, keys: blocksOf(g) })).filter((x) => x.keys.length)
    .sort((a, b) => b.keys.length - a.keys.length || a.g.name.localeCompare(b.g.name));
  const total = gangs.reduce((n, x) => n + x.keys.length, 0);
  const limit = blockLimit();
  const card = new Card().title('Official Blocks', 'map', gangs.length
    ? `${plural(gangs.length, 'gang')} hold${gangs.length === 1 ? 's' : ''} ${plural(total, 'block')} • updated <t:${Math.floor(Date.now() / 1000)}:R>`
    : 'No gang holds any blocks yet');
  if (pic) {
    card.gallery([`attachment://${pic.name}`]);
    card.files = [{ attachment: pic.data, name: pic.name }];
  }
  card.sep();
  card.text(gangs.length
    ? [
      ...gangs.slice(0, 25).map(({ g, keys }) => `${e('flag')} ${g.roleId ? `<@&${g.roleId}>` : `**${clean(g.name)}**`}: ${plural(keys.length, 'block')} ${aroundText(keys)}`),
      gangs.length > 25 ? `-# …and ${gangs.length - 25} more gangs` : null,
    ]
    : `${e('info')} No gang has picked its blocks yet.`);
  card.text([
    `${e('pin')} **Gang leaders:** press **Draw my gang's turf** (or \`/gang\` → **Draw turf**) and draw yours on the map. One gang per block${limit ? `, up to ${limit} each` : ''}.`,
    '-# The whole map: open it and zoom in to see the streets. Each block is 150 m across. This map updates by itself a few seconds after any change.',
  ]);
  card.buttons(btn('fblocks:mine', 'Draw my gang\'s turf', { style: ButtonStyle.Danger, emoji: 'pencil' }));
  return card;
}

/** Edits the live map now. False when it isn't posted (or is gone). */
export async function refreshLiveMap() {
  const s = slot();
  if (!bot || !s.channelId || !s.messageId) return false;
  const ch = await bot.channels.fetch(s.channelId).catch(() => null);
  if (!ch?.messages) return false;
  const card = blocksPanel();
  const payload = { ...v2(card), ...(card.files?.length ? {} : { attachments: [] }) };
  return !!(await ch.messages.edit(s.messageId, payload).catch(() => null));
}

let mapTimer = null;
/** Edits the live map a few seconds after the last change (many changes close together: one edit) */
export function queueLiveMap(wait = MAP_WAIT) {
  clearTimeout(mapTimer);
  mapTimer = setTimeout(() => {
    mapTimer = null;
    inFaction(() => refreshLiveMap()).catch((err) => console.warn(`[faction-bot] live blocks map: ${err.message}`));
  }, wait);
  mapTimer.unref?.();
}

/** Writes the waiting logs and edits the live map now (the tests, and shutting down) */
export function flushBlocks() {
  return inFaction(async () => {
    for (const id of [...pending.keys()]) await writeLog(id);
    if (mapTimer) {
      clearTimeout(mapTimer);
      mapTimer = null;
      await refreshLiveMap();
    }
  });
}

// ── The picker ──
/**
 * Whose blocks a picker (or the drawing page) changes, for who: { member, userId, channelId, guildId }.
 * t: "g<gang id>", or "a<ticket channel id>" ("a" alone: this channel's application).
 * mode: 'm' (the leader, from /gang), 's' (faction staff, from /faction: no limit) or 'a' (an application).
 * Returns { kind: 'gang' | 'app', gang | ticket, t, mode, name, keys, limit, user, guildId } or { error: [kind, title, text] }.
 */
function holderFor(who, t, mode) {
  const staff = isFactionStaff(who.member);
  const by = { user: who.userId, guildId: who.guildId ?? null };
  if (String(t ?? '').startsWith('g')) {
    const gang = gangById(t.slice(1));
    if (!gang) return { error: ['error', 'Gang not found', 'That gang doesn\'t exist any more.'] };
    const s = mode === 's';
    if (s ? !staff : gang.leaderId !== who.userId && !staff) {
      return { error: ['error', s ? 'Faction staff only' : 'Leaders only', s ? 'Only faction staff can do that.' : `Only the leader of **${clean(gang.name)}** (or faction staff) can change its blocks.`] };
    }
    return {
      kind: 'gang', gang, t: `g${gang.id}`, mode: s ? 's' : 'm', name: gang.name, keys: blocksOf(gang), limit: s ? 0 : blockLimit(), ...by,
    };
  }
  if (String(t ?? '').startsWith('a')) {
    const channelId = t.length > 1 ? t.slice(1) : who.channelId;
    const ticket = channelId ? TK().open[channelId] : null;
    if (!ticket || ticket.type !== 'application') return { error: ['error', 'Not an open application', 'This gang application isn\'t open any more.'] };
    if (ticket.decision) {
      return {
        error: ['info', 'Already decided', ticket.decision.accepted
          ? 'This application was accepted: the gang\'s leader changes its turf with `/gang` → **Draw turf** now.'
          : 'This application was denied.'],
      };
    }
    if (ticket.userId !== who.userId && !staff) return { error: ['error', 'Not your application', 'Only the person who applied (or faction staff) can pick its blocks.'] };
    const name = ticket.answers?.find((a) => a.id === 'name')?.value || 'Your gang';
    return {
      kind: 'app', ticket, t: `a${channelId}`, channelId, mode: 'a', name, keys: blocksOf(ticket), limit: blockLimit(), ...by,
    };
  }
  return { error: ['error', 'Not found', 'That map isn\'t open any more.'] };
}
const holderOf = (i, t, mode) => holderFor({
  member: i.member, userId: i.user.id, channelId: i.channelId, guildId: i.guildId,
}, t, mode);

/** The blocks being picked, for the pictures */
function mineOf(h, colors = gangColors()) {
  const app = h.kind === 'app';
  return {
    keys: new Set(h.keys),
    name: h.name,
    color: app ? distinctColor([...colors.values()]) : colors.get(h.gang.id),
    label: app ? 'Picked' : 'Yours',
    legend: app ? 'Picked blocks' : 'Your blocks',
  };
}

/** "9/9 blocks around Grove Street" (held: the blocks that are really theirs) */
function countLine(h, held) {
  const limit = h.limit ? `/${h.limit}` : '';
  const where = held.length ? ` ${aroundText(held)}` : '';
  const app = h.kind === 'app' ? ' picked' : '';
  return `${held.length}${limit} block${held.length === 1 && !limit ? '' : 's'}${app}${where}${h.mode === 's' ? ' • no limit for faction staff' : ''}`;
}

const squareMiddle = (qc, qr) => {
  const b = squareRect(qc, qr);
  return { x: (b.west + b.east) / 2, y: (b.north + b.south) / 2 };
};
const placeOf = (qc, qr) => {
  const { x, y } = squareMiddle(qc, qr);
  const a = nearestArea(x, y, 900);
  return a ? a.label ?? a.name : null;
};

/** What's in a square: { mine, others, free } */
function squareCount(h, taken, qc, qr) {
  const own = new Set(h.keys);
  let mine = 0;
  let others = 0;
  for (const { c, r } of squareCells(qc, qr)) {
    const k = cellKey(c, r);
    if (taken.has(k)) others += 1;
    else if (own.has(k)) mine += 1;
  }
  return { mine, others, free: SQUARE * SQUARE - mine - others };
}

function attach(card, pic) {
  if (!pic) return false;
  card.gallery([`attachment://${pic.name}`]);
  card.files = [{ attachment: pic.data, name: pic.name }];
  return true;
}
/** A picker message: the card, and no old picture left on it when this one has none */
const payloadOf = (card) => ({ ...v2(card), ...(card.files?.length ? {} : { attachments: [] }) });

/** A private link to the drawing page for whoever has this picker open (null: the page can't be opened now) */
const drawUrl = (h) => turfLink({
  t: h.t, mode: h.mode, userId: h.user, guildId: h.guildId,
});

function endButtons(h, { draw = true } = {}) {
  const url = liveMapUrl();
  const link = draw ? drawUrl(h) : null;
  return [
    btn(`fblocks:done:${h.t}:${h.mode}`, h.kind === 'app' ? 'Done' : 'Back to the gang', { emoji: h.kind === 'app' ? 'check' : null }),
    link ? linkBtn(link, 'Draw on the map', 'pencil') : null,
    h.keys.length ? btn(`fblocks:clear:${h.t}:${h.mode}`, h.kind === 'app' ? 'Clear my picks' : 'Clear all', { emoji: 'trash' }) : null,
    url ? linkBtn(url, 'Live map', 'map') : null,
  ];
}

/** Draw turf: the private link to the drawing page, and the squares in Discord instead */
function turfCard(h, link, note = null) {
  const taken = takenBlocks(h.kind === 'gang' ? h.gang.id : null);
  const held = h.keys.filter((k) => !taken.has(k));
  const card = new Card().title(`${h.name}: turf`, 'map', countLine(h, held));
  if (note) card.text(note);
  card.text([
    `${e('pencil')} **Draw ${h.kind === 'app' ? 'your gang\'s' : h.mode === 's' ? 'the gang\'s' : 'your'} turf on the map:** press **Draw on the map**, draw around the area you want, then press **Save** on the page. It snaps to blocks of 150 m.`,
    `-# Striped blocks are other gangs'.${h.limit ? ` A gang can hold up to ${h.limit} blocks.` : ''} The link is just for you and works for ${LINK_MINUTES} minutes. Discord may ask before it opens it: it's the bot's own page.`,
  ]);
  const w = startWindow(h.keys);
  card.buttons(
    linkBtn(link, 'Draw on the map', 'pencil'),
    btn(`fblocks:win:${h.t}:${h.mode}:${w.sc}:${w.sr}:o`, 'Pick squares instead', { emoji: 'map' }),
  );
  card.buttons(endButtons(h, { draw: false }));
  return card;
}

/** Where Draw turf starts: the link to the drawing page, or the squares (around `around`) when the page can't be opened now */
function entryCard(h, note = null, around = h.keys) {
  const link = drawUrl(h);
  if (link) return turfCard(h, link, note);
  const w = startWindow(around);
  return overviewCard(h, w.sc, w.sr, note);
}

/** The overview: 5×5 numbered squares with the top-left one at sc, sr */
function overviewCard(h, sc, sr, note = null) {
  const colors = gangColors();
  const taken = takenBlocks(h.kind === 'gang' ? h.gang.id : null);
  const held = h.keys.filter((k) => !taken.has(k));
  const card = new Card().title(`${h.name}: blocks`, 'map', countLine(h, held));
  if (note) card.text(note);
  card.text([
    `${e('pin')} **Pick a square** in the menu (the numbers on the map) to choose blocks in it. Each square is 750 m across: 25 blocks of 150 m.`,
    '-# Striped blocks belong to other gangs. Move with the arrows, or jump to another part of the map.',
  ]);
  if (!attach(card, overviewPicture({ sc, sr, taken, mine: mineOf(h, colors) }))) {
    card.text(`-# ${e('info')} The map picture isn't available. Square 1 is the north-west corner of this area and 25 the south-east one.`);
  }
  const options = [];
  for (let j = 0; j < WINDOW; j++) {
    for (let i = 0; i < WINDOW; i++) {
      const qc = sc + i;
      const qr = sr + j;
      const n = j * WINDOW + i + 1;
      const place = placeOf(qc, qr);
      const count = squareCount(h, taken, qc, qr);
      options.push({
        label: trunc(`Square ${n}${place ? ` • ${place}` : ''}`, 100),
        value: String(n),
        description: trunc([
          count.mine ? `${count.mine} ${h.kind === 'app' ? 'picked' : 'yours'}` : null,
          count.others ? `${count.others} another gang's` : null,
          `${count.free} free`,
        ].filter(Boolean).join(' • '), 100),
      });
    }
  }
  card.select(new StringSelectMenuBuilder().setCustomId(`fblocks:sq:${h.t}:${h.mode}:${sc}:${sr}`).setPlaceholder('Pick a square to choose blocks in…').addOptions(options));
  card.select(new StringSelectMenuBuilder().setCustomId(`fblocks:jump:${h.t}:${h.mode}`).setPlaceholder('Jump to another part of the map…')
    .addOptions(REGIONS.map((r) => ({ label: r.name, value: r.key, description: trunc(r.about, 100) }))));
  const arrow = (label, to, dir) => {
    const w = clampWindow(to.sc, to.sr);
    return btn(`fblocks:win:${h.t}:${h.mode}:${w.sc}:${w.sr}:${dir}`, label, { disabled: w.sc === sc && w.sr === sr });
  };
  card.buttons(
    arrow('◀ West', { sc: sc - STEP, sr }, 'w'),
    arrow('▲ North', { sc, sr: sr - STEP }, 'n'),
    arrow('▼ South', { sc, sr: sr + STEP }, 's'),
    arrow('East ▶', { sc: sc + STEP, sr }, 'e'),
  );
  card.buttons(endButtons(h));
  return card;
}

/** One square close up, with the menu of its blocks */
function squareCard(h, qc, qr, note = null) {
  const colors = gangColors();
  const taken = takenBlocks(h.kind === 'gang' ? h.gang.id : null);
  const held = h.keys.filter((k) => !taken.has(k));
  const place = placeOf(qc, qr);
  const card = new Card().title(`${h.name}: ${place ? `near ${place}` : 'a square out in the county'}`, 'map', countLine(h, held));
  if (note) card.text(note);
  const mine = mineOf(h, colors);
  const cells = squareCells(qc, qr).map(({ c, r, i, j }) => ({ k: cellKey(c, r), label: gridLabel(i, j) }));
  const free = cells.filter(({ k }) => !taken.has(k));
  const ownHere = free.filter(({ k }) => mine.keys.has(k)).length;
  const room = h.limit ? h.limit - (held.length - ownHere) : SQUARE * SQUARE;
  card.text([
    `${e('pin')} **Tick the blocks** you want in the menu: A1 to E5 on the map (letters west to east, numbers north to south). Untick one to let it go. It saves straight away.`,
    h.limit ? `-# ${h.kind === 'app' ? 'A gang' : 'Your gang'} can hold up to **${h.limit}** blocks.` : null,
  ]);
  if (!attach(card, squarePicture({ qc, qr, taken, mine }))) card.text(`-# ${e('info')} The map picture isn't available right now.`);
  if (!free.length) {
    card.text(`${e('info')} Every block in this square is another gang's.`);
  } else if (room <= 0 && !ownHere) {
    card.text(`${e('warning')} ${h.kind === 'app' ? 'You picked' : 'Your gang holds'} ${h.limit} blocks, the most a gang can hold. Let some go in another square first.`);
  } else {
    const max = Math.max(1, Math.min(free.length, Math.max(ownHere, room)));
    card.select(new StringSelectMenuBuilder().setCustomId(`fblocks:set:${h.t}:${h.mode}:${qc}:${qr}`)
      .setPlaceholder(`Tick the blocks you want (up to ${max} here)…`).setMinValues(0).setMaxValues(max)
      .addOptions(free.map(({ k, label }) => ({
        label, value: k, default: mine.keys.has(k), description: mine.keys.has(k) ? (h.kind === 'app' ? 'picked' : 'yours') : 'free',
      }))));
  }
  const move = (label, dq, dir) => {
    const to = clampSquare(qc + dq[0], qr + dq[1]);
    return btn(`fblocks:view:${h.t}:${h.mode}:${to.qc}:${to.qr}:${dir}`, label, { disabled: to.qc === qc && to.qr === qr });
  };
  const { x, y } = squareMiddle(qc, qr);
  const w = windowAround(x, y);
  card.buttons(
    move('◀ West', [-1, 0], 'w'),
    move('▲ North', [0, -1], 'n'),
    move('▼ South', [0, 1], 's'),
    move('East ▶', [1, 0], 'e'),
    btn(`fblocks:win:${h.t}:${h.mode}:${w.sc}:${w.sr}:o`, 'All squares', { emoji: 'map' }),
  );
  card.buttons(endButtons(h));
  return card;
}

/** The menu's picks for a square saved: { added, removed, lost (another gang's now), over (past the limit), keys } */
function saveSquare(h, qc, qr, values) {
  const inSquare = new Set(squareCells(qc, qr).map(({ c, r }) => cellKey(c, r)));
  const picked = new Set((values ?? []).filter((k) => inSquare.has(k)));
  const held = holders();
  const before = [...h.keys];
  const current = new Set(before);
  const removed = before.filter((k) => inSquare.has(k) && !picked.has(k));
  let added = [...picked].filter((k) => !current.has(k));
  const lost = added.filter((k) => held.has(k) && held.get(k).id !== h.gang?.id);
  added = added.filter((k) => !lost.includes(k));
  let over = [];
  if (h.limit) {
    const room = Math.max(0, h.limit - (before.length - removed.length));
    over = added.slice(room);
    added = added.slice(0, room);
  }
  const keys = before.filter((k) => !removed.includes(k)).concat(added);
  (h.kind === 'gang' ? h.gang : h.ticket).blocks = keys;
  save();
  h.keys = keys;
  return {
    added, removed, lost, over, keys, before,
  };
}

const fromEphemeral = (i) => !!i.message?.flags?.has?.(MessageFlags.Ephemeral);
/** Shows a picker screen: on the user's own (ephemeral) message, or as a new one from a message everyone sees */
async function present(i, build) {
  if (fromEphemeral(i)) await i.deferUpdate();
  else await i.deferReply({ flags: MessageFlags.Ephemeral });
  return i.editReply(payloadOf(build()));
}

/** After an application's picks change: its ticket card shows them */
async function refreshTicket(channelId) {
  try {
    const { refreshTicketCard } = await import('./tickets.js'); // loaded here: tickets.js imports this file
    await refreshTicketCard(bot, channelId);
  } catch (err) {
    console.warn(`[faction-bot] blocks: ticket card: ${err.message}`);
  }
}

async function onBlocks(i, client, [what, t, mode, a, b]) {
  bot ??= client;
  if (what === 'mine') { // the button on the live map
    const gang = gangOf(i.user.id);
    if (gang?.leaderId === i.user.id) {
      const h = holderOf(i, `g${gang.id}`, 'm');
      if (h.error) return reply(i, ...h.error);
      return present(i, () => entryCard(h));
    }
    if (gang) return reply(i, 'info', 'Leaders only', `Only ${gang.leaderId ? `<@${gang.leaderId}>` : 'the leader'}, the leader of **${clean(gang.name)}**, can draw its turf.`);
    if (isFactionStaff(i.member)) return reply(i, 'info', 'Faction staff', 'To change a gang\'s turf, open it with `/faction` (pick the gang) and press **Draw turf**.');
    const apply = channelLink('applications') ?? (F().tickets.apply.channelId ? `<#${F().tickets.apply.channelId}>` : null);
    return reply(i, 'info', 'You\'re not in a gang', `Gang leaders draw their gang's turf here.${apply ? ` Want to run a gang? Apply in ${apply}.` : ''}`);
  }

  const h = holderOf(i, t, mode);
  if (h.error) return fromEphemeral(i) ? i.update(payloadOf(notice(...h.error))) : reply(i, ...h.error);
  switch (what) {
    case 'open':
      return present(i, () => entryCard(h));
    case 'win': {
      const w = clampWindow(a, b);
      return present(i, () => overviewCard(h, w.sc, w.sr));
    }
    case 'jump': {
      const w = regionWindow(i.values?.[0]);
      return present(i, () => overviewCard(h, w.sc, w.sr));
    }
    case 'sq': {
      const n = Number(i.values?.[0]);
      const w = clampWindow(a, b);
      if (!Number.isInteger(n) || n < 1 || n > WINDOW * WINDOW) return present(i, () => overviewCard(h, w.sc, w.sr));
      const q = clampSquare(w.sc + ((n - 1) % WINDOW), w.sr + Math.floor((n - 1) / WINDOW));
      return present(i, () => squareCard(h, q.qc, q.qr));
    }
    case 'view': {
      const q = clampSquare(a, b);
      return present(i, () => squareCard(h, q.qc, q.qr));
    }
    case 'set': {
      const q = clampSquare(a, b);
      await i.deferUpdate();
      const res = saveSquare(h, q.qc, q.qr, i.values);
      const label = (k) => {
        const [c, r] = k.split(',').map(Number);
        return gridLabel(c - q.qc * SQUARE, r - q.qr * SQUARE);
      };
      const list = (keys) => keys.map(label).join(', ');
      const changed = res.added.length || res.removed.length;
      const note = [
        changed
          ? `${e('check')} **Saved.**${res.added.length ? ` Added ${list(res.added)}.` : ''}${res.removed.length ? ` Let go of ${list(res.removed)}.` : ''}`
          : `${e('info')} Nothing changed.`,
        res.lost.length ? `${e('warning')} ${list(res.lost)} ${res.lost.length === 1 ? 'was' : 'were'} just taken by another gang.` : null,
        res.over.length ? `${e('warning')} ${list(res.over)} ${res.over.length === 1 ? 'wasn\'t' : 'weren\'t'} added: a gang can hold ${h.limit} blocks.` : null,
        changed && h.kind === 'gang' ? `-# The live map${channelLink('officialBlocks') ? ` in ${channelLink('officialBlocks')}` : ''} updates in a few seconds.` : null,
        changed && h.kind === 'app' ? '-# They\'re on your application. They become your gang\'s blocks when it\'s accepted (the ones nobody has taken by then).' : null,
      ].filter(Boolean).join('\n');
      if (changed && h.kind === 'gang') {
        noteChange(h.gang, res.before, i.user.id, { staff: h.mode === 's' });
        queueLiveMap();
      }
      if (changed && h.kind === 'app') await refreshTicket(h.channelId);
      return i.editReply(payloadOf(squareCard(h, q.qc, q.qr, note)));
    }
    case 'clear': {
      const app = h.kind === 'app';
      return i.update(payloadOf(new Card().title(app ? 'Clear your picked blocks?' : `Clear ${h.name}'s blocks?`, 'trash').text(app
        ? `The ${plural(h.keys.length, 'block')} you picked come off your application.`
        : `**${clean(h.name)}** lets go of all ${plural(h.keys.length, 'block')}, and other gangs can take them.`).buttons(
        btn(`fblocks:clearyes:${h.t}:${h.mode}`, 'Clear them', { style: ButtonStyle.Danger, emoji: 'trash' }),
        btn(`fblocks:open:${h.t}:${h.mode}`, 'Keep them', { emoji: 'cross' }),
      )));
    }
    case 'clearyes': {
      await i.deferUpdate();
      const before = [...h.keys];
      (h.kind === 'gang' ? h.gang : h.ticket).blocks = [];
      save();
      h.keys = [];
      if (before.length && h.kind === 'gang') {
        noteChange(h.gang, before, i.user.id, { staff: h.mode === 's' });
        queueLiveMap();
      }
      if (before.length && h.kind === 'app') await refreshTicket(h.channelId);
      return i.editReply(payloadOf(entryCard(h, `${e('trash')} ${before.length ? `Let go of ${plural(before.length, 'block')}.` : 'There were no blocks to let go.'}`, before)));
    }
    case 'done': {
      if (h.kind === 'app') {
        return i.update(payloadOf(notice('ok', 'Blocks picked', h.keys.length
          ? `${plural(h.keys.length, 'block')} ${aroundText(h.keys)} ${h.keys.length === 1 ? 'is' : 'are'} on your application. Faction staff see them on the ticket.`
          : 'No blocks are picked. You can pick them any time before the application is accepted.')));
      }
      const { gangCard } = await import('./gangs.js'); // loaded here: gangs.js imports this file
      return i.update(payloadOf(gangCard(h.gang, { viewer: i.member, mode: h.mode })));
    }
    default:
      return null;
  }
}

export const onComponent = { fblocks: onBlocks };

// ── The drawing page (turf.js) ──
/** Who a link to the drawing page is for, checked again now: { h } (as holderFor), or { status, error } */
export async function webHolder(link) {
  if (!bot) return { status: 503, error: ['error', 'The faction bot is starting', 'It isn\'t connected to Discord right now. Try again in a minute.'] };
  const guild = (link.g && bot.guilds?.cache?.get(link.g)) || null;
  let member = guild?.members?.cache?.get(link.u) ?? null;
  if (!member && guild?.members?.fetch) member = await guild.members.fetch(link.u).catch(() => null);
  const h = holderFor({
    member, userId: link.u, channelId: null, guildId: link.g,
  }, link.t, link.m);
  return h.error ? { status: 403, error: h.error } : { h };
}

const hex = (rgb) => `#${rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
/** What the drawing page shows: whose turf, its blocks, every other gang's (striped there) */
export function webState(h) {
  const colors = gangColors();
  const taken = takenBlocks(h.kind === 'gang' ? h.gang.id : null);
  const others = new Map();
  for (const [k, info] of taken) {
    let o = others.get(info.id);
    if (!o) others.set(info.id, (o = { name: info.name, color: hex(info.color), cells: [] }));
    o.cells.push(k);
  }
  const mine = h.keys.filter((k) => !taken.has(k));
  return {
    id: h.t,
    kind: h.kind,
    mode: h.mode,
    name: h.name,
    limit: h.limit,
    color: hex(mineOf(h, colors).color),
    mine,
    lost: h.keys.length - mine.length, // picked before, another gang's now (an application's)
    others: [...others.values()].sort((a, b) => b.cells.length - a.cells.length || a.name.localeCompare(b.name)),
    liveMap: h.kind === 'gang' ? liveMapUrl() : null,
  };
}

/**
 * Saves a drawing from the page. cells: the blocks drawn; base: the blocks the page started from, so a change made
 * meanwhile (in Discord, or on another page) is kept unless this drawing changed that block too. Other gangs' blocks
 * are left out. Over the limit, nothing is saved (unless the drawing only lets blocks go).
 * Returns { changed, message, notes } or { error, message }.
 */
export async function saveDrawing(h, cells, base, userId) {
  const before = [...h.keys];
  const want = new Set(validCells(cells));
  const from = base == null ? new Set(before) : new Set(validCells(base));
  const next = before.filter((k) => !from.has(k) || want.has(k));
  const have = new Set(next);
  for (const k of want) {
    if (!from.has(k) && !have.has(k)) {
      next.push(k);
      have.add(k);
    }
  }
  const taken = takenBlocks(h.kind === 'gang' ? h.gang.id : null);
  const lost = next.filter((k) => taken.has(k));
  const keys = next.filter((k) => !taken.has(k));
  const had = new Set(before);
  const kept = new Set(keys);
  const added = keys.filter((k) => !had.has(k));
  const removed = before.filter((k) => !kept.has(k));
  const app = h.kind === 'app';
  if (h.limit && keys.length > h.limit && added.length) {
    return {
      error: 'limit',
      message: `${app || h.mode === 's' ? 'A gang' : 'Your gang'} can hold ${h.limit} blocks, and this drawing has ${keys.length}. Rub ${keys.length - h.limit} out, then save again.`,
    };
  }
  const changed = added.length > 0 || removed.length > 0;
  if (changed) {
    (app ? h.ticket : h.gang).blocks = keys;
    save();
    h.keys = keys;
    if (app) await refreshTicket(h.channelId);
    else {
      noteChange(h.gang, before, userId, { staff: h.mode === 's' });
      queueLiveMap();
    }
  }
  const now = keys.length ? `${plural(keys.length, 'block')} ${aroundText(keys)}` : null;
  let message;
  if (!changed) message = 'Nothing changed: this is what was saved already.';
  else if (app) message = now ? `Saved on your application: ${now}. They become your gang's turf when it's accepted (the blocks nobody has taken by then).` : 'Saved: no blocks are picked on your application now.';
  else message = `Saved: ${h.name} holds ${now ?? 'no blocks'} now. The live map updates in a few seconds.`;
  const notes = lost.length ? [`${plural(lost.length, 'block')} ${lost.length === 1 ? 'is' : 'are'} another gang's, so ${lost.length === 1 ? 'it was' : 'they were'} left out.`] : [];
  return {
    changed, message, notes, added: added.length, removed: removed.length,
  };
}

/** On startup: post the live map in 🏠︱official-blocks when the server layout has that channel and it isn't up yet */
export async function ready(client) {
  bot = client;
  warmTurfTiles(); // the drawing page's map of the whole island, made in the background
  const channelId = layoutChannel('officialBlocks');
  if (!channelId) return;
  const s = slot();
  if (s.channelId && s.messageId) {
    const ch = await client.channels.fetch(s.channelId).catch(() => null);
    if (await ch?.messages?.fetch(s.messageId).catch(() => null)) return; // it's up (the setup refreshed it just now)
  }
  const ch = await client.channels.fetch(channelId).catch(() => null);
  if (!ch?.send) return;
  const msg = await ch.send(v2(blocksPanel())).catch((err) => {
    console.warn(`[faction-bot] Could not post the live blocks map: ${err.message}`);
    return null;
  });
  if (!msg) return;
  Object.assign(s, { channelId: ch.id, messageId: msg.id });
  save();
  console.log(`[faction-bot] Posted the live blocks map in #${ch.name}`);
}

export function register(client) {
  bot = client;
  // a gang's role colour changed: the live map shows the new one
  client.on(Events.GuildRoleUpdate, factionHandler('role colour', async (before, after) => {
    const colour = (r) => r?.colors?.primaryColor ?? r?.color ?? 0;
    if (colour(before) === colour(after)) return;
    const gang = allGangs().find((g) => g.roleId === after.id);
    if (gang && blocksOf(gang).length) queueLiveMap();
  }));
}
