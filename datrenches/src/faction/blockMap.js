// Pictures of the gang blocks (faction bot), drawn on the in-game map (../mapImage.js): the overview and the square a
// gang leader picks blocks on, a close-up of a gang's blocks for the logs, and the live map in #official-blocks: the
// whole island with every gang's blocks in its colour and its name on them. Under the smaller pictures a strip says
// whose colour is whose, with the whole island small and a box for where the picture is; the live map has a panel
// beside the island instead. Without the map tiles (data/map/atlas) there are no pictures: the cards say it in words.
import {
  mapArea, areaSize, drawIsland, islandSize, mapTilesAt, mapVersion, DARK, WHITE,
} from '../mapImage.js';
import { encodePng } from '../png.js';
import { fontText, textSize, drawText } from '../font.js';
import {
  CELL, SQUARE, WINDOW, ORIGIN, parseCell, cellKey, cellRect, squareRect, squareCells, windowRect, regionWindow, gridLabel,
  patches, AREAS,
} from './blockGrid.js';

const PANEL = [30, 31, 34]; // the strip under the map
const MUTED = [181, 186, 193];
const PLACE = [255, 236, 179]; // place names
const PALETTE = [
  [239, 68, 68], [59, 130, 246], [34, 197, 94], [234, 179, 8], [168, 85, 247], [249, 115, 22],
  [236, 72, 153], [20, 184, 166], [132, 204, 22], [14, 165, 233], [244, 63, 94], [99, 102, 241],
];

/** Whether pictures can be drawn: the map tiles are there (checked at Legion Square) */
export const hasMap = () => mapTilesAt(195, -934);

const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
/** The palette colour least like any of `used` ([r, g, b] each): for a gang (or an applicant) with no colour of its own */
export function distinctColor(used = []) {
  let best = PALETTE[0];
  let far = -1;
  for (const c of PALETTE) {
    const d = used.length ? Math.min(...used.map((u) => distance(c, u))) : 0;
    if (d > far) { far = d; best = c; }
  }
  return best;
}

/**
 * A gang's colour as [r, g, b]: `color` (a role colour 0xRRGGBB or "#rrggbb"; 0 / none = no colour), else one from a
 * palette picked by `seed` (the gang id), so it stays the same. Very dark colours are lightened to show on the map.
 */
export function gangRgb(color, seed = '') {
  let n = typeof color === 'string' && /^#?[0-9a-f]{6}$/i.test(color.trim()) ? parseInt(color.trim().replace('#', ''), 16) : Number(color);
  let rgb;
  if (Number.isInteger(n) && n > 0 && n <= 0xffffff) rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  else {
    n = 0;
    for (const ch of String(seed)) n = (n * 31 + ch.charCodeAt(0)) >>> 0;
    rgb = PALETTE[n % PALETTE.length];
  }
  const lum = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
  return lum < 60 ? rgb.map((v) => Math.round(v + (255 - v) * 0.4)) : rgb;
}

// ── Drawing ──
function blend(img, x, y, [r, g, b], a) {
  const i = (y * img.width + x) * 3;
  img.rgb[i] += (r - img.rgb[i]) * a;
  img.rgb[i + 1] += (g - img.rgb[i + 1]) * a;
  img.rgb[i + 2] += (b - img.rgb[i + 2]) * a;
}

/** Fills [x0, x1) × [y0, y1), cut to the picture */
function box(img, x0, y0, x1, y1, color, alpha = 1) {
  const ax = Math.max(0, Math.round(x0)); const bx = Math.min(img.width, Math.round(x1));
  const ay = Math.max(0, Math.round(y0)); const by = Math.min(img.height, Math.round(y1));
  for (let y = ay; y < by; y++) for (let x = ax; x < bx; x++) blend(img, x, y, color, alpha);
}

/** Diagonal stripes over [x0, x1) × [y0, y1): "another gang's" */
function hatch(img, x0, y0, x1, y1, color, alpha, gap = 10) {
  const ax = Math.max(0, Math.round(x0)); const bx = Math.min(img.width, Math.round(x1));
  const ay = Math.max(0, Math.round(y0)); const by = Math.min(img.height, Math.round(y1));
  for (let y = ay; y < by; y++) for (let x = ax; x < bx; x++) if ((x + y) % gap < 2) blend(img, x, y, color, alpha);
}

