// The map grid gang blocks are picked on (faction bot). The island is cut into blocks of 150 m; 5×5 blocks make a
// square (750 m) and 5×5 squares make the overview a leader starts on (3.75 km, about all of Los Santos). A block is
// saved as "column,row" (column 0 is the far west, row 0 the far north), so blocks never move when the picture does.
// Also: the place names (where the map itself has them), to say where a gang's blocks are ("around Grove Street").

export const CELL = 150; // metres per block
export const SQUARE = 5; // blocks per side of a square
export const WINDOW = 5; // squares per side of the overview
export const ORIGIN = { x: -4200, y: 8250 }; // the north-west corner of block 0,0 (game metres)
export const COLS = 60; // x -4200 … 4800
export const ROWS = 85; // y 8250 … -4500
export const SQ_COLS = COLS / SQUARE;
export const SQ_ROWS = ROWS / SQUARE;
const SPAN = SQUARE * CELL; // metres per square

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export const cellKey = (c, r) => `${c},${r}`;
/** "33,72" -> { c: 33, r: 72 } (null when it isn't a block on the map) */
export function parseCell(k) {
  const m = /^(\d{1,3}),(\d{1,3})$/.exec(String(k ?? ''));
  if (!m) return null;
  const c = Number(m[1]);
  const r = Number(m[2]);
  return c < COLS && r < ROWS ? { c, r } : null;
}
/** The blocks that are real, each once */
export const validCells = (list) => [...new Set((list ?? []).filter((k) => parseCell(k)).map(String))];

export const cellRect = (c, r) => ({
  west: ORIGIN.x + c * CELL, east: ORIGIN.x + (c + 1) * CELL, north: ORIGIN.y - r * CELL, south: ORIGIN.y - (r + 1) * CELL,
});
export const cellCentre = (c, r) => ({ x: ORIGIN.x + (c + 0.5) * CELL, y: ORIGIN.y - (r + 0.5) * CELL });
export const squareRect = (qc, qr) => ({
  west: ORIGIN.x + qc * SPAN, east: ORIGIN.x + (qc + 1) * SPAN, north: ORIGIN.y - qr * SPAN, south: ORIGIN.y - (qr + 1) * SPAN,
});
export const windowRect = (sc, sr) => ({
  west: ORIGIN.x + sc * SPAN, east: ORIGIN.x + (sc + WINDOW) * SPAN, north: ORIGIN.y - sr * SPAN, south: ORIGIN.y - (sr + WINDOW) * SPAN,
});
export const clampWindow = (sc, sr) => ({ sc: clamp(Math.round(Number(sc) || 0), 0, SQ_COLS - WINDOW), sr: clamp(Math.round(Number(sr) || 0), 0, SQ_ROWS - WINDOW) });
export const clampSquare = (qc, qr) => ({ qc: clamp(Math.round(Number(qc) || 0), 0, SQ_COLS - 1), qr: clamp(Math.round(Number(qr) || 0), 0, SQ_ROWS - 1) });
/** The blocks of a square, row by row: [{ c, r, i, j }] (i, j: column and row inside the square, 0-4) */
export function squareCells(qc, qr) {
  const out = [];
  for (let j = 0; j < SQUARE; j++) for (let i = 0; i < SQUARE; i++) out.push({ c: qc * SQUARE + i, r: qr * SQUARE + j, i, j });
  return out;
}
export const squareOfCell = (c, r) => ({ qc: Math.floor(c / SQUARE), qr: Math.floor(r / SQUARE) });

// Labels inside a square or the overview: columns A-E from the west, rows 1-5 from the north
export const LETTERS = 'ABCDE';
export const gridLabel = (i, j) => `${LETTERS[i]}${j + 1}`;
export function parseGridLabel(text) {
  const m = /^([A-E])([1-5])$/.exec(String(text ?? '').trim().toUpperCase());
  return m ? { i: LETTERS.indexOf(m[1]), j: Number(m[2]) - 1 } : null;
}

