// Map pictures for the logs: a piece of the GTA V map (the in-game style) with a red dot where it happened, a yellow
// dot for the other player when there is one, and the whole island in a corner with the spot marked.
// The map tiles are github.com/CreepPork/GTAV-Maps (MIT licence), downloaded once with `node scripts/get-map.js`
// into data/map/atlas (zoom 6 and 7, 256 px each). Without them the logs just have no map.
import fs from 'node:fs';
import path from 'node:path';
import { decodePng, encodePng } from './png.js';

const TILE = 256;
const OCEAN = [15, 168, 210]; // the sea around the island, also used where there is no tile
const RED = [239, 68, 68];
const YELLOW = [245, 158, 11];
const WHITE = [255, 255, 255];
const DARK = [17, 17, 17];

// Game x/y → pixel on the zoom 7 map (11008 px square), measured on six landmarks (within about 15 m).
// Every zoom level below is half the size: zoom 6 is 5504 px. Zoom 5 and 4 are drawn from the zoom 6 tiles.
const ZOOMS = [7, 6, 5, 4];
/** zoom 7 pixel = (a·x + b, c − d·y); the map is `size` pixels square (the turf drawing page uses the same numbers) */
export const Z7 = {
  a: 0.89096, b: 5043.9, c: 7430.4, d: 0.8815, size: 11008,
};
const toZ7 = (x, y) => [Z7.a * x + Z7.b, Z7.c - Z7.d * y];
const scaleOf = (z) => 2 ** (7 - z);
const contentOf = (z) => 11008 / scaleOf(z);
const metersPerPixel = (z) => scaleOf(z) / 0.8862;
const pixelOf = (p, z) => toZ7(p.x, p.y).map((v) => v / scaleOf(z));

// The whole island for the small map in the corner: game x -4100…4600, y -4100…8100
const ISLAND = { x0: -4100, x1: 4600, y0: -4100, y1: 8100 };
const INSET_H = 150;

const dir = () => path.resolve('data', 'map', 'atlas');
const tiles = new Map(); // "z-x_y" -> rgb | null, the 128 used last
let island = null; // { width, height, rgb, x0, y0, scale } on zoom 6

function tile(z, x, y) {
  const key = `${z}-${x}_${y}`;
  if (tiles.has(key)) {
    const t = tiles.get(key);
    tiles.delete(key);
    tiles.set(key, t);
    return t;
  }
  let rgb = null;
  try {
    const t = decodePng(fs.readFileSync(path.join(dir(), `${key}.png`)));
    if (t.width === TILE && t.height === TILE) rgb = t.rgb;
  } catch {
    rgb = null;
  }
  tiles.set(key, rgb);
  if (tiles.size > 128) tiles.delete(tiles.keys().next().value);
  return rgb;
}

let version = 0;
/** Goes up each time the map is forgotten, so pictures kept elsewhere (the whole island for the live map) are made again */
export const mapVersion = () => version;

/** Forget the tiles and the island picture read so far (the tests swap the map) */
export function mapReset() {
  tiles.clear();
  pngTiles.clear();
  island = null;
  rendered.length = 0;
  version += 1;
}

function fill(buf, at, n, [r, g, b]) {
  for (let i = 0; i < n; i++) {
    buf[at + i * 3] = r;
    buf[at + i * 3 + 1] = g;
    buf[at + i * 3 + 2] = b;
  }
}

/** A w×h piece of the map at zoom 6 or 7, its top-left corner at pixel x0, y0 (whole numbers) */
function native(z, x0, y0, w, h) {
  const out = Buffer.alloc(w * h * 3);
  const size = contentOf(z);
  for (let oy = 0; oy < h; oy++) {
    const gy = y0 + oy;
    const row = oy * w * 3;
    if (gy < 0 || gy >= size) {
      fill(out, row, w, OCEAN);
      continue;
    }
    for (let ox = 0; ox < w;) {
      const gx = x0 + ox;
      if (gx < 0 || gx >= size) {
        const n = gx < 0 ? Math.min(w - ox, -gx) : w - ox;
        fill(out, row + ox * 3, n, OCEAN);
        ox += n;
        continue;
      }
      const n = Math.min(w - ox, TILE - (gx % TILE), size - gx);
      const t = tile(z, Math.floor(gx / TILE), Math.floor(gy / TILE));
      if (t) {
        const from = ((gy % TILE) * TILE + (gx % TILE)) * 3;
        t.copy(out, row + ox * 3, from, from + n * 3);
      } else {
        fill(out, row + ox * 3, n, OCEAN);
      }
      ox += n;
    }
  }
  return out;
}

