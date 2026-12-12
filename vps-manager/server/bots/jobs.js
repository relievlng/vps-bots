// Jobs: start / stop / restart / update runs, one at a time per bot, with their output kept for the panel.
import fs from "node:fs";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { botEnv, stripAnsi } from "./util.js";

const MAX_LINES = 3000;
const KEEP_JOBS = 150;

/** Emits "start" (job), "line" (job, line) and "finish" (job), which the live console follows. */
export class Jobs extends EventEmitter {
  constructor({ file, onFinish }) {
    super();
    this.file = file;
    this.onFinish = onFinish;
    this.jobs = new Map();
    this.load();
  }

  load() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, "utf8"));
      for (const j of saved) {
        // A job that was running when the agent stopped never finished here
        if (j.status === "running" || j.status === "queued") {
          j.status = "failed";
          j.error = "the agent restarted while this was running";
          j.finishedAt = j.finishedAt || Date.now();
        }
        this.jobs.set(j.id, j);
      }
    } catch { /* first run */ }
  }

  save() {
    const list = [...this.jobs.values()].slice(-KEEP_JOBS).map((j) => ({ ...j, output: j.output.slice(-500) }));
    try {
      fs.writeFileSync(this.file, JSON.stringify(list));
    } catch (e) {
      console.error("could not save jobs:", e.message);
    }
  }

  running(botId) {
    for (const j of this.jobs.values()) if (j.botId === botId && (j.status === "running" || j.status === "queued")) return j;
    return null;
  }

  get(id) {
    return this.jobs.get(id) || null;
  }

  list({ botId, limit = 30 } = {}) {
    const all = [...this.jobs.values()].filter((j) => !botId || j.botId === botId);
    return all.slice(-limit).reverse().map(summary);
  }

  /** Runs fn(job) in the background. fn uses job.log(line); its return value becomes job.result. */
  start(botId, action, meta, fn) {
    const busy = this.running(botId);
    if (busy) {
      const err = new Error(`"${busy.action}" is still running for this bot`);
      err.status = 409;
      throw err;
    }
    const job = {
      id: crypto.randomUUID(),
      botId,
      action,
      meta: meta || {},
      status: "running",
      startedAt: Date.now(),
      finishedAt: null,
      output: [],
      result: null,
      error: null,
    };
    job.log = (text) => {
      for (const line of stripAnsi(String(text)).split(/\r?\n/)) {
        if (job.output.length >= MAX_LINES) job.output.splice(0, 500, "… (earlier output trimmed)");
        job.output.push(line);
        this.emit("line", job, line);
      }
    };
    this.jobs.set(job.id, job);
    while (this.jobs.size > KEEP_JOBS) this.jobs.delete(this.jobs.keys().next().value);
    this.emit("start", job);

    Promise.resolve()
      .then(() => fn(job))
      .then((result) => {
        job.result = result ?? null;
        job.status = "success";
      })
      .catch((e) => {
        job.status = "failed";
        job.error = e.message || String(e);
        job.log(`ERROR: ${job.error}`);
      })
      .finally(() => {
        job.finishedAt = Date.now();
        this.save();
        this.emit("finish", job);
        this.onFinish?.(job);
      });
    return job;
  }
}

export function summary(j) {
  return {
    id: j.id, botId: j.botId, action: j.action, status: j.status, meta: j.meta,
    startedAt: j.startedAt, finishedAt: j.finishedAt, error: j.error, result: j.result,
  };
}

export function detail(j, since = 0) {
  return { ...summary(j), outputFrom: since, output: j.output.slice(since), outputLength: j.output.length };
}

const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * Runs a PowerShell snippet in the bot's folder with scripts/helpers.ps1 loaded, sending its output to the job.
 * Finishes on the process' exit, not on its pipes closing: bots started with Start-Process can inherit the pipes and
 * keep them open for as long as they run.
 */
export function runPowerShell(job, { script, cwd, helpers, timeoutMs = 180_000, env }) {
  const full = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    `. ${quote(helpers)}`,
    cwd ? `Set-Location -LiteralPath ${quote(cwd)}` : "",
    "try {",
    script,
    "} catch {",
    "  Write-Output (\"ERROR: \" + $_.Exception.Message)",
    "  exit 1",
    "}",
    "exit 0",
  ].join("\n");
  const encoded = Buffer.from(full, "utf16le").toString("base64");
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.POWERSHELL || "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { cwd: cwd || undefined, windowsHide: true, env: env || botEnv() });
    let partial = { out: "", err: "" };
    const pump = (which) => (chunk) => {
      const text = partial[which] + chunk.toString("utf8");
      const lines = text.split(/\r?\n/);
      partial[which] = lines.pop();
      for (const l of lines) job.log(l);
    };
    child.stdout.on("data", pump("out"));
    child.stderr.on("data", pump("err"));
    const timer = setTimeout(() => {
      job.log(`Timed out after ${Math.round(timeoutMs / 1000)} s, stopping it.`);
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      // give buffered output a moment, then let go of pipes a started bot may still hold
      setTimeout(() => {
        for (const w of ["out", "err"]) if (partial[w]) job.log(partial[w]);
        child.stdout.destroy();
        child.stderr.destroy();
        if (code === 0) resolve(code);
        else reject(new Error(`exited with code ${code}`));
      }, 300);
    });
  });
}

export { quote };
