// Process snapshots and matching them to each bot's components.
// Normally from procsnap.exe (server/scripts/ProcSnap.cs, compiled once into the data folder), kept running and asked
// for a list over stdin: a few ms per list. Until it's ready, or if it fails, a PowerShell + WMI query (about a second).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { like, resolveIn } from "./util.js";

let lister = null;   // { child, waiting: [], buf }
let listerExe = null;
let listerFailures = [];

/** Compiles ProcSnap.cs (only when it changed) and starts the lister. Runs in the background; WMI until it's ready. */
export async function initProcSnap({ source, dataDir }) {
  try {
    const code = fs.readFileSync(source, "utf8");
    const hash = crypto.createHash("sha1").update(code).digest("hex").slice(0, 10);
    const exe = path.join(dataDir, `procsnap-${hash}.exe`);
    if (!fs.existsSync(exe)) {
      const tmp = `${exe}.${process.pid}.tmp.exe`;
      const q = (s) => `'${s.replace(/'/g, "''")}'`;
      await new Promise((resolve, reject) => execFile(process.env.POWERSHELL || "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
          `Add-Type -TypeDefinition (Get-Content -Raw ${q(source)}) -OutputAssembly ${q(tmp)} -OutputType ConsoleApplication`],
        { windowsHide: true, timeout: 120_000 }, (err, _out, errOut) => (err ? reject(new Error(String(errOut || err.message).trim())) : resolve())));
      fs.renameSync(tmp, exe);
      for (const f of fs.readdirSync(dataDir)) {
        if (/^procsnap-.*\.exe$/i.test(f) && f !== path.basename(exe)) fs.rmSync(path.join(dataDir, f), { force: true, maxRetries: 0 });
      }
    }
    listerExe = exe;
    process.env.BOTCONTROL_PROCSNAP = exe; // helpers.ps1 uses it too
    startLister();
  } catch (e) {
    console.error(`process lister unavailable, using WMI: ${e.message}`);
  }
}

function startLister() {
  if (!listerExe) return null;
  const now = Date.now();
  listerFailures = listerFailures.filter((t) => now - t < 60_000);
  if (listerFailures.length >= 5) return null; // keeps dying: WMI for now
  const child = spawn(listerExe, [], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const me = { child, waiting: [], buf: "" };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    me.buf += chunk;
    let i;
    while ((i = me.buf.indexOf("\n")) >= 0) {
      const line = me.buf.slice(0, i);
      me.buf = me.buf.slice(i + 1);
      me.waiting.shift()?.resolve(line);
    }
  });
  const gone = (why) => {
    if (lister === me) lister = null;
    listerFailures.push(Date.now());
    for (const w of me.waiting.splice(0)) w.reject(new Error(why));
  };
  child.on("error", (e) => gone(`process lister failed: ${e.message}`));
  child.on("exit", () => gone("process lister stopped"));
  child.stdin.on("error", () => {});
  lister = me;
  return me;
}

function askLister() {
  const me = lister || startLister();
  if (!me) return null;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error("process lister timed out")); me.child.kill(); }, 10_000);
    me.waiting.push({
      resolve: (line) => { clearTimeout(timer); resolve(line); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    me.child.stdin.write("list\n");
  });
}

