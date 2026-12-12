// Git for the bot folders: what's checked out, what's waiting on GitHub, and linking a folder to a repo.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { botEnv } from "./util.js";

let gitExe = null;

export function findGit() {
  if (gitExe && fs.existsSync(gitExe)) return gitExe;
  const candidates = [
    process.env.GIT_EXE,
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "cmd", "git.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Git", "cmd", "git.exe"),
  ].filter(Boolean);
  // GitHub Desktop ships git in a folder named after its version (app-3.4.9): take the newest one
  const desktop = path.join(process.env.LOCALAPPDATA || "", "GitHubDesktop");
  if (fs.existsSync(desktop)) {
    const apps = fs.readdirSync(desktop).filter((d) => d.startsWith("app-")).sort().reverse();
    for (const a of apps) candidates.push(path.join(desktop, a, "resources", "app", "git", "cmd", "git.exe"));
  }
  for (const c of candidates) if (fs.existsSync(c)) return (gitExe = c);
  return (gitExe = "git"); // fall back to PATH
}

/**
 * Environment for every git call: never prompt for a login, accept folders owned by another Windows user (the agent
 * may run as SYSTEM), and when GITHUB_TOKEN is set use it for github.com so private repos can be fetched.
 */
export function gitEnv() {
  const env = botEnv({ GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" });
  const extra = [["safe.directory", "*"]];
  if (process.env.GITHUB_TOKEN) {
    const basic = Buffer.from(`x-access-token:${process.env.GITHUB_TOKEN}`).toString("base64");
    extra.push(["http.https://github.com/.extraheader", `AUTHORIZATION: basic ${basic}`]);
  }
  env.GIT_CONFIG_COUNT = String(extra.length);
  extra.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return env;
}

export function git(cwd, args, { timeout = 60_000 } = {}) {
  return new Promise((resolve) => {
    execFile(findGit(), args, { cwd, env: gitEnv(), windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, out: String(stdout).trim(), err: String(stderr).trim() });
      });
  });
}

