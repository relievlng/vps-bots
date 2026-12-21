// Who's logged in to the VPS (Windows sessions, from quser) and a picture of each session's screen, for the Screens page.
// The pictures come from server/scripts/ScreenAgent.cs, which runs in each session as its user and saves them to
// C:\ProgramData\vps-manager\screens while the page is open. Only Administrators can read that folder. The panel makes
// each session's picture file and lets only that session's user write it.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import { execFile } from "node:child_process";

const HOME = path.join(process.env.ProgramData || "C:\\ProgramData", "vps-manager");
const BIN = path.join(HOME, "bin");
const SHOTS = path.join(HOME, "screens");
const FLAG = path.join(SHOTS, "viewing");
const TASK_PATH = "\\VPS Manager\\";
const SYS32 = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
const POWERSHELL = process.env.POWERSHELL || "powershell.exe";

export interface ScreenSession {
  id: number;
  user: string;
  sessionName: string | null;
  state: "active" | "disconnected" | string;
  idleMinutes: number | null;
  logonAt: number | null;
  shotAt: number | null;
  agent: "running" | "starting" | "failed";
  agentError: string | null;
}

const q = (s: string) => `'${s.replace(/'/g, "''")}'`;

function run(file: string, args: string[], timeout = 30_000): Promise<string> {
  return new Promise((resolve, reject) => execFile(file, args, { windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 }, (err, out, errOut) => {
    // quser exits with 1 when nobody's logged in, with the reason on stderr
    if (err && !out) reject(new Error(String(errOut || err.message).trim()));
    else resolve(String(out));
  }));
}

const ps = (script: string, timeout?: number) =>
  run(POWERSHELL, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], timeout);

// ---- sessions ---------------------------------------------------------------------------------------------------------
function idleMinutes(s: string): number | null {
  if (s === "." || /^none$/i.test(s)) return 0;
  const m = /^(?:(\d+)\+)?(?:(\d+):)?(\d+)$/.exec(s);
  return m ? Number(m[1] || 0) * 1440 + Number(m[2] || 0) * 60 + Number(m[3]) : null;
}

