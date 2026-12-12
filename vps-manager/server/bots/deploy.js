// Deploy: every bot's code in one private GitHub repo (its working copy is C:\vps-bots; deploy\bots.json in it lists
// the bots). Save copies the live code into it and pushes; Redeploy brings GitHub's newest code into the live folders
// and restarts the bots that got new code; Move sets up a new VPS with every bot and hands them over to it.
// deploy\vpsbots.ps1 in that repo does the git work: this runs it as jobs (bot id "deploy") and runs the move.
// A move: the owner gets a one-time code (Deploy page) -> the new VPS runs deploy\new-vps.ps1 with it, which claims the
// move, gets the code (a git bundle) and installs everything -> "ready" -> the owner clicks Hand over: the bots' tasks
// are turned off and every bot stops here, and their settings, data, database and credentials are packed ("kit") ->
// the new VPS takes the kit, starts everything and says "done" -> the tunnels stop here, so the addresses move there.
// Until "done", Undo starts everything here again.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { HttpError, botEnv } from "./util.js";

const NEW_TTL = 60 * 60_000; // a new move's code works for an hour...
const CLAIMED_TTL = 24 * 60 * 60_000; // ...and for a day once a VPS has taken it
const KIT_DOWNLOADS = 3;
const OPEN = ["waiting", "claimed", "ready"]; // can still be cancelled or replaced
const LIVE = ["handover", "kit-ready", "restoring"]; // the bots are off here: only Undo or the new VPS finish it