/** A border `width` pixels thick just inside [x0, x1) × [y0, y1) */
function frame(img, x0, y0, x1, y1, width, color, alpha = 1) {
  box(img, x0, y0, x1, y0 + width, color, alpha);
  box(img, x0, y1 - width, x1, y1, color, alpha);
  box(img, x0, y0 + width, x0 + width, y1 - width, color, alpha);
  box(img, x1 - width, y0 + width, x1, y1 - width, color, alpha);
}

/** Text (already through fontText) cut to fit maxW pixels: "LONG GANG NA.." */
function fit(text, maxW, scale) {
  if (textSize(text, scale)[0] <= maxW) return text;
  let t = text;
  while (t.length > 1 && textSize(`${t.trimEnd()}..`, scale)[0] > maxW) t = t.slice(0, -1);
  return `${t.trimEnd()}..`;
}

const PAD = (scale) => scale * 2 + 2;
/** How big a name tag for this text is: [w, h] */
const pillSize = (text, scale) => {
  const [w, h] = textSize(text, scale);
  return [w + 2 * PAD(scale), h + 2 * PAD(scale)];
};
/** A name tag: a dark box (with a border in `border`, a colour) and white text, top-left at x, y. Returns its box. */
function pill(img, text, x, y, { scale = 2, border = null, color = WHITE } = {}) {
  const [w, h] = pillSize(text, scale);
  box(img, x, y, x + w, y + h, DARK, 0.78);
  if (border) frame(img, x, y, x + w, y + h, 2, border, 1);
  drawText(img, text, x + PAD(scale), y + PAD(scale), { scale, color, outline: 0 });
  return { x, y, w, h };
}

/** Where a w×h label can go around cx, cy without covering one already placed (boxes), inside W×H; null: nowhere */
function spot(boxes, w, h, cx, cy, W, H, tries = [[0, 0], [0, -1], [0, 1], [1, 0], [-1, 0]]) {
  for (const [tx, ty] of tries) {
    const x = Math.round(Math.max(3, Math.min(W - w - 3, cx - w / 2 + tx * (w / 2 + 8))));
    const y = Math.round(Math.max(3, Math.min(H - h - 3, cy - h / 2 + ty * (h + 6))));
    if (boxes.every((o) => x + w + 4 <= o.x || o.x + o.w + 4 <= x || y + h + 4 <= o.y || o.y + o.h + 4 <= y)) return { x, y, w, h };
  }
  return null;
}

// ── Blocks on a picture ──
/** Block edges in picture pixels (whole pixels, so blocks side by side share their edge) */
function gridOf(view) {
  const colX = (c) => Math.round(view.px(ORIGIN.x + c * CELL, ORIGIN.y)[0]);
  const rowY = (r) => Math.round(view.px(ORIGIN.x, ORIGIN.y - r * CELL)[1]);
  const cellBox = (k) => {
    const { c, r } = parseCell(k);
    return [colX(c), rowY(r), colX(c + 1), rowY(r + 1)];
  };
  return { colX, rowY, cellBox };
}
const inView = (img, [x0, y0, x1, y1]) => x1 > 0 && y1 > 0 && x0 < img.width && y0 < img.height;

/**
 * The blocks to draw, one group per gang: taken (block -> { id, name, color }, every gang's) and mine ({ keys: Set,
 * name, color, label }, the blocks being picked; a block another gang holds counts as theirs). Mine comes last.
 */
function groupsOf(taken, mine) {
  const by = new Map();
  for (const [k, gang] of taken) {
    if (!parseCell(k) || !gang) continue;
    const id = gang.id ?? gang;
    if (!by.has(id)) by.set(id, { name: String(gang.name ?? 'Gang'), color: gang.color ?? PALETTE[0], keys: [], mine: false });
    by.get(id).keys.push(k);
  }
  const out = [...by.values()];
  if (mine) out.push({ name: String(mine.name ?? 'Gang'), color: mine.color ?? PALETTE[0], keys: [...(mine.keys ?? [])].filter((k) => parseCell(k) && !taken.has(k)), mine: true });
  return out;
}

