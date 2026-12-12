// A small PNG reader and writer, for the map pictures in the logs, so no image library has to be installed.
// Reads 8-bit PNGs without interlacing (palette, RGB, RGBA, grey); writes 8-bit RGB.
import zlib from 'node:zlib';

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

let table = null;
function crc32(buf) {
  if (zlib.crc32) return zlib.crc32(buf);
  table ??= Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  let c = 0xffffffff;
  for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const paeth = (a, b, c) => {
  const p = a + b - c;
  const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/** PNG file → { width, height, rgb } (rgb: 3 bytes a pixel, rows top to bottom) */
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || !buf.subarray(0, 8).equals(SIG)) throw new Error('not a PNG');
  let width = 0; let height = 0; let depth = 0; let type = -1; let interlace = 0;
  let palette = null;
  const idat = [];
  for (let o = 8; o + 8 <= buf.length;) {
    const len = buf.readUInt32BE(o);
    const kind = buf.toString('latin1', o + 4, o + 8);
    const data = buf.subarray(o + 8, o + 8 + len);
    if (kind === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      depth = data[8]; type = data[9]; interlace = data[12];
    } else if (kind === 'PLTE') palette = data;
    else if (kind === 'IDAT') idat.push(data);
    else if (kind === 'IEND') break;
    o += 12 + len;
  }
  const ch = CHANNELS[type];
  if (depth !== 8 || !ch || interlace) throw new Error(`unsupported PNG (colour type ${type}, depth ${depth}, interlace ${interlace})`);
  if (type === 3 && !palette) throw new Error('PNG without its palette');
  if (!width || !height || width * height > 64_000_000) throw new Error('PNG size out of range');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * ch;
  if (raw.length < (stride + 1) * height) throw new Error('PNG data cut short');
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const row = y * stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? px[row + i - ch] : 0;
      const b = y ? px[row - stride + i] : 0;
      const c = y && i >= ch ? px[row - stride + i - ch] : 0;
      const v = raw[src + i];
      px[row + i] = (f === 0 ? v : f === 1 ? v + a : f === 2 ? v + b : f === 3 ? v + ((a + b) >> 1) : v + paeth(a, b, c)) & 0xff;
      if (f > 4) throw new Error(`bad PNG row filter ${f}`);
    }
  }
  const rgb = Buffer.alloc(width * height * 3);
  for (let i = 0, n = width * height; i < n; i++) {
    const d = i * 3;
    if (type === 3) {
      const p = px[i] * 3;
      rgb[d] = palette[p] ?? 0; rgb[d + 1] = palette[p + 1] ?? 0; rgb[d + 2] = palette[p + 2] ?? 0;
    } else if (ch >= 3) {
      const s = i * ch;
      rgb[d] = px[s]; rgb[d + 1] = px[s + 1]; rgb[d + 2] = px[s + 2];
    } else {
      rgb[d] = rgb[d + 1] = rgb[d + 2] = px[i * ch];
    }
  }
  return { width, height, rgb };
}

function chunk(kind, data) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(kind, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([head, body, crc]);
}

/**
 * { width, height, rgb } → PNG file (8-bit RGB). Each row gets the filter that packs it best, or none at all with
 * filter: 'none' (smaller and much faster for flat-coloured pictures like the map). level: how hard zlib packs (1-9).
 */
export function encodePng({ width, height, rgb }, { level = 9, filter = 'auto' } = {}) {
  const stride = width * 3;
  const out = Buffer.alloc((stride + 1) * height);
  const tries = Array.from({ length: 5 }, () => Buffer.alloc(stride));
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    if (filter === 'none') {
      rgb.copy(out, y * (stride + 1) + 1, row, row + stride); // filter byte 0 = none
      continue;
    }
    let best = 0; let bestSum = Infinity;
    for (let f = 0; f < 5; f++) {
      const t = tries[f];
      let sum = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= 3 ? rgb[row + i - 3] : 0;
        const b = y ? rgb[row - stride + i] : 0;
        const c = y && i >= 3 ? rgb[row - stride + i - 3] : 0;
        const v = rgb[row + i];
        const r = (f === 0 ? v : f === 1 ? v - a : f === 2 ? v - b : f === 3 ? v - ((a + b) >> 1) : v - paeth(a, b, c)) & 0xff;
        t[i] = r;
        sum += r < 128 ? r : 256 - r;
      }
      if (sum < bestSum) { bestSum = sum; best = f; }
    }
    out[y * (stride + 1)] = best;
    tries[best].copy(out, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(out, { level })), chunk('IEND', Buffer.alloc(0))]);
}