// ── Places ──
// Where the map writes its place names (read off the map tiles), the towns, and two spots everyone knows.
// show: written on the overview pictures too (the map's own small print can't be read that far out).
export const AREAS = [
  { name: 'Grove Street', x: 100, y: -1925, show: true },
  { name: 'South Los Santos', x: 141, y: -1604, show: true },
  { name: 'East Los Santos', x: 1228, y: -1650, show: true },
  { name: 'Mirror Park', x: 1150, y: -580, show: true },
  { name: 'Downtown', x: 90, y: -828, show: true },
  { name: 'Little Seoul', x: -620, y: -913, show: true },
  { name: 'Vespucci', x: -1088, y: -1311, show: true },
  { name: 'La Puerta', x: -527, y: -1905, show: true },
  { name: 'Rockford Hills', x: -760, y: -262, show: true },
  { name: 'Backlot City', x: -1118, y: -492 },
  { name: 'Morningwood', x: -1371, y: -242 },
  { name: 'Richman', x: -1394, y: 115 },
  { name: 'Vinewood', x: 274, y: -71, show: true },
  { name: 'Vinewood Hills', x: -270, y: 939, show: true },
  { name: 'Del Perro', x: -1610, y: -759, show: true },
  { name: 'Pacific Bluffs', x: -2285, y: 58 },
  { name: 'the Port of South Los Santos', x: 82, y: -2523, label: 'Port of LS', show: true },
  { name: 'the Tataviam Mountains', x: 2038, y: 359, label: 'Tataviam Mountains' },
  { name: 'Palomino Highlands', x: 2315, y: -1342 },
  { name: 'Sandy Shores', x: 1800, y: 3750, show: true },
  { name: 'Grapeseed', x: 2150, y: 4850, show: true },
  { name: 'Paleto Bay', x: -200, y: 6350, show: true },
  { name: 'Harmony', x: 400, y: 2750, show: true },
  { name: 'the Alamo Sea', x: 820, y: 3949, label: 'Alamo Sea', show: true },
  { name: 'the Grand Senora Desert', x: 1520, y: 2953, label: 'Grand Senora Desert' },
  { name: 'Great Chaparral', x: 180, y: 1921 },
  { name: 'Mount Chiliad', x: 771, y: 5451, show: true },
  { name: 'Paleto Forest', x: -400, y: 5623 },
  { name: 'Raton Canyon', x: -1002, y: 4271 },
  { name: 'Fort Zancudo', x: -2252, y: 2965, show: true },
  { name: 'Mount Josiah', x: -1085, y: 3557 },
  { name: 'Tongva Hills', x: -2340, y: 2014 },
  { name: 'Tongva Valley', x: -1426, y: 1542 },
  { name: 'Banham Canyon', x: -2376, y: 1152 },
  { name: 'Chumash', x: -3254, y: 968, show: true },
  { name: 'the San Chianski Mountains', x: 3193, y: 3173, label: 'San Chianski Mountains' },
];

/** The closest named place (within maxDist metres), or null */
export function nearestArea(x, y, maxDist = 1600) {
  let best = null;
  let bestD = maxDist;
  for (const a of AREAS) {
    const d = Math.hypot(a.x - x, a.y - y);
    if (d < bestD) { best = a; bestD = d; }
  }
  return best;
}

/** The middle of some blocks (null for none) */
export function centreOf(keys) {
  const cells = validCells(keys).map(parseCell);
  if (!cells.length) return null;
  const cs = cells.map(({ c, r }) => cellCentre(c, r));
  return { x: cs.reduce((s, p) => s + p.x, 0) / cs.length, y: cs.reduce((s, p) => s + p.y, 0) / cs.length };
}

/** "around Grove Street" (or "in the county" far from any named place; "" for no blocks) */
export function aroundText(keys) {
  const mid = centreOf(keys);
  if (!mid) return '';
  const area = nearestArea(mid.x, mid.y);
  return area ? `around ${area.name}` : 'out in the county';
}

/** Blocks that touch (side by side) belong to one patch: the patches, biggest first */
export function patches(keys) {
  const left = new Set(validCells(keys));
  const out = [];
  while (left.size) {
    const [start] = left;
    left.delete(start);
    const patch = [start];
    for (let n = 0; n < patch.length; n++) {
      const { c, r } = parseCell(patch[n]);
      for (const k of [cellKey(c - 1, r), cellKey(c + 1, r), cellKey(c, r - 1), cellKey(c, r + 1)]) {
        if (left.has(k)) { left.delete(k); patch.push(k); }
      }
    }
    out.push(patch);
  }
  return out.sort((a, b) => b.length - a.length);
}

// ── Where the overview starts ──
/** The overview with this point (game metres) in the middle */
export function windowAround(x, y) {
  return clampWindow((x - ORIGIN.x) / SPAN - WINDOW / 2, (ORIGIN.y - y) / SPAN - WINDOW / 2);
}
export const REGIONS = [
  { key: 'ls', name: 'Los Santos', about: 'South LS, Davis, Downtown', x: -75, y: -1125 },
  { key: 'north', name: 'Vinewood and the hills', about: 'Vinewood, Rockford Hills, Richman', x: 0, y: 600 },
  { key: 'west', name: 'Vespucci and Del Perro', about: 'the beach side of the city', x: -1500, y: -900 },
  { key: 'east', name: 'East LS and Mirror Park', about: 'east of the river', x: 1300, y: -900 },
  { key: 'port', name: 'The port', about: 'the docks and Elysian Island', x: 300, y: -2700 },
  { key: 'harmony', name: 'Harmony and Route 68', about: 'the desert road', x: 500, y: 2600 },
  { key: 'sandy', name: 'Sandy Shores', about: 'and the Alamo Sea', x: 1500, y: 3500 },
  { key: 'grapeseed', name: 'Grapeseed', about: 'farms north of the Alamo Sea', x: 2100, y: 4800 },
  { key: 'paleto', name: 'Paleto Bay', about: 'the far north', x: -200, y: 6300 },
  { key: 'zancudo', name: 'Zancudo and Chumash', about: 'the west coast', x: -2500, y: 2000 },
];
export const regionWindow = (key) => {
  const r = REGIONS.find((x) => x.key === key) ?? REGIONS[0];
  return windowAround(r.x, r.y);
};
/** Where the overview starts for these blocks: around them, or Los Santos */
export function startWindow(keys) {
  const mid = centreOf(keys);
  return mid ? windowAround(mid.x, mid.y) : regionWindow('ls');
}