/** Windows sessions with someone logged in. */
async function listSessions() {
  const out = await run(path.join(SYS32, "quser.exe"), []);
  const sessions: Omit<ScreenSession, "shotAt" | "agent" | "agentError">[] = [];
  for (const line of out.split(/\r?\n/).slice(1)) {
    // " wink   rdp-tcp#3   3  Active   .   12/13/2026 3:14 AM"; disconnected sessions have no session name
    const m = /^[ >](\S+)\s+(?:(\S+)\s+)?(\d+)\s+(\S+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const logon = Date.parse(m[6]);
    sessions.push({
      id: Number(m[3]),
      user: m[1],
      sessionName: m[2] || null,
      state: m[4] === "Disc" ? "disconnected" : m[4].toLowerCase(),
      idleMinutes: idleMinutes(m[5]),
      logonAt: Number.isFinite(logon) ? logon : null,
    });
  }
  return sessions;
}

// ---- the helper: folders, compiling, one copy per session ------------------------------------------------------------
let ready: Promise<string> | null = null;

/** Makes the folders (with their permissions) and compiles the helper, once per panel start. Resolves to the exe. */
function setup(): Promise<string> {
  ready ??= (async () => {
    const source = path.join(process.cwd(), "server", "scripts", "ScreenAgent.cs");
    const code = fs.readFileSync(source, "utf8");
    const hash = crypto.createHash("sha1").update(code).digest("hex").slice(0, 10);
    const exe = path.join(BIN, `screenagent-${hash}.exe`);
    // SYSTEM and Administrators: everything. Users: run the helper and read the "viewing" file; in the screens folder
    // they can't list, make or open anything else (shotFile() gives each user their own picture file).
    await ps([
      `$ErrorActionPreference = 'Stop'`,
      `New-Item -ItemType Directory -Force -Path ${q(BIN)}, ${q(SHOTS)} | Out-Null`,
      `icacls ${q(HOME)} /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(RX)' | Out-Null`,
      `icacls ${q(BIN)} /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null`,
      `icacls ${q(SHOTS)} /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(X)' | Out-Null`,
      `if (-not (Test-Path ${q(FLAG)})) { New-Item -ItemType File -Path ${q(FLAG)} | Out-Null }`,
      `icacls ${q(FLAG)} /grant '*S-1-5-32-545:(R)' | Out-Null`,
    ].join("; "));
    if (!fs.existsSync(exe)) {
      const tmp = `${exe}.${process.pid}.tmp.exe`;
      await ps(`Add-Type -TypeDefinition (Get-Content -Raw ${q(source)}) -ReferencedAssemblies System.Core, System.Drawing, System.Windows.Forms -OutputAssembly ${q(tmp)} -OutputType WindowsApplication`, 120_000);
      fs.renameSync(tmp, exe);
    }
    // An older build still running would hold the one-per-session lock: stop it and remove it
    for (const f of fs.readdirSync(BIN)) {
      if (!/^screenagent-.*\.exe$/i.test(f) || f === path.basename(exe)) continue;
      await run(path.join(SYS32, "taskkill.exe"), ["/F", "/IM", f]).catch(() => {});
      // Still locked for a moment while the stopped copies exit; left for next time if it stays locked
      try { fs.rmSync(path.join(BIN, f), { force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* next start */ }
    }
    return exe;
  })();
  ready.catch(() => { ready = null; });
  return ready;
}

/** Session IDs where the helper is running. */
async function agentSessions(exe: string): Promise<Set<number>> {
  const out = await run(path.join(SYS32, "tasklist.exe"), ["/FO", "CSV", "/NH", "/FI", `IMAGENAME eq ${path.basename(exe)}`]);
  const ids = new Set<number>();
  for (const line of out.split(/\r?\n/)) {
    const cols = line.match(/"([^"]*)"/g)?.map((c) => c.slice(1, -1));
    if (cols && cols.length >= 4 && /^\d+$/.test(cols[3])) ids.add(Number(cols[3]));
  }
  return ids;
}

/** A logon task for the user that runs the helper in their session, run now. */
async function startAgent(exe: string, user: string) {
  const name = `Screen helper (${user})`;
  await ps([
    `$ErrorActionPreference = 'Stop'`,
    `$a = New-ScheduledTaskAction -Execute ${q(exe)} -Argument ${q(`"${SHOTS}"`)}`,
    `$t = New-ScheduledTaskTrigger -AtLogOn -User ${q(user)}`,
    `$p = New-ScheduledTaskPrincipal -UserId ${q(user)} -LogonType Interactive -RunLevel Limited`,
    `$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -Hidden`,
    `Register-ScheduledTask -TaskPath ${q(TASK_PATH)} -TaskName ${q(name)} -Action $a -Trigger $t -Principal $p -Settings $s -Force | Out-Null`,
    `Start-ScheduledTask -TaskPath ${q(TASK_PATH)} -TaskName ${q(name)}`,
  ].join("; "));
}

const base = (s: { id: number; user: string }) => `${s.id}-${s.user}`.toLowerCase();
const keyPath = (s: { id: number; user: string }) => path.join(SHOTS, `${base(s)}.key`);
const KEY = /^[0-9a-f]{32}$/;

/** The session's picture file (made empty, writable by the session's user) and its input key file (a random secret
 *  that names the helper's input pipe, readable by the session's user only). Once per session. */
const prepared = new Set<string>();
async function shotFile(s: { id: number; user: string }) {
  if (prepared.has(base(s))) return;
  const file = path.join(SHOTS, `${base(s)}.jpg`);
  fs.writeFileSync(file, "", { flag: "a" });
  await run(path.join(SYS32, "icacls.exe"), [file, "/grant", `${s.user}:(M)`]);
  // Kept across panel restarts: the running helper already listens under it
  let key = "";
  try { key = fs.readFileSync(keyPath(s), "utf8").trim(); } catch { /* new session */ }
  if (!KEY.test(key)) fs.writeFileSync(keyPath(s), crypto.randomBytes(16).toString("hex"));
  await run(path.join(SYS32, "icacls.exe"), [keyPath(s), "/grant", `${s.user}:(R)`]);
  prepared.add(base(s));
}

const failures = new Map<string, { at: number; error: string }>();
const starting = new Map<number, number>();
let lastEnsure = 0;
let running = new Set<number>();
let setupError: string | null = null;

/** Starts the helper in every session that doesn't have it. At most every 15 seconds. */
async function ensureAgents(sessions: { id: number; user: string }[]) {
  if (Date.now() - lastEnsure < 15_000) return;
  lastEnsure = Date.now();
  let exe: string;
  try {
    exe = await setup();
    setupError = null;
  } catch (e: any) {
    setupError = `Couldn't set up the screen helper: ${e.message}`;
    return;
  }
  running = await agentSessions(exe).catch(() => running);
  for (const s of sessions) {
    try {
      await shotFile(s);
    } catch (e: any) {
      failures.set(s.user.toLowerCase(), { at: Date.now(), error: `Couldn't make the picture file: ${e.message}` });
      continue;
    }
    if (running.has(s.id)) { starting.delete(s.id); failures.delete(s.user.toLowerCase()); continue; }
    const key = s.user.toLowerCase();
    const failed = failures.get(key);
    if (failed && Date.now() - failed.at < 120_000) continue;
    if (Date.now() - (starting.get(s.id) || 0) < 30_000) continue;
    starting.set(s.id, Date.now());
    try {
      await startAgent(exe, s.user);
      failures.delete(key);
    } catch (e: any) {
      starting.delete(s.id);
      failures.set(key, { at: Date.now(), error: e.message });
    }
  }
}

// ---- what the page asks for ------------------------------------------------------------------------------------------
const shotFiles = new Map<number, string>();
const sessionUsers = new Map<number, string>();

/** Every session, its picture's time, and whether its helper runs. Tells the helpers someone is watching. */
export async function screenState(): Promise<{ sessions: ScreenSession[]; error: string | null; time: number }> {
  const sessions = await listSessions();
  try { fs.utimesSync(FLAG, new Date(), new Date()); } catch { /* not set up yet: setup() makes it */ }
  // In the background: the first time compiles the helper, which takes a few seconds
  ensureAgents(sessions).catch((e) => console.error("screen helpers:", e));

  let files: string[] = [];
  try { files = fs.readdirSync(SHOTS).filter((f) => /\.(jpg|key)$/i.test(f)); } catch { /* not set up yet */ }
  shotFiles.clear();
  sessionUsers.clear();
  const current = new Set(sessions.map(base));
  const result = sessions.map((s): ScreenSession => {
    sessionUsers.set(s.id, s.user);
    const file = files.find((f) => f.toLowerCase() === `${base(s)}.jpg`);
    let shotAt: number | null = null;
    if (file) {
      shotFiles.set(s.id, file);
      try {
        const st = fs.statSync(path.join(SHOTS, file));
        if (st.size > 0) shotAt = Math.round(st.mtimeMs); // empty: made by shotFile(), no picture yet
      } catch { /* being written */ }
    }
    const failed = failures.get(s.user.toLowerCase());
    return {
      ...s,
      shotAt,
      agent: running.has(s.id) ? "running" : failed ? "failed" : "starting",
      agentError: running.has(s.id) ? null : failed?.error || null,
    };
  });
  // Pictures and keys of sessions that have ended
  for (const f of files) {
    const b = f.toLowerCase().replace(/\.(jpg|key)$/, "");
    if (current.has(b)) continue;
    fs.rmSync(path.join(SHOTS, f), { force: true });
    prepared.delete(b);
  }
  return { sessions: result, error: setupError, time: Date.now() };
}

/** A session's screen as an MJPEG stream (multipart/x-mixed-replace): each new picture is sent as soon as the helper
 *  writes it, so an <img> shows the screen live. Keeps the helpers capturing while it's open. */
export function liveStream(id: number, signal: AbortSignal): ReadableStream<Uint8Array> {
  let timer: ReturnType<typeof setInterval> | undefined;
  let last = 0;
  let touched = 0;
  const stop = () => { clearInterval(timer); timer = undefined; };
  return new ReadableStream<Uint8Array>({
    start(out) {
      const tick = () => {
        if (signal.aborted) {
          stop();
          try { out.close(); } catch { /* already closed */ }
          return;
        }
        if (Date.now() - touched > 3000) {
          touched = Date.now();
          try { fs.utimesSync(FLAG, new Date(), new Date()); } catch { /* not set up yet */ }
        }
        // A viewer that can't keep up gets fewer frames instead of a growing backlog
        if ((out.desiredSize ?? 1) <= 0) return;
        const file = shotFiles.get(id);
        if (!file) return;
        let jpeg: Buffer;
        try {
          const mtime = fs.statSync(path.join(SHOTS, file)).mtimeMs;
          if (mtime === last) return;
          jpeg = fs.readFileSync(path.join(SHOTS, file)); // fails while the helper is writing it: next tick
          // a whole JPEG: starts FF D8, ends FF D9
          if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[jpeg.length - 2] !== 0xff || jpeg[jpeg.length - 1] !== 0xd9) return;
          last = mtime;
        } catch {
          return;
        }
        out.enqueue(Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`));
        out.enqueue(jpeg);
        out.enqueue(Buffer.from("\r\n"));
      };
      timer = setInterval(tick, 50);
      tick();
    },
    cancel: stop,
  });
}

// ---- remote control ---------------------------------------------------------------------------------------------------
export type InputEvent =
  | { t: "m"; x: number; y: number }
  | { t: "d" | "u"; b: number }
  | { t: "w"; d: number }
  | { t: "kd" | "ku"; k: number }
  | { t: "c"; c: number };

/** One browser event as a line for the helper (see ScreenAgent.cs Handle), or null if it isn't a valid event. */
export function inputLine(e: any): string | null {
  const n = (v: unknown, min: number, max: number) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
  if (!e || typeof e !== "object") return null;
  switch (e.t) {
    case "m": return n(e.x, 0, 1) && n(e.y, 0, 1) ? `m ${e.x.toFixed(5)} ${e.y.toFixed(5)}` : null;
    case "d": case "u": return Number.isInteger(e.b) && n(e.b, 0, 2) ? `${e.t} ${e.b}` : null;
    case "w": return Number.isInteger(e.d) && n(e.d, -1200, 1200) ? `w ${e.d}` : null;
    case "kd": case "ku": return Number.isInteger(e.k) && n(e.k, 1, 254) ? `${e.t} ${e.k}` : null;
    case "c": return Number.isInteger(e.c) && n(e.c, 32, 0x10ffff) ? `c ${e.c}` : null;
    default: return null;
  }
}

export const sessionUser = (id: number) => sessionUsers.get(id) ?? null;

const pipes = new Map<number, { sock: net.Socket; key: string; ready: Promise<void> }>();

/** The open connection to a session's helper, made if needed. */
function pipeFor(id: number): Promise<net.Socket> {
  const user = sessionUsers.get(id);
  if (!user) return Promise.reject(new Error("That session isn't logged in."));
  let key = "";
  try { key = fs.readFileSync(keyPath({ id, user }), "utf8").trim(); } catch { /* not set up yet */ }
  if (!KEY.test(key)) return Promise.reject(new Error("The screen helper isn't set up in that session yet."));
  const open = pipes.get(id);
  if (open && open.key === key && !open.sock.destroyed) return open.ready.then(() => open.sock);
  open?.sock.destroy();
  const sock = net.connect(`\\\\.\\pipe\\vps-manager-input-${key}`);
  const drop = () => { if (pipes.get(id)?.sock === sock) pipes.delete(id); };
  sock.on("error", () => { sock.destroy(); drop(); });
  sock.on("close", drop);
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error("timed out")); sock.destroy(); }, 3000);
    sock.once("connect", () => { clearTimeout(timer); resolve(); });
    sock.once("error", (e) => { clearTimeout(timer); reject(e); });
  });
  pipes.set(id, { sock, key, ready });
  return ready.then(() => sock);
}

/** Sends mouse and keyboard events to a session (as lines from inputLine). */
export async function sendInput(id: number, lines: string[]) {
  if (!lines.length) return;
  let sock: net.Socket;
  try {
    sock = await pipeFor(id);
  } catch (e: any) {
    throw new Error(`Couldn't reach the screen helper in that session: ${e.message}`);
  }
  sock.write(lines.join("\n") + "\n");
}
