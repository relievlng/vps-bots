// Bot control: status, start / stop / restart, logs, git updates, console commands and Novel subscriptions for the bots
// in bots.json. The website's API calls it directly (server/lib/agent.ts). It can only run the actions written in
// bots.json and the console commands in commands.js: nothing typed in the panel becomes a shell command.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { HttpError, resolveIn, decodeText, stripAnsi, botEnv, readEnvSetting, tokenBotId } from "./util.js";
import { snapshot, botState, initProcSnap, partKey } from "./proc.js";
import * as gitlib from "./git.js";
import { Jobs, runPowerShell, detail, summary, quote } from "./jobs.js";
import { system } from "./system.js";
import { ConsoleHub } from "./console.js";
import { commandsFor, parseCommand } from "./commands.js";
import { registerDeploy } from "./deploy.js";

export const CONTROL_VERSION = "2.0.0";

/**
 * root: the control-panel folder. configFile: bots.json. dataDir: where jobs.json goes.
 * onFinish(job): called when an action finishes (the API saves it to the history).
 */
export function createControl({ root, configFile, dataDir, onFinish }) {
  const SCRIPTS = path.join(root, "server", "scripts");
  const HELPERS = path.join(SCRIPTS, "helpers.ps1");
  const UPDATE_PS1 = path.join(SCRIPTS, "update.ps1");
  const NOVEL_BRIDGE = path.join(SCRIPTS, "novel_subs.py");

  // ---- config -------------------------------------------------------------------------------------------------------
  let bots = [];
  let configMtime = 0;
  function loadConfig() {
    const stat = fs.statSync(configFile);
    if (stat.mtimeMs === configMtime) return;
    const data = JSON.parse(fs.readFileSync(configFile, "utf8"));
    const list = Array.isArray(data) ? data : data.bots;
    const ids = new Set();
    for (const b of list) {
      if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(b.id || "")) throw new Error(`bad bot id "${b.id}" (use a-z, 0-9 and -)`);
      if (ids.has(b.id)) throw new Error(`duplicate bot id "${b.id}"`);
      ids.add(b.id);
    }
    bots = list;
    configMtime = stat.mtimeMs;
    console.log(`loaded ${bots.length} bot(s) from ${configFile}`);
  }
  loadConfig();

  function reload() {
    try { loadConfig(); } catch (e) { console.error("bots.json:", e.message); } // keep the last good config
  }

  function getBot(id) {
    reload();
    const bot = bots.find((b) => b.id === id);
    if (!bot) throw new HttpError(404, "no such bot");
    return bot;
  }

  // ---- jobs ---------------------------------------------------------------------------------------------------------
  fs.mkdirSync(dataDir, { recursive: true });
  initProcSnap({ source: path.join(SCRIPTS, "ProcSnap.cs"), dataDir });
  const jobs = new Jobs({ file: path.join(dataDir, "jobs.json"), onFinish });

  function actionsOf(bot) {
    const list = Object.keys(bot.actions || {}).filter((a) => ["start", "stop", "restart"].includes(a));
    if (bot.git) list.push("update");
    return list;
  }

  async function runAction(bot, action, job, opts = {}) {
    if (action === "update") return runUpdate(bot, job, opts);
    const script = bot.actions?.[action];
    if (!script) throw new Error(`${bot.name} has no "${action}" action in bots.json`);
    job.log(`${action[0].toUpperCase()}${action.slice(1)}ing ${bot.name} ...`);
    await runPowerShell(job, { script, cwd: bot.path, helpers: HELPERS, timeoutMs: (bot.timeouts?.[action] || 180) * 1000 });
    const st = await settle(bot, action === "stop" ? "stopped" : "running", action === "stop" ? 8000 : 20_000);
    job.log(`Now: ${st.state}${st.components.length > 1 ? ` (${st.components.map((c) => `${c.name}: ${c.running ? "up" : "down"}`).join(", ")})` : ""}`);
    return { state: st.state };
  }

  // One part on its own (bots.json "restart" on that part), e.g. one of the three Void bots: the others keep running
  async function runPart(bot, comp, job) {
    const key = partKey(comp);
    job.log(`Restarting ${comp.name} (${bot.name}) ...`);
    await runPowerShell(job, { script: comp.restart, cwd: bot.path, helpers: HELPERS, timeoutMs: (comp.timeout || 120) * 1000 });
    const deadline = Date.now() + 30_000;
    let part;
    for (;;) {
      part = botState(bot, await snapshot({ maxAge: 0 })).components.find((c) => c.key === key);
      if (part?.running || Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    job.log(`Now: ${comp.name} is ${part?.running ? `running (PID ${part.pids.join(", ")})` : "not running"}`);
    if (!part?.running) throw new Error(`${comp.name} didn't come back up: check its log`);
    return { state: "running", part: comp.name };
  }

  // Checks every half second until the bot is in the state we want (or time runs out), instead of a fixed wait
  async function settle(bot, want, maxMs) {
    const deadline = Date.now() + maxMs;
    let st;
    for (;;) {
      st = botState(bot, await snapshot({ maxAge: 0 }));
      if (st.state === want || Date.now() >= deadline) return st;
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  async function runUpdate(bot, job, { force = false } = {}) {
    const info = await gitlib.info(bot);
    if (!info.isRepo) throw new Error("this folder isn't linked to GitHub yet (GitHub tab, Link repository)");
    const before = botState(bot, await snapshot());
    const args = [
      `-Path ${quote(gitlib.gitDir(bot))}`,
      `-Branch ${quote(info.wantBranch)}`,
      `-WorkDir ${quote(bot.path)}`,
      `-Git ${quote(gitlib.findGit())}`,
    ];
    if (bot.afterUpdate) args.push(`-AfterUpdateB64 '${Buffer.from(bot.afterUpdate, "utf8").toString("base64")}'`);
    if (force) args.push("-Force");
    job.log(`Updating ${bot.name} from ${info.repo || info.remote} (${info.wantBranch})${force ? ", forced" : ""} ...`);
    await runPowerShell(job, {
      script: `& ${quote(UPDATE_PS1)} ${args.join(" ")}`,
      cwd: bot.path, helpers: HELPERS, timeoutMs: (bot.timeouts?.update || 900) * 1000, env: gitlib.gitEnv(),
    });
    gitlib.forgetInfo(bot.id);
    const line = [...job.output].reverse().find((l) => l.startsWith("@@RESULT@@"));
    const result = line ? JSON.parse(line.slice("@@RESULT@@".length)) : { updated: false };
    job.output = job.output.filter((l) => !l.startsWith("@@RESULT@@"));
    result.files = [].concat(result.files || []);
    if (result.updated && bot.restartAfterUpdate !== false && bot.actions?.restart) {
      if (before.state === "running" || before.state === "partial") {
        job.log("Restarting so the new code runs ...");
        await runPowerShell(job, { script: bot.actions.restart, cwd: bot.path, helpers: HELPERS, timeoutMs: 180_000 });
        result.restarted = true;
      } else {
        job.log(`${bot.name} was ${before.state}, so it wasn't started.`);
      }
    }
    return result;
  }

  // ---- payment mode -------------------------------------------------------------------------------------------------
  // bots.json "payment": { "file": "data\\payment-mode.json", "notice": "<text>" }. The bot watches that file: with
  // { "on": true } it stays online, but every panel, card and reply says the payment was not received and its logs
  // stop; with { "on": false } it runs normally (it restarts by itself when the file changes).
  function paymentFile(bot) {
    return bot.payment?.file ? resolveIn(bot.path, bot.payment.file) : null;
  }

  function readPayment(file) {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  }

  // payment-progress.json, next to the payment mode file: how far the bot is with swapping every message it ever posted
  // for the notice (payment mode), or with putting them back (after it). null when there's none.
  const PHASES = ["swapping", "swapped", "restoring", "restored"];
  function progressOf(file) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(path.dirname(file), "payment-progress.json"), "utf8"));
      if (!PHASES.includes(j?.phase)) return null;
      const n = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
      const s = (v) => (typeof v === "string" ? v.slice(0, 40) : null);
      return { phase: j.phase, total: n(j.total), done: n(j.done), already: n(j.already), failed: n(j.failed), skipped: n(j.skipped),
        channels: n(j.channels), started: s(j.started), updated: s(j.updated), finished: s(j.finished) };
    } catch {
      return null;
    }
  }

  function paymentOf(bot) {
    const file = paymentFile(bot);
    if (!file) return null;
    const notice = String(bot.payment.notice || "");
    const progress = progressOf(file);
    try {
      const j = readPayment(file);
      return {
        on: j.on === true,
        since: typeof j.since === "string" ? j.since : null,
        by: typeof j.by === "string" ? j.by : null,
        notice: (typeof j.message === "string" && j.message.trim()) || notice,
        progress,
      };
    } catch (e) {
      return { on: false, since: null, by: null, notice, progress, ...(e.code === "ENOENT" ? {} : { error: "the payment mode file can't be read" }) };
    }
  }

  async function setPayment(bot, on, by) {
    const file = paymentFile(bot);
    if (!file) throw new HttpError(400, `${bot.name} has no payment mode in bots.json`);
    let message = bot.payment.notice ? String(bot.payment.notice) : null;
    if (!message) try { message = readPayment(file).message || null; } catch { /* no file yet */ }
    const data = { on, since: new Date().toISOString(), by: String(by || "VPS Manager").slice(0, 100), ...(message ? { message } : {}) };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    for (let i = 0; ; i++) { // swapped in whole, so the bot never reads half a file (retried while something has it open)
      try { fs.renameSync(tmp, file); break; } catch (e) {
        if (i >= 4) { fs.rmSync(tmp, { force: true }); throw e; }
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    return paymentOf(bot);
  }

  // ---- bots ---------------------------------------------------------------------------------------------------------
  async function botSummary(bot, snap, withGit = true) {
    const st = botState(bot, snap);
    const running = jobs.running(bot.id);
    return {
      id: bot.id,
      name: bot.name,
      description: bot.description || "",
      language: bot.language || null,
      kind: bot.kind || "bot",
      path: bot.path,
      links: bot.links || [],
      actions: actionsOf(bot),
      subscriptions: bot.subscriptions?.provider || null,
      payment: paymentOf(bot),
      logs: (bot.logs || []).length,
      ...st,
      git: withGit && bot.git ? await gitlib.info(bot).catch((e) => ({ isRepo: false, error: e.message })) : null,
      job: running ? summary(running) : null,
    };
  }

  function logFiles(bot) {
    return (bot.logs || []).map((p, index) => {
      const full = resolveIn(bot.path, p);
      let size = null, modified = null;
      try {
        const s = fs.statSync(full);
        size = s.size;
        modified = s.mtimeMs;
      } catch { /* missing */ }
      return { index, name: p, path: full, size, modified, exists: size !== null };
    });
  }

  function tail(file, lines, maxBytes = 512 * 1024) {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, maxBytes);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      let all = stripAnsi(decodeText(buf)).split(/\r?\n/);
      if (len < size) all = all.slice(1); // first line is probably cut
      if (all.length && all[all.length - 1] === "") all.pop();
      return { lines: all.slice(-lines), size, truncated: all.length > lines || len < size };
    } finally {
      fs.closeSync(fd);
    }
  }

  function runNovelBridge(bot, request) {
    const python = bot.python || bot.subscriptions?.python || "python";
    return new Promise((resolve, reject) => {
      const child = spawn(python, ["-X", "utf8", NOVEL_BRIDGE], { cwd: bot.path, windowsHide: true, env: botEnv() });
      let out = "", err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      const timer = setTimeout(() => child.kill(), 60_000);
      child.on("error", reject);
      child.on("close", () => {
        clearTimeout(timer);
        const i = out.lastIndexOf("@@RESULT@@");
        if (i < 0) return reject(new Error(`Novel bridge gave no answer: ${(err || out).trim().split("\n").slice(-3).join(" ")}`));
        const res = JSON.parse(out.slice(i + 10).trim());
        if (!res.ok) return reject(new HttpError(400, res.error));
        delete res.ok;
        resolve(res);
      });
      child.stdin.end(JSON.stringify(request));
    });
  }

  // ---- live console -------------------------------------------------------------------------------------------------
  async function liveState(bot) {
    const st = botState(bot, await snapshot());
    const running = jobs.running(bot.id);
    return { ...st, job: running ? summary(running) : null };
  }
  const consoles = new ConsoleHub({
    jobs,
    state: liveState,
    hello: (bot) => ({ bot: { id: bot.id, name: bot.name, language: bot.language || null }, commands: commandsFor(bot) }),
  });

  // ---- background git fetch, so "N commits behind" stays fresh ----------------------------------------------------
  async function fetchAll() {
    for (const bot of bots) {
      if (!bot.git) continue;
      try {
        const i = await gitlib.info(bot);
        if (i.isRepo && i.remote) await gitlib.fetch(bot);
      } catch { /* shown when someone opens the bot */ }
    }
  }
  setTimeout(fetchAll, 10_000).unref();
  setInterval(fetchAll, 5 * 60_000).unref();

  // ---- requests -----------------------------------------------------------------------------------------------------
  const routes = [];
  const route = (method, pattern, handler) => {
    const keys = [];
    const re = new RegExp("^" + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), "([^/]+)")) + "$");
    routes.push({ method, re, keys, handler });
  };

  route("GET", "/v1/health", async () => ({ ok: true, version: CONTROL_VERSION, hostname: os.hostname(), time: Date.now(), bots: bots.length }));

  route("GET", "/v1/overview", async () => {
    reload();
    const snap = await snapshot();
    return { system: system(), bots: await Promise.all(bots.map((b) => botSummary(b, snap))), agent: { version: CONTROL_VERSION } };
  });

  route("GET", "/v1/bots/:id", async ({ id }) => {
    const bot = getBot(id);
    const snap = await snapshot();
    return { bot: { ...(await botSummary(bot, snap)), logFiles: logFiles(bot), jobs: jobs.list({ botId: id, limit: 15 }) } };
  });

  route("POST", "/v1/bots/:id/actions/:action", async ({ id, action }, body) => {
    const bot = getBot(id);
    if (!actionsOf(bot).includes(action)) throw new HttpError(400, `${bot.name} can't ${action}`);
    if (action === "update" && body.force && body.meta?.role !== "owner") throw new HttpError(403, "only owners can force an update");
    const job = jobs.start(bot.id, action, body.meta, (j) => runAction(bot, action, j, { force: !!body.force }));
    return { job: summary(job) };
  });

  route("POST", "/v1/bots/:id/parts/:part/restart", async ({ id, part }, body) => {
    const bot = getBot(id);
    const comp = (bot.components || []).find((c) => partKey(c) === decodeURIComponent(part));
    if (!comp) throw new HttpError(404, `${bot.name} has no part "${part}"`);
    if (!comp.restart) throw new HttpError(400, `${comp.name} can't be restarted on its own`);
    const job = jobs.start(bot.id, "restart-part", { ...body.meta, part: comp.name }, (j) => runPart(bot, comp, j));
    return { job: summary(job) };
  });

  // Bot tokens (the website lets only owners ask). A part's "token": { "file", "key" } in bots.json says which .env
  // setting holds its Discord token. The list never carries a token: one is read from its file only when asked for.
  const tokenParts = (bot) => (bot.components || []).filter((c) => c.token?.file && c.token?.key);

  route("GET", "/v1/bots/:id/tokens", async ({ id }) => {
    const bot = getBot(id);
    return {
      tokens: tokenParts(bot).map((c) => {
        const file = resolveIn(bot.path, c.token.file);
        const value = readEnvSetting(file, c.token.key);
        return { part: partKey(c), name: c.name, set: !!value, botId: tokenBotId(value), file, setting: c.token.key };
      }),
    };
  });

  route("POST", "/v1/bots/:id/tokens/:part", async ({ id, part }) => {
    const bot = getBot(id);
    const comp = tokenParts(bot).find((c) => partKey(c) === decodeURIComponent(part));
    if (!comp) throw new HttpError(404, `${bot.name} has no token for "${part}"`);
    const token = readEnvSetting(resolveIn(bot.path, comp.token.file), comp.token.key);
    if (!token) throw new HttpError(404, `${comp.name} has no token set (${comp.token.key})`);
    return { name: comp.name, token };
  });

  route("POST", "/v1/bots/:id/command", async ({ id }, body) => {
    const bot = getBot(id);
    const text = String(body.command || "").trim().replace(/\s+/g, " ").slice(0, 300);
    const cmd = parseCommand(bot, text, { gitExe: gitlib.findGit(), gitDir: bot.git ? gitlib.gitDir(bot) : null });
    if (cmd.level === "owner" && body.meta?.role !== "owner") throw new HttpError(403, "only owners can install or remove packages");
    const job = jobs.start(bot.id, "command", { ...body.meta, command: text }, async (j) => {
      const args = cmd.args.map(quote).join(", ");
      await runPowerShell(j, {
        script: `Invoke-Native -FilePath ${quote(cmd.program)} -Arguments @(${args}) -OkCodes @(${(cmd.okCodes || [0]).join(", ")})`,
        cwd: cmd.cwd, helpers: HELPERS, timeoutMs: (cmd.timeout || 300) * 1000, env: cmd.git ? gitlib.gitEnv() : undefined,
      });
      if (cmd.git) gitlib.forgetInfo(bot.id);
      return { command: text };
    });
    return { job: summary(job) };
  });

  route("GET", "/v1/bots/:id/logs", async ({ id }, _body, query) => {
    const bot = getBot(id);
    const files = logFiles(bot);
    const index = Math.max(0, Math.min(files.length - 1, Number(query.get("file") || 0)));
    const lines = Math.max(10, Math.min(5000, Number(query.get("lines") || 300)));
    const f = files[index];
    if (!f) return { files, file: null, lines: [] };
    if (!f.exists) return { files, file: f, lines: [], missing: true };
    return { files, file: f, ...tail(f.path, lines) };
  });

  route("GET", "/v1/bots/:id/git", async ({ id }, _body, query) => {
    const bot = getBot(id);
    if (!bot.git) throw new HttpError(400, "git isn't set up for this bot in bots.json");
    return gitlib.commits(bot, { doFetch: query.get("fetch") === "1" });
  });

  route("POST", "/v1/bots/:id/git/link", async ({ id }, body) => {
    const bot = getBot(id);
    if (!bot.git) throw new HttpError(400, "add a \"git\" section for this bot in bots.json first");
    if (jobs.running(bot.id)) throw new HttpError(409, "wait for the running action to finish");
    const branch = String(body.branch || bot.git.branch || "main");
    if (!/^[\w./-]{1,100}$/.test(branch)) throw new HttpError(400, "bad branch name");
    const job = jobs.start(bot.id, "link", body.meta, async (j) => {
      const info = await gitlib.link(bot, String(body.url || ""), branch, (l) => j.log(l));
      j.log(`Linked to ${info.repo} (${branch}). ${info.dirty ? `${info.dirty} file(s) differ from GitHub.` : "Matches GitHub."}`);
      return { repo: info.repo, branch, dirty: info.dirty };
    });
    return { job: summary(job) };
  });

  route("GET", "/v1/jobs", async (_p, _b, query) => ({ jobs: jobs.list({ botId: query.get("bot") || undefined, limit: Number(query.get("limit") || 30) }) }));

  route("GET", "/v1/jobs/:jobId", async ({ jobId }, _b, query) => {
    const job = jobs.get(jobId);
    if (!job) throw new HttpError(404, "no such job (the panel may have restarted)");
    return { job: detail(job, Number(query.get("since") || 0)) };
  });

  route("POST", "/v1/bots/:id/payment", async ({ id }, body) => {
    const bot = getBot(id);
    if (typeof body.on !== "boolean") throw new HttpError(400, "on must be true or false");
    return { payment: await setPayment(bot, body.on, body.by) };
  });

  route("POST", "/v1/bots/:id/subscriptions", async ({ id }, body) => {
    const bot = getBot(id);
    if (bot.subscriptions?.provider !== "novel") throw new HttpError(400, "this bot has no subscription provider");
    const allowed = ["overview", "list", "keys", "log", "grant", "end", "create_keys", "revoke_key"];
    if (!allowed.includes(body.op)) throw new HttpError(400, "unknown operation");
    return runNovelBridge(bot, body);
  });

  // Deploy page: every bot's code in one GitHub repo (save, redeploy, move to a new VPS): deploy.js
  registerDeploy({ route, jobs, runPowerShell, quote, helpers: HELPERS, dataDir, getBots: () => (reload(), bots), runAction, botState, snapshot, gitExe: gitlib.findGit() });

  /** Handles one request, e.g. call("GET", "/v1/bots/novel/logs?file=1"). */
  async function call(method, target, body = {}) {
    const url = new URL(target, "http://control");
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = url.pathname.match(r.re);
      if (!m) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      return r.handler(params, body || {}, url.searchParams);
    }
    throw new HttpError(404, "not found");
  }

  /** A text/event-stream of the bot's console (see console.js). */
  function openConsole(id) {
    return consoles.stream(getBot(id));
  }

  return { call, openConsole, jobs };
}
