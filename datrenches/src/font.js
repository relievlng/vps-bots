// A small pixel font for writing on the map pictures (gang names, square labels), so no font file or image library is
// needed. Capital letters, digits and a little punctuation, 5×7 pixels each, drawn bigger with `scale`, with a dark
// outline so it reads on any part of the map. Anything it can't draw is left out (accents are dropped first).

const GLYPHS = {
  A: '01110 10001 10001 11111 10001 10001 10001',
  B: '11110 10001 10001 11110 10001 10001 11110',
  C: '01110 10001 10000 10000 10000 10001 01110',
  D: '11110 10001 10001 10001 10001 10001 11110',
  E: '11111 10000 10000 11110 10000 10000 11111',
  F: '11111 10000 10000 11110 10000 10000 10000',
  G: '01110 10001 10000 10111 10001 10001 01111',
  H: '10001 10001 10001 11111 10001 10001 10001',
  I: '01110 00100 00100 00100 00100 00100 01110',
  J: '00111 00010 00010 00010 00010 10010 01100',
  K: '10001 10010 10100 11000 10100 10010 10001',
  L: '10000 10000 10000 10000 10000 10000 11111',
  M: '10001 11011 10101 10101 10001 10001 10001',
  N: '10001 10001 11001 10101 10011 10001 10001',
  O: '01110 10001 10001 10001 10001 10001 01110',
  P: '11110 10001 10001 11110 10000 10000 10000',
  Q: '01110 10001 10001 10001 10101 10010 01101',
  R: '11110 10001 10001 11110 10100 10010 10001',
  S: '01111 10000 10000 01110 00001 00001 11110',
  T: '11111 00100 00100 00100 00100 00100 00100',
  U: '10001 10001 10001 10001 10001 10001 01110',
  V: '10001 10001 10001 10001 10001 01010 00100',
  W: '10001 10001 10001 10101 10101 10101 01010',
  X: '10001 10001 01010 00100 01010 10001 10001',
  Y: '10001 10001 10001 01010 00100 00100 00100',
  Z: '11111 00001 00010 00100 01000 10000 11111',
  0: '01110 10001 10011 10101 11001 10001 01110',
  1: '00100 01100 00100 00100 00100 00100 01110',
  2: '01110 10001 00001 00010 00100 01000 11111',
  3: '11111 00010 00100 00010 00001 10001 01110',
  4: '00010 00110 01010 10010 11111 00010 00010',
  5: '11111 10000 11110 00001 00001 10001 01110',
  6: '00110 01000 10000 11110 10001 10001 01110',
  7: '11111 00001 00010 00100 01000 01000 01000',
  8: '01110 10001 10001 01110 10001 10001 01110',
  9: '01110 10001 10001 01111 00001 00010 01100',
  ' ': '00000 00000 00000 00000 00000 00000 00000',
  '-': '00000 00000 00000 11111 00000 00000 00000',
  '.': '00000 00000 00000 00000 00000 01100 01100',
  ',': '00000 00000 00000 00000 01100 00100 01000',
  "'": '00100 00100 01000 00000 00000 00000 00000',
  '&': '01100 10010 10100 01000 10101 10010 01101',
  '!': '00100 00100 00100 00100 00100 00000 00100',
  '?': '01110 10001 00001 00010 00100 00000 00100',
  '#': '01010 01010 11111 01010 11111 01010 01010',
  '/': '00000 00001 00010 00100 01000 10000 00000',
  '(': '00010 00100 01000 01000 01000 00100 00010',
  ')': '01000 00100 00010 00010 00010 00100 01000',
  ':': '00000 01100 01100 00000 01100 01100 00000',
  '+': '00000 00100 00100 11111 00100 00100 00000',
};
const ROWS = Object.fromEntries(Object.entries(GLYPHS).map(([ch, rows]) => [ch, rows.split(' ').map((r) => [...r].map((b) => b === '1'))]));
const W = 5;
const H = 7;

/** "𝐋𝐨𝐬 Vágos 💀" -> "LOS VAGOS": what the font can draw (capitals, digits, simple punctuation) */
export function fontText(raw) {
  return String(raw ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toUpperCase()
    .split('').filter((ch) => ROWS[ch]).join('').replace(/\s+/g, ' ').trim();
}

/** Width and height in pixels of a line of text at this scale (the text as given: run it through fontText first) */
export const textSize = (text, scale = 2) => [Math.max(0, String(text).length * (W + 1) * scale - scale), H * scale];

function blend(img, x, y, [r, g, b], a) {
  if (a <= 0 || x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const i = (y * img.width + x) * 3;
  img.rgb[i] += (r - img.rgb[i]) * a;
  img.rgb[i + 1] += (g - img.rgb[i + 1]) * a;
  img.rgb[i + 2] += (b - img.rgb[i + 2]) * a;
}

/**
 * Writes one line of text with its top-left corner at x, y. outline: how many pixels of dark edge go around the
 * letters (0 = none). Returns the box it covers (outline included): { x, y, w, h }.
 */
export function drawText(img, text, x, y, {
  scale = 2, color = [255, 255, 255], outline = 2, outlineColor = [17, 17, 17], alpha = 1,
} = {}) {
  const t = String(text);
  const [tw, th] = textSize(t, scale);
  const pad = outline;
  const mw = tw + 2 * pad;
  const mh = th + 2 * pad;
  if (mw <= 0 || mh <= 0) return { x, y, w: 0, h: 0 };
  const mask = new Uint8Array(mw * mh);
  [...t].forEach((ch, n) => {
    const rows = ROWS[ch];
    if (!rows) return;
    for (let gy = 0; gy < H; gy++) {
      for (let gx = 0; gx < W; gx++) {
        if (!rows[gy][gx]) continue;
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) mask[(pad + gy * scale + dy) * mw + pad + n * (W + 1) * scale + gx * scale + dx] = 1;
        }
      }
    }
  });
  if (pad > 0) { // the dark edge: every pixel within `pad` of a letter
    for (let my = 0; my < mh; my++) {
      for (let mx = 0; mx < mw; mx++) {
        if (mask[my * mw + mx] === 1) continue;
        let near = false;
        for (let dy = -pad; dy <= pad && !near; dy++) {
          for (let dx = -pad; dx <= pad && !near; dx++) {
            const ny = my + dy; const nx = mx + dx;
            if (ny >= 0 && nx >= 0 && ny < mh && nx < mw && mask[ny * mw + nx] === 1 && dx * dx + dy * dy <= pad * pad + 1) near = true;
          }
        }
        if (near) blend(img, x - pad + mx, y - pad + my, outlineColor, 0.85 * alpha);
      }
    }
  }
  for (let my = 0; my < mh; my++) {
    for (let mx = 0; mx < mw; mx++) if (mask[my * mw + mx] === 1) blend(img, x - pad + mx, y - pad + my, color, alpha);
  }
  return { x: x - pad, y: y - pad, w: mw, h: mh };
}