/** The same for any zoom: 5 and 4 average 2×2 and 4×4 pixels of zoom 6 */
function piece(z, x0, y0, w, h) {
  if (z >= 6) return native(z, x0, y0, w, h);
  const f = 2 ** (6 - z);
  const out = Buffer.alloc(w * h * 3);
  const bw = w * f;
  const BAND = 16; // rows at a time, so a big picture (the whole island) never needs all of zoom 6 in memory at once
  for (let by = 0; by < h; by += BAND) {
    const bh = Math.min(BAND, h - by);
    const big = native(6, x0 * f, (y0 + by) * f, bw, bh * f);
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < w; x++) {
        let r = 0; let g = 0; let b = 0;
        for (let dy = 0; dy < f; dy++) {
          let s = ((y * f + dy) * bw + x * f) * 3;
          for (let dx = 0; dx < f; dx++, s += 3) {
            r += big[s]; g += big[s + 1]; b += big[s + 2];
          }
        }
        const d = ((by + y) * w + x) * 3;
        const n = f * f;
        out[d] = r / n; out[d + 1] = g / n; out[d + 2] = b / n;
      }
    }
  }
  return out;
}

/** The whole island, small (built from every zoom 6 tile the first time, then kept in data/map/island.png) */
function islandPicture() {
  if (island) return island;
  const [px0, py0] = pixelOf({ x: ISLAND.x0, y: ISLAND.y1 }, 6);
  const [px1, py1] = pixelOf({ x: ISLAND.x1, y: ISLAND.y0 }, 6);
  const scale = (py1 - py0) / INSET_H;
  const width = Math.round((px1 - px0) / scale);
  const height = INSET_H;
  const file = path.resolve('data', 'map', 'island.png');
  try {
    const saved = decodePng(fs.readFileSync(file));
    if (saved.width === width && saved.height === height) return (island = { ...saved, x0: px0, y0: py0, scale });
  } catch { /* not made yet */ }
  const sum = new Float64Array(width * height * 3);
  const count = new Uint32Array(width * height);
  const size = contentOf(6);
  for (let ty = Math.floor(py0 / TILE); ty * TILE < Math.min(py1, size); ty++) {
    for (let tx = Math.floor(px0 / TILE); tx * TILE < Math.min(px1, size); tx++) {
      const t = tile(6, tx, ty);
      if (!t) continue;
      for (let y = 0; y < TILE; y += 2) {
        const oy = Math.floor((ty * TILE + y - py0) / scale);
        if (oy < 0 || oy >= height || ty * TILE + y >= size) continue;
        for (let x = 0; x < TILE; x += 2) {
          const ox = Math.floor((tx * TILE + x - px0) / scale);
          if (ox < 0 || ox >= width || tx * TILE + x >= size) continue;
          const s = (y * TILE + x) * 3;
          const o = oy * width + ox;
          sum[o * 3] += t[s]; sum[o * 3 + 1] += t[s + 1]; sum[o * 3 + 2] += t[s + 2];
          count[o] += 1;
        }
      }
    }
  }
  const rgb = Buffer.alloc(width * height * 3);
  for (let o = 0; o < width * height; o++) {
    if (count[o]) for (let c = 0; c < 3; c++) rgb[o * 3 + c] = sum[o * 3 + c] / count[o];
    else fill(rgb, o * 3, 1, OCEAN);
  }
  island = { width, height, rgb, x0: px0, y0: py0, scale };
  try {
    fs.writeFileSync(file, encodePng({ width, height, rgb }));
  } catch { /* kept in memory only */ }
  return island;
}

// ── Drawing (smooth edges) ──
function blend(img, x, y, [r, g, b], a) {
  if (a <= 0 || x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const i = (y * img.width + x) * 3;
  const k = Math.min(1, a);
  img.rgb[i] += (r - img.rgb[i]) * k;
  img.rgb[i + 1] += (g - img.rgb[i + 1]) * k;
  img.rgb[i + 2] += (b - img.rgb[i + 2]) * k;
}

const clamp01 = (v) => Math.max(0, Math.min(1, v));

function disc(img, cx, cy, radius, color, alpha = 1) {
  for (let y = Math.floor(cy - radius - 1); y <= Math.ceil(cy + radius + 1); y++) {
    for (let x = Math.floor(cx - radius - 1); x <= Math.ceil(cx + radius + 1); x++) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      blend(img, x, y, color, alpha * clamp01(radius - d + 0.5));
    }
  }
}

