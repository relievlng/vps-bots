// Live console: follows a bot's log files and the panel's own actions on it, and streams new lines to everyone watching
// as Server-Sent Events. One follower per bot is shared by all its viewers and stops when the last one leaves.
import fs from "node:fs";
import path from "node:path";
import { HttpError, resolveIn, stripAnsi } from "./util.js";

const POLL_MS = 400;
const STATE_MS = 4000;
const PING_MS = 15_000;
const PARTIAL_LINE_MS = 1500; // a line with no newline yet (a prompt, a progress bar) is shown after this long
const MAX_READ = 256 * 1024; // per file per poll; more than this at once is skipped
const BACKLOG_LINES = 400;
const MAX_VIEWERS_PER_BOT = 10;
const MAX_VIEWERS = 40;

function detectEncoding(fd, size) {
  const len = Math.min(size, 4096);
  if (len < 2) return { enc: "utf8", bom: 0 };
  const head = Buffer.alloc(len);
  fs.readSync(fd, head, 0, len, 0);
  if (head[0] === 0xff && head[1] === 0xfe) return { enc: "utf16le", bom: 2 };
  if (len >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return { enc: "utf8", bom: 3 };
  let zeros = 0;
  for (let i = 1; i < len; i += 2) if (head[i] === 0) zeros++;
  return { enc: len > 20 && zeros > len / 4 ? "utf16le" : "utf8", bom: 0 };
}

function toLines(text) {
  return text.split("\n").map((line) => {
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.includes("\r")) line = line.slice(line.lastIndexOf("\r") + 1); // progress bars redraw with \r
    return stripAnsi(line).replace(/^﻿/, "");
  });
}

function lastNewline16(buf, n) {
  for (let i = (n - 2) & ~1; i >= 0; i -= 2) if (buf[i] === 0x0a && buf[i + 1] === 0) return i;
  return -1;
}

/** The last `count` lines of a file. */
export function tailLines(full, count) {
  const fd = fs.openSync(full, "r");
  try {
    const size = fs.fstatSync(fd).size;
    if (!size) return [];
    const { enc, bom } = detectEncoding(fd, size);
    let start = Math.max(bom, size - MAX_READ);
    if (enc === "utf16le" && (start - bom) % 2) start++;
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    let lines = toLines(buf.toString(enc));
    if (start > bom) lines = lines.slice(1); // first line is probably cut
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-count);
  } finally {
    fs.closeSync(fd);
  }
}

/** Follows one file from wherever it ends when start() is called. */
class FileFollower {
  constructor(name, full) {
    this.name = name;
    this.full = full;
    this.offset = 0;
    this.enc = null;
    this.bom = 0;
    this.waitingSince = 0;
  }

  start() {
    try {
      this.offset = fs.statSync(this.full).size;
    } catch {
      this.offset = 0;
    }
  }

  /** Lines written since the last call. */
  poll(now) {
    let size;
    try {
      size = fs.statSync(this.full).size;
    } catch {
      this.offset = 0; // missing: follow it from the start once it appears
      this.enc = null;
      return [];
    }
    const out = [];
    if (size < this.offset) { // truncated or replaced
      this.offset = 0;
      this.enc = null;
      out.push("… (log file restarted)");
    }
    if (size === this.offset) return out;
    const fd = fs.openSync(this.full, "r");
    try {
      if (!this.enc) {
        const d = detectEncoding(fd, size);
        this.enc = d.enc;
        this.bom = d.bom;
      }
      let start = Math.max(this.offset, this.bom);
      if (size - start > MAX_READ) {
        out.push(`… (skipped ${Math.round((size - start - MAX_READ) / 1024)} KB of output)`);
        start = size - MAX_READ;
      }
      if (this.enc === "utf16le" && (start - this.bom) % 2) start++;
      const len = size - start;
      if (len <= 0) return out;
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, start);
      const wide = this.enc === "utf16le";
      const nl = wide ? lastNewline16(buf, n) : buf.lastIndexOf(0x0a, n - 1);
      let use;
      if (nl >= 0) {
        use = nl + (wide ? 2 : 1);
      } else {
        // no complete line yet: wait a moment in case the rest is coming
        if (!this.waitingSince) this.waitingSince = now;
        if (now - this.waitingSince < PARTIAL_LINE_MS && n < MAX_READ) return out;
        use = wide ? n & ~1 : n;
      }
      this.waitingSince = use < n ? now : 0;
      this.offset = start + use;
      let text = buf.subarray(0, use).toString(this.enc);
      if (text.endsWith("\n")) text = text.slice(0, -1);
      out.push(...toLines(text));
      return out;
    } finally {
      fs.closeSync(fd);
    }
  }
}

/** The files a bot's console follows: "console" in bots.json, or all its logs. Labels are the file names. */
export function consoleFiles(bot) {
  const list = bot.console || bot.logs || [];
  const seen = new Map();
  return list.map((p) => {
    let name = path.basename(p);
    const n = (seen.get(name) || 0) + 1;
    seen.set(name, n);
    if (n > 1) name = `${name} (${n})`;
    return { name, full: resolveIn(bot.path, p) };
  });
}

