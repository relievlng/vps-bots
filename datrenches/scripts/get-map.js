// Downloads the GTA V map tiles the logs draw "where it happened" on: the in-game ("atlas") style at zoom 6 and 7,
// from github.com/CreepPork/GTAV-Maps (MIT licence, its LICENSE is saved next to them), into data/map/atlas.
// Files already there with the right size are skipped, so it can be run again to fill in what's missing.
//   node scripts/get-map.js
import fs from 'node:fs';
import path from 'node:path';

const REPO = 'CreepPork/GTAV-Maps';
const STYLE = 'atlas';
const ZOOMS = [6, 7];
const dir = path.resolve('data', 'map', STYLE);
const raw = (file) => `https://raw.githubusercontent.com/${REPO}/master/${file}`;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function get(url, tries = 4) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'datrenches-bot map download' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (i >= tries) throw err;
      await new Promise((r) => setTimeout(r, 1000 * i));
    }
  }
}

const tree = await (await fetch(`https://api.github.com/repos/${REPO}/git/trees/master?recursive=1`, {
  headers: { 'User-Agent': 'datrenches-bot map download', Accept: 'application/vnd.github+json' },
})).json();
if (!Array.isArray(tree.tree)) throw new Error(`GitHub didn't list the files: ${tree.message ?? 'unknown answer'}`);
const want = tree.tree.filter((f) => f.type === 'blob' && new RegExp(`^${STYLE}/(${ZOOMS.join('|')})-\\d+_\\d+\\.png$`).test(f.path));
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(path.dirname(dir), 'LICENSE-GTAV-Maps.txt'), await get(raw('LICENSE')));

let got = 0; let had = 0; let bytes = 0;
const failed = [];
const queue = [...want];
await Promise.all(Array.from({ length: 8 }, async () => {
  for (let f = queue.shift(); f; f = queue.shift()) {
    const out = path.join(dir, path.basename(f.path));
    if (fs.existsSync(out) && fs.statSync(out).size === f.size) { had += 1; continue; }
    try {
      const data = await get(raw(f.path));
      if (!data.subarray(0, 8).equals(PNG) || data.length !== f.size) throw new Error('not the PNG GitHub listed');
      fs.writeFileSync(out, data);
      got += 1; bytes += data.length;
    } catch (err) {
      failed.push(`${f.path}: ${err.message}`);
    }
  }
}));
console.log(`Map tiles (${STYLE}, zoom ${ZOOMS.join(' + ')}): ${got} downloaded (${(bytes / 1048576).toFixed(1)} MB), ${had} already there, ${failed.length} failed, ${want.length} listed`);
if (failed.length) console.log(failed.slice(0, 10).join('\n'));