/** Fills the blocks in their gang's colour (other gangs' striped when `hatched`) and draws each gang's outline */
function paint(img, g, groups, { hatched }) {
  for (const grp of groups) {
    for (const k of grp.keys) {
      const [x0, y0, x1, y1] = g.cellBox(k);
      if (!inView(img, [x0, y0, x1, y1])) continue;
      box(img, x0, y0, x1, y1, grp.color, grp.mine ? 0.5 : 0.42);
      if (hatched && !grp.mine) hatch(img, x0, y0, x1, y1, DARK, 0.3);
    }
  }
  for (const grp of groups) outline(img, g, grp.keys, grp.color, grp.mine ? 4 : 3);
}

/** A line round a gang's blocks (not between two of its own), in its colour with a thin dark edge outside */
function outline(img, g, keys, color, width) {
  const set = new Set(keys);
  for (const k of set) {
    const { c, r } = parseCell(k);
    const [x0, y0, x1, y1] = g.cellBox(k);
    if (!inView(img, [x0 - 2, y0 - 2, x1 + 2, y1 + 2])) continue;
    if (!set.has(cellKey(c, r - 1))) { box(img, x0, y0 - 1, x1, y0, DARK, 0.55); box(img, x0, y0, x1, y0 + width, color); }
    if (!set.has(cellKey(c, r + 1))) { box(img, x0, y1, x1, y1 + 1, DARK, 0.55); box(img, x0, y1 - width, x1, y1, color); }
    if (!set.has(cellKey(c - 1, r))) { box(img, x0 - 1, y0, x0, y1, DARK, 0.55); box(img, x0, y0, x0 + width, y1, color); }
    if (!set.has(cellKey(c + 1, r))) { box(img, x1, y0, x1 + 1, y1, DARK, 0.55); box(img, x1 - width, y0, x1, y1, color); }
  }
}

/**
 * Each gang's name on its biggest patch of blocks (and on other patches of minCells or more): in the middle of the
 * patch when it fits inside, else just under (or over, or beside) it, so small patches stay visible. A name that
 * can't go anywhere without covering another name or another gang's blocks is left off (the legend has it).
 */
/** Every patch of blocks on the picture: { grp, size, first (the gang's biggest), cx, cy (middle), x0, y0, x1, y1 } */
function patchesOn(img, g, groups) {
  const found = [];
  for (const grp of groups) {
    patches(grp.keys).forEach((p, n) => {
      let sx = 0; let sy = 0;
      let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
      for (const k of p) {
        const [a, b, c, d] = g.cellBox(k);
        sx += (a + c) / 2; sy += (b + d) / 2;
        x0 = Math.min(x0, a); y0 = Math.min(y0, b); x1 = Math.max(x1, c); y1 = Math.max(y1, d);
      }
      if (inView(img, [x0, y0, x1, y1])) found.push({ grp, size: p.length, first: n === 0, cx: sx / p.length, cy: sy / p.length, x0, y0, x1, y1 });
    });
  }
  return found;
}
const patchBox = (f) => ({ x: f.x0, y: f.y0, w: f.x1 - f.x0, h: f.y1 - f.y0 });

function nameTags(img, found, boxes, { scale = 2, smallScale = 2, maxW = 260, minCells = 3 } = {}) {
  const labelled = found.filter((f) => f.first || f.size >= minCells).sort((a, b) => b.size - a.size);
  for (const f of labelled) {
    const avoid = [...boxes, ...found.filter((o) => o !== f).map(patchBox)];
    const scales = f.first && f.size >= 4 ? [scale, smallScale] : [smallScale];
    for (const [n, s] of scales.entries()) {
      const name = fontText(f.grp.name) || 'GANG';
      if (n < scales.length - 1 && textSize(name, s)[0] > maxW) continue; // too long this big: smaller before cutting it
      const label = fit(name, maxW, s);
      const [w, h] = pillSize(label, s);
      const mx = (f.x0 + f.x1) / 2; const my = (f.y0 + f.y1) / 2;
      const centres = w + 8 <= f.x1 - f.x0 && h + 8 <= f.y1 - f.y0
        ? [[f.cx, f.cy], [mx, my]]
        : [[mx, f.y1 + 5 + h / 2], [mx, f.y0 - 5 - h / 2], [f.x1 + 6 + w / 2, my], [f.x0 - 6 - w / 2, my]];
      let b = null;
      for (const [cx, cy] of centres) if ((b = spot(avoid, w, h, cx, cy, img.width, img.height, [[0, 0]]))) break;
      if (!b) continue;
      boxes.push(b);
      pill(img, label, b.x, b.y, { scale: s, border: f.grp.color });
      break;
    }
  }
}