function glow(img, cx, cy, radius, color, alpha) {
  for (let y = Math.floor(cy - radius); y <= Math.ceil(cy + radius); y++) {
    for (let x = Math.floor(cx - radius); x <= Math.ceil(cx + radius); x++) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (d < radius) blend(img, x, y, color, alpha * (1 - d / radius) ** 2);
    }
  }
}

function line(img, [ax, ay], [bx, by], width, color, alpha = 1) {
  const len2 = (bx - ax) ** 2 + (by - ay) ** 2 || 1;
  for (let y = Math.floor(Math.min(ay, by) - width); y <= Math.ceil(Math.max(ay, by) + width); y++) {
    for (let x = Math.floor(Math.min(ax, bx) - width); x <= Math.ceil(Math.max(ax, bx) + width); x++) {
      const px = x + 0.5; const py = y + 0.5;
      const t = clamp01(((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / len2);
      const d = Math.hypot(px - (ax + t * (bx - ax)), py - (ay + t * (by - ay)));
      blend(img, x, y, color, alpha * clamp01(width / 2 - d + 0.5));
    }
  }
}

function marker(img, [x, y], color) {
  glow(img, x, y, 20, color, 0.45);
  disc(img, x, y, 9, DARK, 0.85);
  disc(img, x, y, 8, WHITE);
  disc(img, x, y, 5.5, color);
}

function rect(img, x0, y0, w, h, color, alpha = 1) {
  for (let x = x0; x < x0 + w; x++) { blend(img, x, y0, color, alpha); blend(img, x, y0 + h - 1, color, alpha); }
  for (let y = y0 + 1; y < y0 + h - 1; y++) { blend(img, x0, y, color, alpha); blend(img, x0 + w - 1, y, color, alpha); }
}

/**
 * The small map of the whole island with its top-left corner at ix, iy, framed, and a box for what a big picture
 * shows (view: { z, x0, y0, w, h }, the big picture's zoom, top-left map pixel and size). Returns the inset pixel of a
 * game spot, to mark things on it.
 */
function pasteIsland(img, ix, iy, view) {
  const isl = islandPicture();
  if (ix < 0 || ix + isl.width > img.width) return () => [-99, -99]; // doesn't fit across: no inset
  for (let y = 0; y < isl.height; y++) {
    if (iy + y < 0 || iy + y >= img.height) continue;
    isl.rgb.copy(img.rgb, ((iy + y) * img.width + ix) * 3, y * isl.width * 3, (y + 1) * isl.width * 3);
  }
  rect(img, ix - 2, iy - 2, isl.width + 4, isl.height + 4, DARK, 0.85);
  rect(img, ix - 1, iy - 1, isl.width + 2, isl.height + 2, WHITE, 0.95);
  // zoom 6 pixel → inset pixel
  const at = (x6, y6) => [ix + (x6 - isl.x0) / isl.scale, iy + (y6 - isl.y0) / isl.scale];
  const [vx0, vy0] = at(view.x0 * 2 ** (6 - view.z), view.y0 * 2 ** (6 - view.z));
  const [vx1, vy1] = at((view.x0 + view.w) * 2 ** (6 - view.z), (view.y0 + view.h) * 2 ** (6 - view.z));
  if (vx1 - vx0 >= 6) {
    const x0 = Math.max(ix, Math.round(vx0)); const y0 = Math.max(iy, Math.round(vy0));
    const x1 = Math.min(ix + isl.width, Math.round(vx1)); const y1 = Math.min(iy + isl.height, Math.round(vy1));
    if (x1 - x0 >= 3 && y1 - y0 >= 3) {
      rect(img, x0 - 1, y0 - 1, x1 - x0 + 2, y1 - y0 + 2, WHITE, 0.7);
      rect(img, x0, y0, x1 - x0, y1 - y0, DARK, 0.9);
    }
  }
  return (spot) => at(...pixelOf(spot, 6));
}

/** The small map of the whole island in a corner no dot is in: the spot, and a box for what the big picture shows */
function inset(img, view, spot, avoid) {
  const isl = islandPicture();
  const m = 10;
  const corners = [[img.width - isl.width - m, m], [m, m], [img.width - isl.width - m, img.height - isl.height - m], [m, img.height - isl.height - m]];
  const free = corners.find(([cx, cy]) => avoid.every(([x, y]) => x < cx - 24 || x > cx + isl.width + 24 || y < cy - 24 || y > cy + isl.height + 24));
  if (!free || isl.width + 2 * m > img.width || isl.height + 2 * m > img.height) return;
  const [ix, iy] = free;
  const on = pasteIsland(img, ix, iy, { ...view, w: img.width, h: img.height });
  const [sx, sy] = on(spot);
  disc(img, sx, sy, 4.5, DARK, 0.85);
  disc(img, sx, sy, 3.5, WHITE);
  disc(img, sx, sy, 2.2, RED);
}

// ── For other pictures on the map (the gang blocks) ──
export { DARK, WHITE, OCEAN };

// ── Map tiles for the turf drawing page (faction/turf.js) ──
const pngTiles = new Map(); // "z-x_y" -> PNG | null: zoom 4 and 5 tiles made from zoom 6 (157 at most)
/** How many 256-px tiles across the map is at zoom z */
export const tilesAcross = (z) => Math.ceil(contentOf(z) / TILE);
/**
 * One 256-px tile of the map as a PNG: zoom 6 and 7 straight from data/map/atlas, zoom 5 and 4 made from zoom 6 (and
 * kept). Null: off the map, or no tile there (the sea, or the tiles aren't downloaded).
 */
export function mapTilePng(z, x, y) {
  if (![4, 5, 6, 7].includes(z) || !Number.isInteger(x) || !Number.isInteger(y)) return null;
  if (x < 0 || y < 0 || x >= tilesAcross(z) || y >= tilesAcross(z)) return null;
  const key = `${z}-${x}_${y}`;
  if (z >= 6) {
    try {
      return fs.readFileSync(path.join(dir(), `${key}.png`));
    } catch {
      return null;
    }
  }
  if (pngTiles.has(key)) return pngTiles.get(key);
  const f = 2 ** (6 - z);
  let any = false;
  for (let dy = 0; dy < f && !any; dy++) for (let dx = 0; dx < f && !any; dx++) any = !!tile(6, x * f + dx, y * f + dy);
  const png = any ? encodePng({ width: TILE, height: TILE, rgb: piece(z, x * TILE, y * TILE, TILE, TILE) }, { level: 6 }) : null;
  pngTiles.set(key, png);
  return png;
}

/** Whether the map tiles are there (downloaded) at this spot (game metres) */
export function mapTilesAt(x, y) {
  const [px, py] = pixelOf({ x, y }, 6);
  const size = contentOf(6);
  return px >= 0 && py >= 0 && px < size && py < size && Boolean(tile(6, Math.floor(px / TILE), Math.floor(py / TILE)));
}

/** How big the small island map is: { width, height } */
export function islandSize() {
  const isl = islandPicture();
  return { width: isl.width, height: isl.height };
}

/** How many pixels a rectangle of the world ({ west, east, north, south } in game metres) is at zoom z: [w, h] */
export function areaSize(area, z) {
  const [ax, ay] = pixelOf({ x: area.west, y: area.north }, z);
  const [bx, by] = pixelOf({ x: area.east, y: area.south }, z);
  return [Math.round(bx - ax), Math.round(by - ay)];
}

/** The small island map pasted at ix, iy with a box for `view` (what mapArea returned); returns spot -> [x, y] on it */
export const drawIsland = (img, ix, iy, view) => pasteIsland(img, ix, iy, view);

/**
 * A piece of the map covering a rectangle of the world (game metres: { west, east, north, south }), at `zoom` or else
 * the most detailed zoom where it fits in maxW × maxH pixels (zoom 4 at the least, cut to fit then). grow: make the
 * picture maxW × maxH at that zoom with the rectangle in the middle (more of the map around it), kept on the map.
 * Returns { img, z, x0, y0, w, h, px(x, y) -> [x, y] picture pixel (not rounded) }.
 */
export function mapArea(area, { maxW = 1000, maxH = 1000, zoom = null, grow = false } = {}) {
  const corners = (z) => [pixelOf({ x: area.west, y: area.north }, z), pixelOf({ x: area.east, y: area.south }, z)];
  const z = zoom ?? ZOOMS.find((zz) => {
    const [w, h] = areaSize(area, zz);
    return w <= maxW && h <= maxH;
  }) ?? 4;
  const [[ax, ay], [bx, by]] = corners(z);
  const size = contentOf(z);
  const w = Math.max(1, grow ? maxW : Math.min(maxW, Math.round(bx - ax)));
  const h = Math.max(1, grow ? maxH : Math.min(maxH, Math.round(by - ay)));
  let x0 = Math.round((ax + bx) / 2 - w / 2);
  let y0 = Math.round((ay + by) / 2 - h / 2);
  if (grow) {
    if (w <= size) x0 = Math.max(0, Math.min(size - w, x0));
    if (h <= size) y0 = Math.max(0, Math.min(size - h, y0));
  }
  const img = { width: w, height: h, rgb: piece(z, x0, y0, w, h) };
  const px = (x, y) => {
    const [gx, gy] = pixelOf({ x, y }, z);
    return [gx - x0, gy - y0];
  };
  return { img, z, x0, y0, w, h, px };
}

// At most 30 pictures a minute: a burst (someone exploding everything with a mod menu) posts its logs without maps
const rendered = [];
function underBudget() {
  const now = Date.now();
  while (rendered.length && rendered[0] < now - 60_000) rendered.shift();
  if (rendered.length >= 30) return false;
  rendered.push(now);
  return true;
}

const valid = (p) => p && p.x != null && p.y != null && p.x !== '' && p.y !== '' && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y));