export function registerDeploy({ route, jobs, runPowerShell, quote, helpers, dataDir, getBots, runAction, botState, snapshot, gitExe }) {
  const REPO = path.resolve(process.env.VPS_BOTS_DIR || "C:\\vps-bots");
  const SCRIPT = path.join(REPO, "deploy", "vpsbots.ps1");
  const INSTALLER = path.join(REPO, "deploy", "new-vps.ps1");
  const MANIFEST = path.join(REPO, "deploy", "bots.json");
  const MOVE_DIR = path.join(dataDir, "move");
  const MOVE_FILE = path.join(dataDir, "deploy-move.json");

  const env = () => botEnv({ GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" });
  const available = () => fs.existsSync(SCRIPT) && fs.existsSync(MANIFEST);
  const manifest = () => JSON.parse(fs.readFileSync(MANIFEST, "utf8").replace(/^\uFEFF/, ""));

  // ---- running deploy\vpsbots.ps1 -----------------------------------------------------------------------------------
  /** Runs it outside a job (status, bundle) and gives back its output lines. */
  function runScript(args, timeoutMs = 120_000) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.env.POWERSHELL || "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, ...args],
        { cwd: REPO, windowsHide: true, env: env() });
      let out = "";
      child.stdout.on("data", (d) => (out += d.toString("utf8")));
      child.stderr.on("data", (d) => (out += d.toString("utf8")));
      const timer = setTimeout(() => spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }), timeoutMs);
      child.on("error", (e) => { clearTimeout(timer); reject(e); });
      child.on("exit", (code) => {
        clearTimeout(timer);
        setTimeout(() => {
          const lines = out.split(/\r?\n/).filter(Boolean);
          if (code === 0) return resolve(lines);
          const err = [...lines].reverse().find((l) => l.startsWith("ERROR: ") || l.startsWith("{\"error\""));
          let msg = err || lines.slice(-2).join(" ") || `exited with code ${code}`;
          if (msg.startsWith("{")) try { msg = JSON.parse(msg).error; } catch { /* as it is */ }
          reject(new Error(msg.replace(/^ERROR: /, "")));
        }, 200);
      });
    });
  }

  // Results come back in a file, so the output people read has only what's meant for them
  const resultFile = (job) => path.join(dataDir, `deploy-result-${job.id}-${crypto.randomBytes(4).toString("hex")}.json`);
  function takeResult(file) {
    try { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")); } catch { return null; } finally { rmQuiet(file); }
  }

  /** Runs it in a job (its output is the job's). Returns its result (-ResultFile); its error becomes the job's. */
  async function scriptJob(job, args, timeoutMs) {
    const file = resultFile(job);
    let failed = null;
    try {
      await runPowerShell(job, { script: `& ${quote(SCRIPT)} ${args} -ResultFile ${quote(file)}; if ($LASTEXITCODE) { exit $LASTEXITCODE }`, cwd: REPO, helpers, timeoutMs, env: env() });
    } catch (e) {
      failed = e;
    }
    const result = takeResult(file);
    if (result?.error) throw new Error(result.error);
    if (failed) throw failed;
    return result;
  }

  /** A PowerShell snippet in a job that leaves what it found in $__result: returns that. */
  async function psJob(job, script) {
    const file = resultFile(job);
    await runPowerShell(job, {
      script: `$__result = $null\n${script}\n[IO.File]::WriteAllText(${quote(file)}, (ConvertTo-Json -InputObject $__result -Compress -Depth 6), (New-Object Text.UTF8Encoding $false))`,
      cwd: REPO, helpers, timeoutMs: 180_000,
    });
    return takeResult(file);
  }

  const psList = (items) => `@(${items.map(quote).join(", ")})`;
  const by = (meta) => String(meta?.user || "VPS Manager").slice(0, 80);

  // ---- status -------------------------------------------------------------------------------------------------------
  let cache = { at: 0, data: null, pending: null };
  async function repoStatus(doFetch) {
    if (!available()) return { error: `There's no deploy repo at ${REPO} (deploy\\vpsbots.ps1 is missing).` };
    if (!doFetch && cache.data && Date.now() - cache.at < 10_000) return cache.data;
    if (cache.pending) return cache.pending;
    cache.pending = runScript(["-Action", "Status", "-Json", ...(doFetch ? ["-Fetch"] : [])], 120_000)
      .then((lines) => {
        const json = [...lines].reverse().find((l) => l.startsWith("{"));
        const data = json ? JSON.parse(json) : { error: "no answer from vpsbots.ps1" };
        cache = { at: Date.now(), data, pending: null };
        return data;
      })
      .catch((e) => {
        cache.pending = null;
        return { error: e.message };
      });
    return cache.pending;
  }
  const forget = () => { cache = { at: 0, data: null, pending: null }; };

  // ---- the move -----------------------------------------------------------------------------------------------------
  let move = null;
  try { move = JSON.parse(fs.readFileSync(MOVE_FILE, "utf8")); } catch { /* none yet */ }
  function saveMove() {
    fs.mkdirSync(path.dirname(MOVE_FILE), { recursive: true });
    fs.writeFileSync(MOVE_FILE, JSON.stringify(move, null, 1));
  }
  function setMove(patch) {
    Object.assign(move, patch, { updatedAt: Date.now() });
    saveMove();
  }
  function note(text, kind = "info") {
    if (!move) return;
    move.progress = [...(move.progress || []), { at: Date.now(), kind, text: String(text).slice(0, 400) }].slice(-300);
    move.updatedAt = Date.now();
    saveMove();
  }
  const expired = (m) => OPEN.includes(m.state) && Date.now() > (m.claimedAt ? m.claimedAt + CLAIMED_TTL : m.createdAt + NEW_TTL);
  function view(m = move) {
    if (!m) return null;
    return {
      id: m.id, state: expired(m) ? "expired" : m.state, createdAt: m.createdAt, by: m.by,
      expiresAt: m.claimedAt ? m.claimedAt + CLAIMED_TTL : m.createdAt + NEW_TTL,
      host: m.host || null, ip: m.ip || null, os: m.os || null, test: !!m.test, claimedAt: m.claimedAt || null,
      error: m.error || null, progress: (m.progress || []).slice(-150), doneAt: m.doneAt || null, updatedAt: m.updatedAt || null,
      kit: m.kit ? { size: m.kit.size, downloads: m.kit.downloads } : null,
      before: m.before ? { running: m.before.running || [], tasks: Object.keys(m.before.tasks || {}).length, tunnelsOff: !!m.before.services } : null,
    };
  }
  const hash = (code) => crypto.createHash("sha256").update(String(code)).digest();
  /** The open move this code belongs to, or a 404 that says nothing more. */
  function byCode(code) {
    if (!move || typeof code !== "string" || code.length !== 43) throw new HttpError(404, "not found");
    const a = hash(code), b = Buffer.from(move.codeHash, "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new HttpError(404, "not found");
    if (expired(move)) throw new HttpError(404, "this move code has expired: make a new one on the Deploy page");
    if (["cancelled", "undone"].includes(move.state)) throw new HttpError(404, `this move was ${move.state}`);
    return move;
  }

  function rmQuiet(file) {
    try { if (file) fs.rmSync(file, { force: true }); } catch { /* gone already */ }
  }

  function gitHead() {
    return new Promise((resolve) => {
      const child = spawn(gitExe || "git", ["-C", REPO, "-c", "safe.directory=*", "rev-parse", "HEAD"], { windowsHide: true, env: env() });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.on("error", () => resolve(null));
      child.on("exit", () => resolve(out.trim() || null));
    });
  }

  // ---- routes: the Deploy page ------------------------------------------------------------------------------------------
  // ?repo=0: only the move and the jobs (cheap, for polling); the repo's last status comes along as it was
  route("GET", "/v1/deploy/status", async (_p, _b, query) => {
    const repo = query.get("repo") === "0" ? cache.data : await repoStatus(query.get("fetch") === "1");
    const running = jobs.running("deploy");
    return {
      repo, repoDir: REPO, available: available(),
      job: running ? { id: running.id, action: running.action, startedAt: running.startedAt } : null,
      jobs: jobs.list({ botId: "deploy", limit: 8 }),
      move: view(),
      bots: getBots().map((b) => ({ id: b.id, name: b.name })),
    };
  });

  route("POST", "/v1/deploy/save", async (_p, body) => {
    if (!available()) throw new HttpError(400, `There's no deploy repo at ${REPO}`);
    if (move && LIVE.includes(move.state)) throw new HttpError(409, "a move to a new VPS is under way");
    const job = jobs.start("deploy", "save", body.meta, async (j) => {
      try {
        return await scriptJob(j, `-Action Save -By ${quote(by(body.meta))}`, 15 * 60_000);
      } finally { forget(); }
    });
    return { job: { id: job.id, botId: job.botId, action: job.action, status: job.status, startedAt: job.startedAt } };
  });

  // Bots restarted after a redeploy: the ones that got new code (or every running one with restartAll) and were
  // running before; never one that was stopped on purpose, or one the website holds back (body.skip: id -> why).
  async function restartAfter(j, result, before, { restartAll, skip }) {
    const changed = new Set((result?.parts || []).filter((p) => p.files > 0 && p.panelBot).map((p) => p.panelBot));
    const list = getBots().filter((b) => b.actions?.restart && (restartAll || changed.has(b.id)));
    const restarted = [], failed = [], left = [];
    if (!list.length) { j.log("No bot needs a restart."); return { restarted, failed, left }; }
    j.log(`Restarting ${list.map((b) => b.name).join(", ")} ...`);
    for (const bot of list) {
      const was = before.get(bot.id);
      if (was !== "running" && was !== "partial") { j.log(`${bot.name} was ${was || "not running"}, so it stays that way.`); left.push(bot.id); continue; }
      if (skip?.[bot.id]) { j.log(`${bot.name}: not restarted (${skip[bot.id]}).`); left.push(bot.id); continue; }
      if (jobs.running(bot.id)) { j.log(`${bot.name}: another action is running for it, so it wasn't restarted.`); left.push(bot.id); continue; }
      try {
        await runAction(bot, "restart", j);
        restarted.push(bot.id);
      } catch (e) {
        j.log(`Couldn't restart ${bot.name}: ${e.message}`);
        failed.push(bot.id);
      }
    }
    return { restarted, failed, left };
  }

  route("POST", "/v1/deploy/redeploy", async (_p, body) => {
    if (!available()) throw new HttpError(400, `There's no deploy repo at ${REPO}`);
    if (move && LIVE.includes(move.state)) throw new HttpError(409, "a move to a new VPS is under way");
    const job = jobs.start("deploy", "redeploy", body.meta, async (j) => {
      try {
        const snap = await snapshot({ maxAge: 0 });
        const before = new Map(getBots().map((b) => [b.id, botState(b, snap).state]));
        const result = await scriptJob(j, `-Action Redeploy -By ${quote(by(body.meta))}`, 30 * 60_000);
        if (!result) throw new Error("the redeploy gave no result");
        const r = await restartAfter(j, result, before, { restartAll: !!body.restartAll, skip: body.skip || {} });
        if (result.restartWebsite) {
          j.log("The VPS Manager's own server code changed: it restarts in a few seconds (this page reconnects).");
          restartSelfAfter(j.id);
        }
        if (r.failed.length) throw new Error(`the code is deployed, but ${r.failed.length} bot(s) didn't restart: see above`);
        return { ...result, ...r };
      } finally { forget(); }
    });
    return { job: { id: job.id, botId: job.botId, action: job.action, status: job.status, startedAt: job.startedAt } };
  });

  // After a redeploy that changed the panel's own server code: once nothing is running any more, exit, and
  // run-panel.ps1 starts the new build 5 seconds later
  function restartSelfAfter(jobId) {
    const onFinish = (job) => {
      if (job.id !== jobId) return;
      jobs.off("finish", onFinish);
      const started = Date.now();
      const tick = () => {
        const busy = [...jobs.jobs.values()].some((x) => x.status === "running" || x.status === "queued");
        if (busy && Date.now() - started < 10 * 60_000) return setTimeout(tick, 2000);
        console.log("deploy: restarting to run the new server code");
        setTimeout(() => process.exit(0), 3000);
      };
      tick();
    };
    jobs.on("finish", onFinish);
  }

  // ---- routes: a move, from the Deploy page --------------------------------------------------------------------------
  route("POST", "/v1/deploy/move", async (_p, body) => {
    if (!available()) throw new HttpError(400, `There's no deploy repo at ${REPO}`);
    if (move && LIVE.includes(move.state)) throw new HttpError(409, "a move is under way: finish it on the new VPS, or Undo it");
    if (jobs.running("deploy")) throw new HttpError(409, "wait for the running save or redeploy to finish");
    const base = String(body.base || "").replace(/\/+$/, "");
    if (!/^https?:\/\/[^/\s]+$/.test(base)) throw new HttpError(400, "the panel's public address is missing (PUBLIC_URL)");
    if (move) { rmQuiet(move.bundle?.file); rmQuiet(move.kit?.file); }
    const code = crypto.randomBytes(32).toString("base64url");
    move = { id: crypto.randomUUID(), codeHash: hash(code).toString("hex"), state: "waiting", createdAt: Date.now(), by: by(body.meta), progress: [] };
    saveMove();
    note(`Move code made by ${move.by}. It works for an hour, on one VPS.`);
    const url = `${base}/api/move/${code}/install`;
    const command = `$f = 'C:\\vps-bots-setup\\new-vps.ps1'; New-Item -ItemType Directory -Force (Split-Path $f) | Out-Null; ` +
      `[Net.ServicePointManager]::SecurityProtocol = 'Tls12'; Invoke-WebRequest -UseBasicParsing '${url}' -OutFile $f; ` +
      `powershell -NoProfile -ExecutionPolicy Bypass -File $f`;
    return { code, command, move: view() };
  });

  route("POST", "/v1/deploy/move/cancel", async (_p, body) => {
    if (!move || !OPEN.includes(move.state)) throw new HttpError(409, "there's no move to cancel");
    note(`Cancelled by ${by(body.meta)}.`, "warn");
    rmQuiet(move.bundle?.file);
    setMove({ state: "cancelled" });
    return { move: view() };
  });

  route("POST", "/v1/deploy/move/handover", async (_p, body) => {
    if (!move || !["ready", "failed"].includes(move.state) || move.kit) throw new HttpError(409, "the new VPS isn't ready for the handover");
    if (expired(move)) throw new HttpError(409, "this move has expired");
    const m = manifest();
    const job = jobs.start("deploy", "handover", body.meta, async (j) => {
      setMove({ state: "handover", error: null });
      note(`Handover started by ${by(body.meta)}.`, "step");
      try {
        // What runs now, so Undo can bring it back (a second try keeps what the first one saw)
        const snap = await snapshot({ maxAge: 0 });
        const running = getBots().filter((b) => ["running", "partial"].includes(botState(b, snap).state)).map((b) => b.id);
        // The tasks that would start the bots again (the panel's own task keeps running here until the move is done)
        const tasks = (m.move?.tasks || []).filter((t) => t !== m.move?.panel?.task);
        j.log("Turning off the scheduled tasks that would start the bots again ...");
        const states = await psJob(j, `$out = @{}
foreach ($n in ${psList(tasks)}) {
  $t = @(Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue) | Select-Object -First 1
  if (-not $t) { continue }
  $out[$n] = [string]$t.State
  if ($t.State -ne 'Disabled') { $null = Disable-ScheduledTask -TaskName $n -TaskPath $t.TaskPath; Write-Output "  turned off: $n" }
}
$__result = $out`);
        const prev = move.before || {};
        setMove({ before: { running: [...new Set([...(prev.running || []), ...running])], tasks: { ...(states || {}), ...(prev.tasks || {}) } } });
        // Helpers that would start a bot again in the meantime (keep-running checks, the GitHub updater, the relay)
        const helperTasks = (m.move?.helpers || []).filter((t) => tasks.includes(t));
        if (helperTasks.length) {
          await runPowerShell(j, {
            script: `foreach ($n in ${psList(helperTasks)}) { $t = @(Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue) | Select-Object -First 1; if ($t -and $t.State -eq 'Running') { Stop-ScheduledTask -TaskName $n -TaskPath $t.TaskPath; Write-Output "  stopped: $n" } }`,
            cwd: REPO, helpers, timeoutMs: 120_000,
          });
        }
        // Each bot's own Stop (bots.json), so they shut down the way they always do
        j.log("Stopping every bot ...");
        for (const bot of getBots()) {
          if (!bot.actions?.stop) continue;
          if (botState(bot, await snapshot({ maxAge: 0 })).state === "stopped") { j.log(`${bot.name}: already stopped`); continue; }
          await runAction(bot, "stop", j);
        }
        const after = await snapshot({ maxAge: 0 });
        const still = getBots().filter((b) => b.actions?.stop && botState(b, after).state !== "stopped");
        if (still.length) throw new Error(`still running here: ${still.map((b) => b.name).join(", ")}. Stop them, then hand over again, or click Undo`);
        // Helpers that keep looping in their task (keep-running checks, the FiveM relay): stopped now the bots are
        const loops = await psJob(j, `$out = @()
foreach ($n in ${psList(tasks)}) {
  $t = @(Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue) | Select-Object -First 1
  if ($t -and $t.State -eq 'Running') { Stop-ScheduledTask -TaskName $n -TaskPath $t.TaskPath; $out += $n; Write-Output "  stopped: $n" }
}
$__result = @($out)`);
        if (loops?.length) j.log(`Stopped ${loops.length} helper task(s).`);
        note("Every bot is stopped here.", "ok");
        j.log("Packing the settings, data, database and credentials ...");
        fs.mkdirSync(MOVE_DIR, { recursive: true });
        const kitFile = path.join(MOVE_DIR, `kit-${move.id}.zip`);
        await scriptJob(j, `-Action Kit -KitOut ${quote(kitFile)}${body.panelDb ? ` -PanelDb ${quote(body.panelDb)}` : ""}`, 15 * 60_000);
        rmQuiet(body.panelDb);
        setMove({ state: "kit-ready", kit: { file: kitFile, size: fs.statSync(kitFile).size, downloads: 0 } });
        note("Settings, data and credentials packed: the new VPS is picking them up.", "ok");
        j.log("Done here: the new VPS takes over now (watch it on this page).");
        return { kit: fs.statSync(kitFile).size };
      } catch (e) {
        rmQuiet(body.panelDb);
        setMove({ state: "failed", error: e.message });
        note(`Handover stopped: ${e.message}`, "error");
        throw e;
      }
    });
    return { job: { id: job.id, botId: job.botId, action: job.action, status: job.status, startedAt: job.startedAt } };
  });

  // Undo: everything back on here (bot tasks, the bots that were running, the tunnels)
  route("POST", "/v1/deploy/move/undo", async (_p, body) => {
    if (!move || !move.before) throw new HttpError(409, "nothing to undo: the bots were never stopped for a move");
    if (move.state === "undone") throw new HttpError(409, "already undone");
    const job = jobs.start("deploy", "undo", body.meta, async (j) => {
      const b = move.before;
      if (b.services) {
        j.log("Turning the tunnels back on ...");
        const svc = Object.entries(b.services).filter(([, s]) => s.service);
        const tasks = Object.entries(b.services).filter(([, s]) => s.task);
        await runPowerShell(j, {
          script: [
            ...svc.map(([, s]) => `Set-Service -Name ${quote(s.service)} -StartupType ${quote(s.startMode === "Manual" ? "Manual" : s.startMode === "Disabled" ? "Disabled" : "Automatic")}; ` +
              (s.status === "Running" ? `Start-Service -Name ${quote(s.service)}; ` : "") + `Write-Output "  ${s.service}: back"`),
            ...tasks.map(([, s]) => (s.state !== "Disabled" ? `Enable-ScheduledTask -TaskName ${quote(s.task)} | Out-Null; ` : "") +
              (s.state === "Running" ? `Start-ScheduledTask -TaskName ${quote(s.task)}; ` : "") + `Write-Output "  ${s.task}: back"`),
          ].join("\n") || "Write-Output 'no tunnels to turn back on'",
          cwd: REPO, helpers, timeoutMs: 120_000,
        });
      }
      const tasks = Object.entries(b.tasks || {}).filter(([, st]) => st !== "Disabled").map(([n]) => n);
      if (tasks.length) {
        j.log("Turning the bots' scheduled tasks back on ...");
        await runPowerShell(j, {
          script: `foreach ($n in ${psList(tasks)}) { $t = @(Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue) | Select-Object -First 1; if ($t) { $null = Enable-ScheduledTask -TaskName $n -TaskPath $t.TaskPath; Write-Output "  turned on: $n" } }`,
          cwd: REPO, helpers, timeoutMs: 120_000,
        });
      }
      const failed = [];
      for (const id of b.running || []) {
        const bot = getBots().find((x) => x.id === id);
        if (!bot?.actions?.start) continue;
        if (botState(bot, await snapshot({ maxAge: 0 })).state === "running") { j.log(`${bot.name}: running`); continue; }
        try { await runAction(bot, "start", j); } catch (e) { j.log(`Couldn't start ${bot.name}: ${e.message}`); failed.push(bot.name); }
      }
      // helper tasks that were running before (the bots' own Start already started theirs)
      const loops = Object.entries(b.tasks || {}).filter(([, st]) => st === "Running").map(([n]) => n);
      if (loops.length) {
        await runPowerShell(j, {
          script: `foreach ($n in ${psList(loops)}) { $t = @(Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue) | Select-Object -First 1; if ($t -and $t.State -ne 'Running') { Start-ScheduledTask -TaskName $n -TaskPath $t.TaskPath; Write-Output "  started: $n" } }`,
          cwd: REPO, helpers, timeoutMs: 120_000,
        });
      }
      rmQuiet(move.kit?.file);
      rmQuiet(move.bundle?.file);
      setMove({ state: "undone", kit: move.kit ? { ...move.kit, file: null } : null });
      note(`Undone by ${by(body.meta)}: everything runs here again.`, "warn");
      if (failed.length) throw new Error(`these didn't start: ${failed.join(", ")}`);
      return { started: b.running || [] };
    });
    return { job: { id: job.id, botId: job.botId, action: job.action, status: job.status, startedAt: job.startedAt } };
  });

  // ---- routes: a move, from the new VPS (the website checks nothing but the code) -------------------------------------
  route("POST", "/v1/deploy/move/public/script", async (_p, body) => {
    byCode(body.code);
    const base = String(body.base || "").replace(/\/+$/, "");
    const text = fs.readFileSync(INSTALLER, "utf8")
      .replace("'__VPS_BOTS_BASE__'", `'${base.replace(/'/g, "''")}'`)
      .replace("'__VPS_BOTS_CODE__'", `'${String(body.code)}'`);
    if (move.state === "waiting") note("The new VPS downloaded the setup script.");
    return { text };
  });

  route("POST", "/v1/deploy/move/public/claim", async (_p, body) => {
    const m = byCode(body.code);
    const host = String(body.host || "?").slice(0, 60);
    if (m.host && m.host !== host) throw new HttpError(409, `this move belongs to ${m.host}: make a new code for another VPS`);
    if (!OPEN.includes(m.state) && !LIVE.includes(m.state) && m.state !== "failed") throw new HttpError(409, `this move is ${m.state}`);
    if (!m.host) {
      setMove({ host, ip: String(body.ip || "").slice(0, 60) || null, os: String(body.os || "").slice(0, 100) || null, test: !!body.test, claimedAt: Date.now(), state: m.state === "waiting" ? "claimed" : m.state });
      note(`${host} is setting itself up${body.test ? " (test run)" : ""}.`, "step");
    }
    const mf = manifest();
    return {
      repo: mf.repo, branch: mf.branch || "main", repoDir: REPO, head: await gitHead(),
      runtimes: mf.move?.runtimes || {}, cloudflared: mf.move?.cloudflared || null,
      gitEmail: `${String(mf.repo || "").split("/")[0]}@users.noreply.github.com`,
    };
  });

  route("POST", "/v1/deploy/move/public/progress", async (_p, body) => {
    byCode(body.code);
    const kind = ["step", "ok", "warn", "error", "info"].includes(body.kind) ? body.kind : "info";
    note(String(body.text || "").slice(0, 300), kind);
    return { ok: true };
  });

  route("POST", "/v1/deploy/move/public/bundle", async (_p, body) => {
    const m = byCode(body.code);
    const head = await gitHead();
    if (!m.bundle || m.bundle.head !== head || !fs.existsSync(m.bundle.file)) {
      fs.mkdirSync(MOVE_DIR, { recursive: true });
      const file = path.join(MOVE_DIR, `code-${m.id}.bundle`);
      await runScript(["-Action", "Bundle", "-Out", file], 300_000);
      setMove({ bundle: { file, head, size: fs.statSync(file).size } });
    }
    note("The new VPS is downloading the code.");
    return { file: move.bundle.file, size: move.bundle.size, name: "vps-bots.bundle" };
  });

  route("POST", "/v1/deploy/move/public/ready", async (_p, body) => {
    const m = byCode(body.code);
    if (["claimed", "waiting", "ready"].includes(m.state)) {
      setMove({ state: "ready" });
      note(`${m.host || "The new VPS"} is ready. Click Hand over when you want the bots to move.`, "ok");
    }
    return { state: move.state };
  });

  route("POST", "/v1/deploy/move/public/state", async (_p, body) => {
    const m = byCode(body.code);
    return { state: m.state, error: m.error || null };
  });

  route("POST", "/v1/deploy/move/public/kit", async (_p, body) => {
    const m = byCode(body.code);
    if (!["kit-ready", "restoring"].includes(m.state) || !m.kit?.file || !fs.existsSync(m.kit.file)) throw new HttpError(409, "the handover hasn't happened yet");
    if (m.kit.downloads >= KIT_DOWNLOADS) throw new HttpError(409, "the kit was downloaded too many times: Undo, then start the move again");
    setMove({ state: "restoring", kit: { ...m.kit, downloads: m.kit.downloads + 1 } });
    note("The new VPS is downloading the settings, data and credentials.");
    return { file: m.kit.file, size: m.kit.size, name: "vps-bots-kit.zip" };
  });

  route("POST", "/v1/deploy/move/public/failed", async (_p, body) => {
    const m = byCode(body.code);
    const error = String(body.error || "unknown error").slice(0, 400);
    if (LIVE.includes(m.state)) setMove({ state: "failed", error });
    note(`The new VPS stopped: ${error}`, "error");
    return { ok: true };
  });

  // The new VPS runs everything: stop the tunnels here (after answering), so the addresses go to it
  route("POST", "/v1/deploy/move/public/done", async (_p, body) => {
    const m = byCode(body.code);
    if (!["kit-ready", "restoring", "failed"].includes(m.state) || !m.kit) throw new HttpError(409, `the move is ${m.state}`);
    setMove({ state: "done", doneAt: Date.now(), error: null });
    note(`${m.host || "The new VPS"} runs every bot now. Turning the tunnels off here ...`, "ok");
    setTimeout(() => tunnelsOff().catch((e) => note(`Couldn't turn the tunnels off here: ${e.message}`, "error")), 5000);
    return { ok: true };
  });

  async function tunnelsOff() {
    const m = manifest();
    const folders = m.move?.folders || [];
    const job = jobs.start("deploy", "tunnels-off", { trigger: "move", user: "move" }, async (j) => {
      const res = await psJob(j, `$out = @{}
foreach ($f in @(${folders.map((f) => `@{ id = ${quote(f.id)}; service = ${quote(f.service || "")}; task = ${quote(f.task || "")}; config = ${quote(f.config ? path.join(f.path, f.config) : "")} }`).join(", ")})) {
  if ($f.task) {
    $t = @(Get-ScheduledTask -TaskName $f.task -ErrorAction SilentlyContinue) | Select-Object -First 1
    if ($t) {
      $out[$f.id] = @{ task = $f.task; state = [string]$t.State }
      if ($t.State -eq 'Running') { Stop-ScheduledTask -TaskName $f.task -TaskPath $t.TaskPath }
      if ($t.State -ne 'Disabled') { $null = Disable-ScheduledTask -TaskName $f.task -TaskPath $t.TaskPath }
      # its cloudflared, which can outlive the task's own PowerShell
      if ($f.config) { Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" | Where-Object { $_.CommandLine -like ('*' + $f.config + '*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } }
      Write-Output "  turned off: $($f.task)"
      continue
    }
  }
  if ($f.service) {
    $s = Get-CimInstance Win32_Service -Filter "Name='$($f.service)'" -ErrorAction SilentlyContinue
    if ($s) {
      $out[$f.id] = @{ service = $f.service; status = [string]$s.State; startMode = [string]$s.StartMode }
      Set-Service -Name $f.service -StartupType Disabled
      if ($s.State -eq 'Running') { Stop-Service -Name $f.service -Force }
      Write-Output "  turned off: $($f.service)"
    }
  }
}
$__result = $out`);
      setMove({ before: { ...(move.before || {}), services: res || {} } });
      note("The tunnels are off here: the addresses point to the new VPS now.", "ok");
      rmQuiet(move.kit?.file);
      rmQuiet(move.bundle?.file);
      // Last, this VPS Manager turns itself off (its task too): left on, a subscription payment or a button here could
      // start a bot on this VPS again while it runs on the new one
      const panelTask = m.move?.panel?.task;
      const off = panelTask && await psJob(j, `$t = @(Get-ScheduledTask -TaskName ${quote(panelTask)} -ErrorAction SilentlyContinue) | Select-Object -First 1
$found = [bool]$t
if ($t) {
  if ($t.State -ne 'Disabled') { $null = Disable-ScheduledTask -TaskName $t.TaskName -TaskPath $t.TaskPath }
  Write-Output "  turned off: ${panelTask} (this VPS Manager)"
  # its keep-running loop (run-panel.ps1 runs this server through cmd), so it doesn't start it again
  $cmd = Get-CimInstance Win32_Process -Filter "ProcessId=${process.ppid}" -ErrorAction SilentlyContinue
  $loop = if ($cmd) { Get-CimInstance Win32_Process -Filter ("ProcessId=" + $cmd.ParentProcessId) -ErrorAction SilentlyContinue }
  if ($loop -and $loop.CommandLine -like '*run-panel.ps1*') { Stop-Process -Id $loop.ProcessId -Force; Write-Output '  stopped its keep-running loop' }
}
$__result = $found`);
      if (off) {
        note("This VPS Manager has turned itself off. The new VPS runs everything now.", "ok");
        setTimeout(() => process.exit(0), 3000);
      }
      return res;
    });
    return job;
  }
}