/** The place names (the big ones only unless `all`), where they don't cover a label or anyone's blocks */
function placeNames(img, view, boxes, found, { all = false, scale = 2 } = {}) {
  const avoid = [...boxes, ...found.map(patchBox)];
  for (const a of AREAS) {
    if (!all && !a.show) continue;
    const [x, y] = view.px(a.x, a.y);
    if (x < 0 || y < 0 || x >= img.width || y >= img.height) continue;
    const label = fontText(a.label ?? a.name);
    const [w, h] = textSize(label, scale);
    const b = spot(avoid, w + 4, h + 4, x, y, img.width, img.height, [[0, 0]]);
    if (!b) continue;
    boxes.push(b);
    avoid.push(b);
    drawText(img, label, b.x + 2, b.y + 2, { scale, color: PLACE, outline: scale, alpha: 0.95 });
  }
}

/** The legend for a picker: your (or the picked) blocks, then the other gangs on the picture */
function pickerLegend(img, g, groups, mine) {
  const out = [];
  const own = groups.find((grp) => grp.mine);
  if (mine) out.push({ color: own.color, text: mine.legend ?? 'Your blocks', count: own.keys.length });
  const others = groups.filter((grp) => !grp.mine && grp.keys.some((k) => inView(img, g.cellBox(k))));
  for (const grp of others.sort((a, b) => a.name.localeCompare(b.name))) out.push({ color: grp.color, text: grp.name, hatched: true });
  return out;
}

const ROW = 26;
/**
 * The finished picture: the map, and under it a strip with a title, the legend (a colour square, a name and a count
 * each, in columns), a line at the bottom and the small island map with a box for where the picture is. A PNG file.
 */
function finish(view, { title = null, entries = [], foot = null, name }) {
  const map = view.img;
  const isl = islandSize();
  const W = map.width;
  const P = 14;
  const legendW = W - isl.width - 3 * P;
  const cols = Math.max(1, Math.min(3, Math.floor(legendW / 260)));
  const colW = Math.floor(legendW / cols);
  const titleH = title ? 21 + 12 : 0;
  const footH = foot ? 14 + 12 : 0;
  const rows = Math.min(8, Math.max(1, Math.ceil(entries.length / cols)));
  const stripH = Math.max(isl.height + 2 * P, P + titleH + rows * ROW + footH + P);
  const H = map.height + stripH;
  const img = { width: W, height: H, rgb: Buffer.alloc(W * H * 3) };
  map.rgb.copy(img.rgb, 0);
  box(img, 0, map.height, W, H, PANEL);
  box(img, 0, map.height, W, map.height + 2, DARK);
  let y = map.height + P;
  if (title) {
    drawText(img, fontText(title), P, y, { scale: 3, outline: 0 });
    y += titleH;
  }
  const room = rows * cols;
  const list = entries.length > room ? [...entries.slice(0, room - 1), { more: entries.length - room + 1 }] : entries;
  list.forEach((e, n) => {
    const x = P + Math.floor(n / rows) * colW;
    const yy = y + (n % rows) * ROW;
    if (e.more) {
      drawText(img, `+${e.more} MORE`, x, yy + 2, { scale: 2, outline: 0, color: MUTED });
      return;
    }
    box(img, x, yy, x + 18, yy + 18, e.color);
    if (e.hatched) hatch(img, x, yy, x + 18, yy + 18, DARK, 0.45, 6);
    frame(img, x, yy, x + 18, yy + 18, 1, WHITE, 0.5);
    const count = e.count != null ? String(e.count) : '';
    const countW = count ? textSize(count, 2)[0] + 10 : 0;
    const label = fit(fontText(e.text) || 'GANG', colW - 28 - countW - 12, 2);
    drawText(img, label, x + 28, yy + 2, { scale: 2, outline: 0 });
    if (count) drawText(img, count, x + 28 + textSize(label, 2)[0] + 10, yy + 2, { scale: 2, outline: 0, color: MUTED });
  });
  if (foot) drawText(img, fontText(foot), P, H - P - 14, { scale: 2, outline: 0, color: MUTED });
  drawIsland(img, W - isl.width - P, map.height + Math.round((stripH - isl.height) / 2), view);
  return { name, data: encodePng(img, { level: 6, filter: 'none' }), width: W, height: H };
}