/** "700m" / "1.4 km": how wide the picture is */
const across = (m) => (m < 1000 ? `${Math.round(m / 50) * 50}m` : `${(m / 1000).toFixed(1)} km`);

/**
 * A map picture: a red dot on the first point, a yellow dot on the second with a line between them, and the whole
 * island in a corner with the spot marked. points: [{ x, y }, { x, y }?] in game coordinates.
 * Returns { name, data, shown: [true, true|false], across: "700m" } (shown[1] false: the second point is too far away
 * to fit), or null: no map tiles, no coordinates, off the map, or 30 pictures in the last minute already.
 */
export function mapPicture(points, { width = 640, height = 400, name = 'map.png' } = {}) {
  const pts = (points ?? []).slice(0, 2).map((p) => (valid(p) ? { x: Number(p.x), y: Number(p.y) } : null));
  const [main] = pts;
  if (!main) return null;
  const [mx7, my7] = toZ7(main.x, main.y);
  if (mx7 < 0 || my7 < 0 || mx7 >= 11008 || my7 >= 11008) return null;
  const [mx6, my6] = pixelOf(main, 6);
  if (!tile(6, Math.floor(mx6 / TILE), Math.floor(my6 / TILE))) return null; // no map tiles here (not downloaded)
  if (!underBudget()) return null;
  const margin = 36;
  const both = pts[1] ? pts : [main];
  // the closest zoom that fits both dots; when they don't fit even at zoom 4, the first dot alone
  let z = ZOOMS.find((zz) => {
    const px = both.map((p) => pixelOf(p, zz));
    const xs = px.map((p) => p[0]); const ys = px.map((p) => p[1]);
    return Math.max(...xs) - Math.min(...xs) <= width - 2 * margin && Math.max(...ys) - Math.min(...ys) <= height - 2 * margin;
  });
  const show = z != null ? both : [main];
  z ??= 7;
  const px = show.map((p) => pixelOf(p, z));
  const cx = (Math.min(...px.map((p) => p[0])) + Math.max(...px.map((p) => p[0]))) / 2;
  const cy = (Math.min(...px.map((p) => p[1])) + Math.max(...px.map((p) => p[1]))) / 2;
  const size = contentOf(z);
  const x0 = Math.round(Math.max(0, Math.min(size - width, cx - width / 2)));
  const y0 = Math.round(Math.max(0, Math.min(size - height, cy - height / 2)));
  const img = { width, height, rgb: piece(z, x0, y0, width, height) };
  const local = px.map(([x, y]) => [x - x0, y - y0]);
  if (local[1]) {
    line(img, local[1], local[0], 5, DARK, 0.55);
    line(img, local[1], local[0], 2.5, WHITE, 0.95);
    marker(img, local[1], YELLOW);
  }
  marker(img, local[0], RED);
  inset(img, { z, x0, y0 }, main, local);
  return {
    name,
    data: encodePng(img, { level: 6, filter: 'none' }),
    shown: [true, Boolean(local[1])],
    across: across(width * metersPerPixel(z)),
  };
}