class BotConsole {
  constructor(hub, bot) {
    this.hub = hub;
    this.bot = bot;
    this.viewers = new Set();
    this.files = consoleFiles(bot).map((f) => new FileFollower(f.name, f.full));
    this.queue = [];
    this.flushTimer = null;
    this.lastState = "";
    this.lastStateAt = 0;
  }

  open() {
    for (const f of this.files) f.start();
    this.pollTimer = setInterval(() => this.poll(), POLL_MS);
    this.stateTimer = setInterval(() => this.sendState(), STATE_MS);
    this.pingTimer = setInterval(() => this.write(": ping\n\n"), PING_MS);
  }

  close() {
    clearInterval(this.pollTimer);
    clearInterval(this.stateTimer);
    clearInterval(this.pingTimer);
    clearTimeout(this.flushTimer);
    this.hub.consoles.delete(this.bot.id);
  }

  write(text) {
    for (const v of this.viewers) v.write(text);
  }

  send(event, data) {
    this.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  push(lines) {
    this.queue.push(...lines);
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 80);
  }

  flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (this.queue.length) this.send("lines", this.queue.splice(0));
  }

  poll() {
    const now = Date.now();
    for (const f of this.files) {
      try {
        const lines = f.poll(now);
        if (lines.length) this.push(lines.map((t) => ({ s: f.name, t })));
      } catch { /* locked or vanished: try again next time */ }
    }
  }

  async sendState(force = false) {
    try {
      const st = await this.hub.state(this.bot);
      const key = JSON.stringify([st.state, st.components.map((c) => [c.running, c.pids.join()]), Math.round(st.memory / 2 ** 20), Math.round(st.cpu), st.job?.id]);
      if (force || key !== this.lastState || Date.now() - this.lastStateAt > 15_000) {
        this.lastState = key;
        this.lastStateAt = Date.now();
        this.send("state", st);
      }
    } catch { /* process snapshot failed: next time */ }
  }

  backlog() {
    const per = Math.max(80, Math.ceil(BACKLOG_LINES / Math.max(1, this.files.length)));
    const parts = [];
    for (const f of this.files) {
      try {
        const modified = fs.statSync(f.full).mtimeMs;
        parts.push({ name: f.name, modified, lines: tailLines(f.full, per) });
      } catch { /* missing */ }
    }
    parts.sort((a, b) => a.modified - b.modified); // the file written to most recently ends up last
    const lines = parts.flatMap((p) => p.lines.map((t) => ({ s: p.name, t })));
    const job = this.hub.jobs.running(this.bot.id);
    if (job) lines.push(...job.output.slice(-150).map((t) => ({ s: "panel", t })));
    return lines.slice(-BACKLOG_LINES * 2);
  }
}

export class ConsoleHub {
  /** jobs: the Jobs instance; state(bot): the bot's live state; hello(bot): what the panel needs to know first. */
  constructor({ jobs, state, hello }) {
    this.jobs = jobs;
    this.state = state;
    this.hello = hello;
    this.consoles = new Map();
    jobs.on("line", (job, line) => this.consoles.get(job.botId)?.push([{ s: "panel", t: line }]));
    jobs.on("start", (job) => this.consoles.get(job.botId)?.send("job", jobEvent(job)));
    jobs.on("finish", (job) => {
      const c = this.consoles.get(job.botId);
      if (!c) return;
      c.flush();
      c.send("job", jobEvent(job));
      c.sendState(true);
    });
  }

  viewerCount() {
    let n = 0;
    for (const c of this.consoles.values()) n += c.viewers.size;
    return n;
  }

  /** A ReadableStream of Server-Sent Events for this bot's console; it ends when the viewer disconnects. */
  stream(bot) {
    if (this.viewerCount() >= MAX_VIEWERS) throw new HttpError(429, "too many consoles are open right now");
    let c = this.consoles.get(bot.id);
    if (c && c.viewers.size >= MAX_VIEWERS_PER_BOT) throw new HttpError(429, "too many people are watching this console");
    if (!c) {
      c = new BotConsole(this, bot);
      this.consoles.set(bot.id, c);
      c.open();
    }
    const encoder = new TextEncoder();
    let viewer = null;
    const leave = () => {
      if (!viewer || !c.viewers.delete(viewer)) return;
      if (!c.viewers.size) c.close();
    };
    return new ReadableStream({
      start: (controller) => {
        viewer = {
          write: (text) => {
            try {
              controller.enqueue(encoder.encode(text));
            } catch {
              leave(); // the viewer is gone
            }
          },
        };
        const one = (event, data) => viewer.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        viewer.write("retry: 3000\n\n");
        one("hello", { ...this.hello(bot), sources: [...c.files.map((f) => f.name), "panel"] });
        one("backlog", c.backlog());
        c.viewers.add(viewer);
        this.state(bot).then((st) => one("state", st)).catch(() => {});
      },
      cancel: leave,
    });
  }
}

function jobEvent(job) {
  return {
    id: job.id, action: job.action, status: job.status, user: job.meta?.user || null, command: job.meta?.command || null,
    trigger: job.meta?.trigger || null, startedAt: job.startedAt, finishedAt: job.finishedAt, error: job.error,
  };
}