// ── The pictures ──
/**
 * The overview a leader starts on: 5×5 squares (3.75 km) with the top-left square at sc, sr, numbered 1-25, the
 * blocks every gang holds (others striped) and the place names. taken / mine: see groupsOf. Null without the map.
 */
export function overviewPicture({ sc, sr, taken = new Map(), mine = null, name = 'blocks-map.png' } = {}) {
  if (!hasMap()) return null;
  const view = mapArea(windowRect(sc, sr), { zoom: 5, maxW: 4000, maxH: 4000 });
  const { img } = view;
  const g = gridOf(view);
  const c0 = sc * SQUARE; const r0 = sr * SQUARE; const n = WINDOW * SQUARE;
  for (let c = c0 + 1; c < c0 + n; c++) if ((c - c0) % SQUARE) box(img, g.colX(c), 0, g.colX(c) + 1, img.height, WHITE, 0.16);
  for (let r = r0 + 1; r < r0 + n; r++) if ((r - r0) % SQUARE) box(img, 0, g.rowY(r), img.width, g.rowY(r) + 1, WHITE, 0.16);
  const groups = groupsOf(taken, mine);
  paint(img, g, groups, { hatched: true });
  for (let i = 1; i < WINDOW; i++) {
    const x = g.colX(c0 + i * SQUARE);
    box(img, x - 2, 0, x + 2, img.height, DARK, 0.35);
    box(img, x - 1, 0, x + 1, img.height, WHITE, 0.9);
    const y = g.rowY(r0 + i * SQUARE);
    box(img, 0, y - 2, img.width, y + 2, DARK, 0.35);
    box(img, 0, y - 1, img.width, y + 1, WHITE, 0.9);
  }
  const boxes = [];
  for (let j = 0; j < WINDOW; j++) {
    for (let i = 0; i < WINDOW; i++) {
      boxes.push(pill(img, String(j * WINDOW + i + 1), g.colX(c0 + i * SQUARE) + 6, g.rowY(r0 + j * SQUARE) + 6, { scale: 3 }));
    }
  }
  const found = patchesOn(img, g, groups);
  nameTags(img, found, boxes, { scale: 2 });
  placeNames(img, view, boxes, found);
  return finish(view, { entries: pickerLegend(img, g, groups, mine), foot: 'Squares 750 m - blocks 150 m', name });
}

/**
 * One square (750 m) close up, its 25 blocks labelled A1-E5 (columns A-E west to east, rows 1-5 north to south),
 * whose each held block is, and a little of the squares around it (dimmed). Null without the map.
 */
export function squarePicture({ qc, qr, taken = new Map(), mine = null, name = 'blocks-square.png' } = {}) {
  if (!hasMap()) return null;
  const sq = squareRect(qc, qr);
  const m = CELL / 2;
  const view = mapArea({ west: sq.west - m, east: sq.east + m, north: sq.north + m, south: sq.south - m }, { zoom: 7, maxW: 4000, maxH: 4000 });
  const { img } = view;
  const g = gridOf(view);
  const groups = groupsOf(taken, mine);
  paint(img, g, groups, { hatched: true });
  const X0 = g.colX(qc * SQUARE); const X1 = g.colX((qc + 1) * SQUARE);
  const Y0 = g.rowY(qr * SQUARE); const Y1 = g.rowY((qr + 1) * SQUARE);
  box(img, 0, 0, img.width, Y0, DARK, 0.45);
  box(img, 0, Y1, img.width, img.height, DARK, 0.45);
  box(img, 0, Y0, X0, Y1, DARK, 0.45);
  box(img, X1, Y0, img.width, Y1, DARK, 0.45);
  for (let i = 1; i < SQUARE; i++) {
    const x = g.colX(qc * SQUARE + i);
    box(img, x - 1, Y0, x + 1, Y1, WHITE, 0.6);
    const y = g.rowY(qr * SQUARE + i);
    box(img, X0, y - 1, X1, y + 1, WHITE, 0.6);
  }
  frame(img, X0 - 3, Y0 - 3, X1 + 3, Y1 + 3, 1, DARK, 0.7);
  frame(img, X0 - 2, Y0 - 2, X1 + 2, Y1 + 2, 3, WHITE, 0.95);
  const owner = new Map();
  for (const grp of groups) for (const k of grp.keys) owner.set(k, grp);
  for (const { c, r, i, j } of squareCells(qc, qr)) {
    const k = cellKey(c, r);
    const [x0, y0, x1, y1] = g.cellBox(k);
    pill(img, gridLabel(i, j), x0 + 6, y0 + 6, { scale: 2 });
    const grp = owner.get(k);
    if (!grp) continue;
    const label = fit(fontText(grp.mine ? (mine.label ?? 'Yours') : grp.name) || 'GANG', x1 - x0 - 16 - 2 * PAD(2), 2);
    const [w, h] = pillSize(label, 2);
    pill(img, label, Math.round((x0 + x1 - w) / 2), Math.round((y0 + y1 - h) / 2) + 8, { scale: 2, border: grp.color });
  }
  return finish(view, { entries: pickerLegend(img, g, groups, mine), foot: 'Blocks 150 m across', name });
}

