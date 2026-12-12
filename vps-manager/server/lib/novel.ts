// What the panel still reads from Novel's own .env: Novel's owner and staff lists and its season setting, which the
// /api/me answer carries. Novel's login is no longer shared with the panel: the panel has its own site
// (winksleftnut.men) and its own Discord login through the 048 bot's app, so it doesn't look up Novel's sessions in
// Novel's database any more.
import fs from "node:fs";
import path from "node:path";

let owners = new Set<string>();
let staff = new Set<string>();
let season = "auto";

function readEnv(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = raw.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    out[m[1]] = v;
  }
  return out;
}

const ids = (s: string | undefined) => (s || "").split(",").map((x) => x.trim()).filter((x) => /^\d+$/.test(x));

/** Reads Novel's .env from its folder, if it's there. */
export function initNovel(dir: string) {
  const file = path.join(dir, ".env");
  if (!fs.existsSync(file)) return;
  const e = readEnv(file);
  owners = new Set(ids(e.OWNER_IDS));
  staff = new Set([...owners, ...ids(e.BOT_STAFF_IDS)]);
  season = (e.SEASON || "auto").trim().toLowerCase();
}

/** Whether Novel's login also lets you into the panel. It used to; now the only way in is the panel's own Discord login. */
export const novelLogin = () => false;

/** Whether this person is an owner or staff of Novel, and whether Novel is dressed for Christmas. */
export function novelNav(userId: string) {
  const d = new Date();
  const xmas = season === "christmas" || (season !== "off" && (d.getMonth() === 11 || (d.getMonth() === 0 && d.getDate() <= 6)));
  return { owner: owners.has(userId), staff: staff.has(userId), season: xmas ? "christmas" : "" };
}