export function repoSlug(url) {
  if (!url) return null;
  const m = url.match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** Strips any credentials from a remote URL before it's shown anywhere. */
export function safeUrl(url) {
  return url ? url.replace(/\/\/[^@/]+@/, "//") : url;
}

const SEP = "\x1f";
const FORMAT = ["%H", "%h", "%s", "%an", "%ct"].join(SEP);
function parseCommits(out) {
  return out ? out.split("\n").filter(Boolean).map((line) => {
    const [hash, short, subject, author, ts] = line.split(SEP);
    return { hash, short, subject, author, date: Number(ts) * 1000 };
  }) : [];
}

export function gitDir(bot) {
  return bot.git?.path || bot.path;
}

const infoCache = new Map(); // bot id -> { at, info }
const fetchedAt = new Map(); // bot id -> ms

export function forgetInfo(botId) {
  infoCache.delete(botId);
}

/** What's checked out, without talking to GitHub. Cached 90 s (git status on a big repo isn't free); updates, fetches and links clear it. */
export async function info(bot) {
  const hit = infoCache.get(bot.id);
  if (hit && Date.now() - hit.at < 90_000) return hit.info;
  const dir = gitDir(bot);
  let result;
  if (!fs.existsSync(path.join(dir, ".git"))) {
    result = { isRepo: false, branch: null, wantBranch: bot.git?.branch || "main" };
  } else {
    const [branch, head, remote, status] = await Promise.all([
      git(dir, ["symbolic-ref", "--short", "-q", "HEAD"]),
      git(dir, ["log", "-1", `--format=${FORMAT}`]),
      git(dir, ["remote", "get-url", "origin"]),
      git(dir, ["status", "--porcelain", "--untracked-files=no"]),
    ]);
    const want = bot.git?.branch || branch.out || "main";
    const counts = await git(dir, ["rev-list", "--left-right", "--count", `HEAD...origin/${want}`]);
    const [ahead, behind] = counts.code === 0 ? counts.out.split(/\s+/).map(Number) : [null, null];
    const remoteUrl = remote.code === 0 ? safeUrl(remote.out) : null;
    result = {
      isRepo: true,
      branch: branch.out || null,
      wantBranch: want,
      commit: parseCommits(head.out)[0] || null,
      remote: remoteUrl,
      repo: repoSlug(remoteUrl),
      dirty: status.out ? status.out.split("\n").length : 0,
      ahead, behind,
      fetchedAt: fetchedAt.get(bot.id) || null,
    };
  }
  infoCache.set(bot.id, { at: Date.now(), info: result });
  return result;
}

export async function fetch(bot) {
  const dir = gitDir(bot);
  const i = await info(bot);
  if (!i.isRepo || !i.remote) return { ok: false, error: i.isRepo ? "no remote named origin" : "not a git repo" };
  const res = await git(dir, ["fetch", "--quiet", "origin", i.wantBranch], { timeout: 120_000 });
  forgetInfo(bot.id);
  if (res.code !== 0) return { ok: false, error: res.err || res.out || "git fetch failed" };
  fetchedAt.set(bot.id, Date.now());
  return { ok: true };
}

/** Recent commits on the server copy and the ones waiting on GitHub. */
export async function commits(bot, { doFetch = false } = {}) {
  let fetchError = null;
  if (doFetch) {
    const f = await fetch(bot);
    if (!f.ok) fetchError = f.error;
  }
  const i = await info(bot);
  if (!i.isRepo) return { info: i, history: [], incoming: [], fetchError };
  const dir = gitDir(bot);
  const [history, incoming, changes] = await Promise.all([
    git(dir, ["log", "-n", "25", `--format=${FORMAT}`]),
    git(dir, ["log", "-n", "50", `--format=${FORMAT}`, `HEAD..origin/${i.wantBranch}`]),
    git(dir, ["status", "--porcelain", "--untracked-files=no"]),
  ]);
  return {
    info: i,
    history: parseCommits(history.out),
    incoming: incoming.code === 0 ? parseCommits(incoming.out) : [],
    localChanges: changes.out ? changes.out.split("\n").slice(0, 50) : [],
    fetchError,
  };
}

/**
 * Points a bot folder at a GitHub repo. A git folder gets its origin changed. A plain folder becomes a git repo
 * whose HEAD is the GitHub branch, with every file on disk left exactly as it is: files that differ from GitHub
 * show up as local changes, and nothing is overwritten until an update (or a forced update) is run.
 */
export async function link(bot, url, branch, log) {
  const dir = gitDir(bot);
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+?(\.git)?$/i.test(url)) throw new Error("use an https://github.com/owner/repo URL");
  const step = async (args, timeout) => {
    log(`> git ${args.join(" ")}`);
    const r = await git(dir, args, { timeout });
    if (r.out) log(r.out);
    if (r.err) log(r.err);
    if (r.code !== 0) throw new Error(r.err || r.out || `git ${args[0]} failed`);
    return r;
  };
  const isRepo = fs.existsSync(path.join(dir, ".git"));
  if (isRepo) {
    const has = await git(dir, ["remote", "get-url", "origin"]);
    await step(has.code === 0 ? ["remote", "set-url", "origin", url] : ["remote", "add", "origin", url]);
    await step(["fetch", "origin", branch], 300_000);
  } else {
    await step(["init", "-b", branch]);
    await step(["remote", "add", "origin", url]);
    await step(["fetch", "origin", branch], 300_000);
    // --mixed: move HEAD and the index to GitHub's branch, never touch the files
    await step(["reset", "--mixed", `origin/${branch}`]);
    await step(["branch", "--set-upstream-to", `origin/${branch}`]);
  }
  forgetInfo(bot.id);
  fetchedAt.set(bot.id, Date.now());
  return info(bot);
}