/** "08 DEC 10:35 UTC" */
function stamp(when) {
  const d = new Date(when);
  const p = (v) => String(v).padStart(2, '0');
  const mon = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'][d.getUTCMonth()];
  return `${p(d.getUTCDate())} ${mon} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
}

/**
 * A close-up of some gangs' blocks (the faction logs: a gang's blocks after a change): each gang's blocks in its colour
 * with its name on them, the picture just big enough for all of them (Los Santos when there are none), and the gangs
 * with their block counts underneath.
 */
export function closeUpPicture({ taken = new Map(), when = Date.now(), name = 'gang-blocks.png', title = 'Gang blocks' } = {}) {
  if (!hasMap()) return null;
  const groups = groupsOf(taken, null);
  let area;
  if (groups.some((grp) => grp.keys.length)) {
    let west = Infinity; let east = -Infinity; let north = -Infinity; let south = Infinity;
    for (const grp of groups) {
      for (const k of grp.keys) {
        const { c, r } = parseCell(k);
        const b = cellRect(c, r);
        west = Math.min(west, b.west); east = Math.max(east, b.east); north = Math.max(north, b.north); south = Math.min(south, b.south);
      }
    }
    const M = 300; // room round the outside blocks
    const MIN = 2000; // never closer in than 2 km across
    west -= M; east += M; north += M; south -= M;
    if (east - west < MIN) { const mid = (east + west) / 2; west = mid - MIN / 2; east = mid + MIN / 2; }
    if (north - south < MIN) { const mid = (north + south) / 2; north = mid + MIN / 2; south = mid - MIN / 2; }
    area = { west, east, north, south };
  } else {
    const { sc, sr } = regionWindow('ls');
    area = windowRect(sc, sr);
  }
  const z = [7, 6, 5, 4].find((zz) => {
    const [w, h] = areaSize(area, zz);
    return w <= 1000 && h <= 900;
  });
  const view = z != null ? mapArea(area, { zoom: z, maxW: 1000, maxH: 900, grow: true }) : mapArea(area, { zoom: 4, maxW: 1100, maxH: 1400 });
  const { img } = view;
  const g = gridOf(view);
  paint(img, g, groups, { hatched: false });
  const boxes = [];
  const found = patchesOn(img, g, groups);
  nameTags(img, found, boxes, { scale: 3, smallScale: 2, maxW: 320 });
  placeNames(img, view, boxes, found, { all: view.z >= 6 });
  if (!groups.length) {
    const label = 'NO BLOCKS CLAIMED YET';
    const [w, h] = pillSize(label, 3);
    pill(img, label, Math.round((img.width - w) / 2), Math.round((img.height - h) / 2), { scale: 3 });
  }
  const entries = groups
    .sort((a, b) => b.keys.length - a.keys.length || a.name.localeCompare(b.name))
    .map((grp) => ({ color: grp.color, text: grp.name, count: grp.keys.length }));
  return finish(view, { title, entries, foot: `Updated ${stamp(when)}`, name });
}

// ── The whole island: the live map in #official-blocks ──
const WHOLE = { west: -4100, east: 4600, north: 8100, south: -4000 }; // game metres: the island and a little sea round it
const WHOLE_ZOOM = 5; // about 1940 × 2670 pixels: a block is 33 pixels across
const SIDE = 640; // the panel beside the island
let whole = null; // { version, view }: the island read from the map tiles once (about 15 MB), then copied for each picture

/** The whole island at zoom 5, a fresh copy to draw on (mapArea's view: img, px, …) */
function wholeIsland() {
  if (!whole || whole.version !== mapVersion()) whole = { version: mapVersion(), view: mapArea(WHOLE, { zoom: WHOLE_ZOOM, maxW: 4000, maxH: 4000 }) };
  const { img, ...view } = whole.view;
  return { ...view, img: { width: img.width, height: img.height, rgb: Buffer.from(img.rgb) } };
}

/**
 * The live map for #official-blocks: the whole island with every gang's blocks in its colour and its name on them,
 * and a panel on its right with the title, every gang (its colour and how many blocks it holds, most first) and when
 * the picture was made. Big enough to zoom in on the streets. Null without the map.
 */
export function fullMapPicture({ taken = new Map(), when = Date.now(), name = 'gang-blocks.png', title = 'Official blocks' } = {}) {
  if (!hasMap()) return null;
  const view = wholeIsland();
  const map = view.img;
  const g = gridOf(view);
  const groups = groupsOf(taken, null);
  paint(map, g, groups, { hatched: false });
  const boxes = [];
  const found = patchesOn(map, g, groups);
  nameTags(map, found, boxes, { scale: 4, smallScale: 3, maxW: 520 });
  placeNames(map, view, boxes, found, { scale: 3 });

  // the island on the left, the panel on the right
  const W = map.width + SIDE;
  const H = map.height;
  const img = { width: W, height: H, rgb: Buffer.alloc(W * H * 3) };
  for (let y = 0; y < H; y++) map.rgb.copy(img.rgb, y * W * 3, y * map.width * 3, (y + 1) * map.width * 3);
  const X = map.width;
  box(img, X, 0, W, H, PANEL);
  box(img, X, 0, X + 3, H, DARK);
  const P = 44;
  const inner = SIDE - 2 * P;
  let y = P + 6;
  const heading = fit(fontText(title) || 'GANG BLOCKS', inner, 5);
  drawText(img, heading, X + P, y, { scale: 5, outline: 0 });
  y += textSize(heading, 5)[1] + 18;
  drawText(img, fit(fontText('Every gang\'s turf'), inner, 3), X + P, y, { scale: 3, outline: 0, color: MUTED });
  y += 21 + 26;
  box(img, X + P, y, W - P, y + 2, MUTED, 0.35);
  y += 2 + 30;

  const ROW_H = 46;
  const footH = 2 * 21 + 14 + P;
  const room = Math.max(1, Math.floor((H - footH - 24 - y) / ROW_H));
  const list = groups
    .sort((a, b) => b.keys.length - a.keys.length || a.name.localeCompare(b.name))
    .map((grp) => ({ color: grp.color, text: grp.name, count: grp.keys.length }));
  const shown = list.length > room ? [...list.slice(0, room - 1), { more: list.length - room + 1 }] : list;
  if (!shown.length) drawText(img, fit('NO BLOCKS CLAIMED YET', inner, 3), X + P, y + 4, { scale: 3, outline: 0, color: MUTED });
  for (const entry of shown) {
    if (entry.more) {
      drawText(img, `+${entry.more} MORE`, X + P, y + 6, { scale: 3, outline: 0, color: MUTED });
      break;
    }
    box(img, X + P, y, X + P + 32, y + 32, entry.color);
    frame(img, X + P, y, X + P + 32, y + 32, 2, WHITE, 0.55);
    const count = String(entry.count);
    const countW = textSize(count, 3)[0];
    const label = fit(fontText(entry.text) || 'GANG', inner - 48 - countW - 20, 3);
    drawText(img, label, X + P + 48, y + 6, { scale: 3, outline: 0 });
    drawText(img, count, W - P - countW, y + 6, { scale: 3, outline: 0, color: MUTED });
    y += ROW_H;
  }

  const foot = H - P - 21;
  drawText(img, fit(`Updated ${stamp(when)}`.toUpperCase(), inner, 3), X + P, foot, { scale: 3, outline: 0, color: MUTED });
  drawText(img, fit('EACH BLOCK IS 150 M ACROSS', inner, 3), X + P, foot - 21 - 14, { scale: 3, outline: 0, color: MUTED });
  return { name, data: encodePng(img, { level: 6, filter: 'none' }), width: W, height: H };
}