const SNAPSHOT_PS = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$list = foreach ($p in Get-CimInstance Win32_Process) {
  $t = 0; if ($p.CreationDate) { $t = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() }
  [pscustomobject]@{ p = $p.ProcessId; pp = $p.ParentProcessId; n = $p.Name; c = $p.CommandLine; e = $p.ExecutablePath;
                     t = $t; m = [int64]$p.PrivatePageCount; cpu = [int64]$p.KernelModeTime + [int64]$p.UserModeTime }
}
$list | ConvertTo-Json -Compress -Depth 2
`;

const CACHE_MS = 2000;
let cache = null; // { at, procs, byPid }
let pending = null;
let pendingAt = 0;
let previous = null; // last snapshot, for CPU %

async function runSnapshot() {
  const asked = askLister();
  if (asked) {
    try {
      const data = JSON.parse(await asked);
      if (Array.isArray(data)) return data;
      throw new Error(data?.error || "unexpected answer");
    } catch (e) {
      console.error(`process lister: ${e.message}; using WMI this time`);
    }
  }
  return runWmiSnapshot();
}

function runWmiSnapshot() {
  return new Promise((resolve, reject) => {
    execFile(
      process.env.POWERSHELL || "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", SNAPSHOT_PS],
      { windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 30_000 },
      (err, stdout) => {
        if (err) return reject(err);
        try {
          const data = JSON.parse(stdout.trim() || "[]");
          resolve(Array.isArray(data) ? data : [data]);
        } catch (e) {
          reject(new Error(`could not read the process list: ${e.message}`));
        }
      },
    );
  });
}

/** All processes, at most maxAge ms old. Each gets cpuPct (share of the whole machine since the previous list). */
export async function snapshot({ maxAge = CACHE_MS } = {}) {
  const notBefore = Date.now() - maxAge; // the list must have been taken after this
  for (;;) {
    if (cache && cache.at >= notBefore) return cache;
    if (!pending) break;
    if (pendingAt >= notBefore) return pending;
    await pending.catch(() => {}); // an older list is on its way: wait for it, then take a new one
  }
  const at = Date.now();
  pendingAt = at;
  pending = (async () => {
    try {
      const procs = await runSnapshot();
      const byPid = new Map(procs.map((p) => [p.p, p]));
      const cores = os.cpus().length || 1;
      if (previous) {
        const elapsed100ns = (at - previous.at) * 10_000;
        for (const p of procs) {
          const before = previous.byPid.get(p.p);
          p.cpuPct = before && before.t === p.t && elapsed100ns > 0
            ? Math.max(0, Math.min(100, ((p.cpu - before.cpu) / elapsed100ns / cores) * 100))
            : 0;
        }
      } else {
        for (const p of procs) p.cpuPct = 0;
      }
      cache = previous = { at, procs, byPid };
      return cache;
    } finally {
      pending = null;
    }
  })();
  return pending;
}

function readPid(file) {
  try {
    const n = parseInt(fs.readFileSync(file, "utf8").replace(/^﻿/, "").trim(), 10);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/**
 * Finds the processes of one component. Every rule that is set has to match:
 *   pidFile            the PID written in this file (relative to the bot folder)
 *   image              process name, e.g. node.exe
 *   exe                full path of the program
 *   commandLine        wildcard pattern for its command line
 *   parentCommandLine  wildcard pattern for its parent's command line (for programs started by a wrapper script)
 */
export function matchComponent(bot, comp, snap) {
  let candidates = snap.procs;
  if (comp.pidFile) {
    const pid = readPid(resolveIn(bot.path, comp.pidFile));
    const p = pid ? snap.byPid.get(pid) : null;
    candidates = p ? [p] : [];
  }
  return candidates.filter((p) => {
    if (comp.image && String(p.n).toLowerCase() !== comp.image.toLowerCase()) return false;
    if (comp.exe && String(p.e || "").toLowerCase() !== comp.exe.toLowerCase()) return false;
    if (comp.commandLine && !like(p.c, comp.commandLine)) return false;
    if (comp.parentCommandLine) {
      const parent = snap.byPid.get(p.pp);
      // A parent created after the child is a reused PID, not the real parent.
      if (!parent || parent.t > p.t || !like(parent.c, comp.parentCommandLine)) return false;
    }
    return true;
  });
}

/** A part's address in the panel's URLs: bots.json "key", or its name in lower case with dashes ("Staff bot" -> "staff-bot") */
export function partKey(comp) {
  return String(comp.key || comp.name || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

// bots.json "statusFile" + "statusKey" on a part: one of several bots inside one program (Da Trenches' main, staff and
// faction bots share one node process). The program keeps the file up to date:
//   { pid, at, bots: { <statusKey>: { state: "ready" | "connecting" | "offline", since } } }   (times in ms)
// and the part is running when its process is and the file says that bot is "ready". A file that's missing, more than a
// minute old or from another process says nothing (payment mode, or a version without it): then the process decides.
const statusCache = new Map(); // file -> { t, data }
function readStatusFile(file) {
  const hit = statusCache.get(file);
  if (hit && Date.now() - hit.t < 1000) return hit.data;
  let data = null;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {}
  statusCache.set(file, { t: Date.now(), data });
  return data;
}
function botInProgram(bot, comp, procs) {
  if (!procs.length) return { running: false, since: null };
  const st = readStatusFile(resolveIn(bot.path, comp.statusFile));
  if (!st || !procs.some((p) => p.p === st.pid) || !(Date.now() - Number(st.at) < 60_000)) return { running: true, since: null };
  const b = st.bots?.[comp.statusKey];
  return b?.state === "ready" ? { running: true, since: Number(b.since) || null } : { running: false, since: null };
}

/** Status of every component of a bot, and the bot as a whole: running, partial or stopped. */
export function botState(bot, snap) {
  const components = (bot.components || []).map((comp) => {
    const procs = matchComponent(bot, comp, snap);
    // A bot inside a shared program: its own online state and uptime; the program's memory and CPU count once, on
    // the program's own part
    const inner = comp.statusFile && comp.statusKey ? botInProgram(bot, comp, procs) : null;
    const running = inner ? inner.running : procs.length > 0;
    return {
      name: comp.name,
      key: partKey(comp),
      // bots.json "restart" on a part: it can be restarted on its own (the bot page shows a Restart button for it)
      restart: !!comp.restart,
      optional: !!comp.optional,
      shared: !!inner,
      running,
      pids: running ? procs.map((p) => p.p) : [],
      startedAt: !running ? null : inner?.since || (procs.length ? Math.min(...procs.map((p) => p.t || Date.now())) : null),
      memory: inner ? 0 : procs.reduce((a, p) => a + (p.m || 0), 0),
      cpu: inner ? 0 : Math.round(procs.reduce((a, p) => a + (p.cpuPct || 0), 0) * 10) / 10,
    };
  });
  const required = components.filter((c) => !c.optional);
  const up = required.filter((c) => c.running).length;
  const state = !required.length ? "unknown" : up === required.length ? "running" : up === 0 ? "stopped" : "partial";
  const running = components.filter((c) => c.running);
  return {
    state,
    components,
    memory: components.reduce((a, c) => a + c.memory, 0),
    cpu: Math.round(components.reduce((a, c) => a + c.cpu, 0) * 10) / 10,
    startedAt: running.length ? Math.min(...running.map((c) => c.startedAt)) : null,
  };
}
