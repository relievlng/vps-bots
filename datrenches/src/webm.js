// Screen clips from datrenches_bridge (its clip.html records with MediaRecorder) are "live" WebM files: their length
// isn't written in them, so Discord's player can't show how long they are or let you skip around. fixWebmDuration
// writes the length into the file's Info section, the way MediaRecorder files are usually fixed. A file that isn't
// laid out like MediaRecorder's is returned as it is.
const ID = {
  EBML: 0x1a45dfa3, SEGMENT: 0x18538067, SEEK_HEAD: 0x114d9b74, INFO: 0x1549a966, CLUSTER: 0x1f43b675,
  TIMECODE_SCALE: 0x2ad7b1, DURATION: 0x4489,
};

/** True for a WebM / Matroska file (it starts with the EBML magic number) */
export const isWebm = (buf) => Buffer.isBuffer(buf) && buf.length > 4 && buf.readUInt32BE(0) === ID.EBML;

// An element ID (1-4 bytes, marker bits kept)
function readId(buf, pos) {
  const first = buf[pos];
  if (!first) return null;
  let len = 1;
  while (len <= 4 && !(first & (0x80 >> (len - 1)))) len += 1;
  if (len > 4 || pos + len > buf.length) return null;
  let id = 0;
  for (let i = 0; i < len; i += 1) id = id * 256 + buf[pos + i];
  return { id, len };
}

// An element size (1-8 bytes; all ones = unknown size, which live files use for the Segment)
function readSize(buf, pos) {
  const first = buf[pos];
  if (!first) return null;
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len += 1;
  if (len > 8 || pos + len > buf.length) return null;
  let value = first & (0xff >> len);
  let unknown = value === 0xff >> len;
  for (let i = 1; i < len; i += 1) {
    value = value * 256 + buf[pos + i];
    if (buf[pos + i] !== 0xff) unknown = false;
  }
  return { value: unknown ? null : value, len };
}

// `value` as an EBML size in exactly `len` bytes (null if it doesn't fit)
function sizeBytes(value, len) {
  if (value >= 2 ** (7 * len) - 1) return null;
  const out = Buffer.alloc(len);
  let v = value;
  for (let i = len - 1; i >= 0; i -= 1) {
    out[i] = v % 256;
    v = Math.floor(v / 256);
  }
  out[0] |= 0x80 >> (len - 1);
  return out;
}

function element(buf, pos) {
  const id = readId(buf, pos);
  if (!id) return null;
  const size = readSize(buf, pos + id.len);
  if (!size) return null;
  const start = pos + id.len + size.len;
  const end = size.value == null ? null : start + size.value;
  if (end != null && end > buf.length) return null;
  return { id: id.id, sizePos: pos + id.len, sizeLen: size.len, start, size: size.value, end };
}

const uint = (buf, start, size) => {
  let n = 0;
  for (let i = 0; i < size; i += 1) n = n * 256 + buf[start + i];
  return n;
};

function withDuration(buf, info, ms) {
  let scale = 1_000_000; // nanoseconds per timecode unit (the default: 1 ms)
  for (let pos = info.start; pos < info.end;) {
    const el = element(buf, pos);
    if (!el || el.end == null || el.end > info.end) return buf;
    if (el.id === ID.TIMECODE_SCALE && el.size >= 1 && el.size <= 8) scale = uint(buf, el.start, el.size) || scale;
    if (el.id === ID.DURATION) { // there already: fill it in
      const copy = Buffer.from(buf);
      if (el.size === 8) copy.writeDoubleBE((ms * 1e6) / scale, el.start);
      else if (el.size === 4) copy.writeFloatBE((ms * 1e6) / scale, el.start);
      else return buf;
      return copy;
    }
    pos = el.end;
  }
  const duration = Buffer.alloc(11);
  duration.writeUInt16BE(ID.DURATION, 0);
  duration[2] = 0x88; // 8 bytes follow
  duration.writeDoubleBE((ms * 1e6) / scale, 3);
  const size = sizeBytes(info.size + duration.length, info.sizeLen) ?? sizeBytes(info.size + duration.length, 8);
  if (!size) return buf;
  return Buffer.concat([buf.subarray(0, info.sizePos), size, buf.subarray(info.start, info.end), duration, buf.subarray(info.end)]);
}

/** The clip with its length (ms) written in, or unchanged if it can't be done safely */
export function fixWebmDuration(buf, ms) {
  try {
    if (!isWebm(buf) || !(ms > 0)) return buf;
    const head = element(buf, 0);
    if (!head || head.end == null) return buf;
    const segment = element(buf, head.end);
    if (!segment || segment.id !== ID.SEGMENT) return buf;
    const segmentEnd = segment.end ?? buf.length;
    for (let pos = segment.start; pos < segmentEnd;) {
      const el = element(buf, pos);
      if (!el || el.end == null) return buf;
      if (el.id === ID.INFO) return withDuration(buf, el, ms);
      // a seek index points at byte positions, which adding the length would move: leave such a file alone
      if (el.id === ID.SEEK_HEAD || el.id === ID.CLUSTER) return buf;
      pos = el.end;
    }
  } catch {
    /* not what MediaRecorder writes */
  }
  return buf;
}

/** The length written in a WebM file, in ms (null if there's none): for the tests */
export function webmDuration(buf) {
  try {
    const head = element(buf, 0);
    const segment = element(buf, head.end);
    for (let pos = segment.start; pos < buf.length;) {
      const el = element(buf, pos);
      if (!el || el.end == null) return null;
      if (el.id === ID.INFO) {
        let scale = 1_000_000;
        let value = null;
        for (let p = el.start; p < el.end;) {
          const x = element(buf, p);
          if (!x) return null;
          if (x.id === ID.TIMECODE_SCALE) scale = uint(buf, x.start, x.size);
          if (x.id === ID.DURATION) value = x.size === 8 ? buf.readDoubleBE(x.start) : buf.readFloatBE(x.start);
          p = x.end;
        }
        return value == null ? null : (value * scale) / 1e6;
      }
      pos = el.end;
    }
  } catch {
    /* none */
  }
  return null;
}
