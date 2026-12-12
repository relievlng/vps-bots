// Bot Control panel, running on the VPS: loads .env, opens the database, starts bot control and the website, and runs
// the 5-minute checks. It listens on 127.0.0.1 only; the Cloudflare Tunnel serves it at PUBLIC_URL with HTTPS.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import type { Env } from "./env";
import { VERSION } from "./env";
import { createApp } from "./app";
import { Database } from "./lib/db";
import { setControl, type Control } from "./lib/agent";
import { finishJob } from "./lib/jobs";
import { runCron } from "./cron";
import { initNovel } from "./lib/novel";
import { OLD_BASE } from "./env";
import { enforceBilling } from "./lib/billing";
// @ts-ignore plain JavaScript module
import { createControl } from "./bots/control.js";
// @ts-ignore plain JavaScript module
import { loadEnv } from "./bots/util.js";

// build/server.mjs -> the control-panel folder
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(ROOT);
loadEnv(path.join(ROOT, ".env"));

const PORT = Number(process.env.PORT || 8095);
const HOST = process.env.HOST || "127.0.0.1";
const DATA = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, "data");

if (!fs.existsSync(path.join(ROOT, "dist", "index.html"))) {
  console.error("dist/ is missing: run npm run build first.");
  process.exit(1);
}

const db = new Database(path.join(DATA, "panel.db"));
db.migrate(path.join(ROOT, "migrations"));

const env = {
  ...process.env,
  DB: db,
  PUBLIC_URL: (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, ""),
} as unknown as Env;

// Novel's .env: its owner / staff lists and season. (Novel's login is no longer shared with the panel.)
const NOVEL_DIR = path.resolve(process.env.NOVEL_DIR || path.join(ROOT, "..", "Bot"));
process.env.NOVEL_DIR = NOVEL_DIR;
initNovel(NOVEL_DIR);
const publicUrl = new URL(env.PUBLIC_URL);

const control: Control = createControl({
  root: ROOT,
  configFile: process.env.BOTS_CONFIG || path.join(ROOT, "bots.json"),
  dataDir: DATA,
  // a start / stop / update / command finished: save it to the history (and alert if it failed)
  onFinish: (job: any) => finishJob(env, job).catch((e) => console.error("saving job:", e)),
});
setControl(control);

const app = createApp();
// On the old addresses only these keep answering, because other programs call them: bots' license checks (API key)
// and GitHub's push webhooks (signed). Everything else there, the website and its logins included, has moved.
const KEEP_ON_OLD = /^\/api\/(v1\/|github\/webhook$)/;
const ctx = {
  waitUntil: (p: Promise<unknown>) => { Promise.resolve(p).catch((e) => console.error(e)); },
  passThroughOnException: () => {},
  props: {},
};

serve({
  hostname: HOST,
  port: PORT,
  fetch: (req: Request) => {
    // Cloudflare speaks HTTPS to the browser and plain HTTP to us through the tunnel: use the browser's address,
    // so secure cookies and the same-site check work.
    const url = new URL(req.url);
    let changed = false;
    const https = req.headers.get("x-forwarded-proto") === "https" || /"scheme":"https"/.test(req.headers.get("cf-visitor") || "");
    if (https && url.protocol === "http:") {
      url.protocol = "https:";
      url.port = "";
      changed = true;
    }
    // The panel lives at the root of PUBLIC_URL (winksleftnut.men). The VPS itself (127.0.0.1) can reach it directly.
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && !req.headers.has("cf-connecting-ip");
    // Only the https address counts as home. A plain-http visit to it is sent on to https below: Discord accepts
    // only the https login address, and the session cookie needs https.
    const home = (url.host === publicUrl.host && url.protocol === publicUrl.protocol) || local;
    // Old links: panel.logicoce.com/control/…, control.logicoce.com/…, www., or /control/… on the new address
    const old = url.pathname === OLD_BASE || url.pathname.startsWith(OLD_BASE + "/");
    const path = old ? url.pathname.slice(OLD_BASE.length) || "/" : url.pathname;
    if (!home || old) {
      if (KEEP_ON_OLD.test(path)) {
        // keeps working where it was set up (served below, without the old prefix)
      } else if (req.method === "GET" || req.method === "HEAD") {
        return Response.redirect((home ? url.origin : env.PUBLIC_URL) + path + url.search, 301);
      } else {
        return Response.json({ error: `Bot Control has moved to ${env.PUBLIC_URL} (it's now called VPS Manager)` }, { status: 410 });
      }
    }
    if (path !== url.pathname) {
      url.pathname = path;
      changed = true;
    }
    if (changed) {
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      req = new Request(url, { method: req.method, headers: req.headers, body: hasBody ? req.body : undefined, signal: req.signal, ...(hasBody ? { duplex: "half" } : {}) } as RequestInit);
    }
    return app.fetch(req, env, ctx as any);
  },
}, (info) => {
  console.log(`Bot Control ${VERSION} on http://${HOST}:${info.port} (public address ${env.PUBLIC_URL})`);
  if (!env.DISCORD_CLIENT_SECRET) console.log("DISCORD_CLIENT_SECRET isn't set in .env: nobody can log in with Discord.");
  if (!env.OWNER_IDS) console.log("OWNER_IDS isn't set in .env: add your Discord user ID so you can log in.");
});

// Health checks, alerts, subscription expiry and clean-up: every 5 minutes, on the 5-minute mark
function scheduleCron() {
  const wait = 300_000 - (Date.now() % 300_000) + 5_000;
  setTimeout(async () => {
    try {
      await runCron(env);
    } catch (e) {
      console.error("5-minute checks:", e);
    }
    scheduleCron();
  }, wait);
}
scheduleCron();

// Bots paid for by a subscription: turn them off when it isn't paid, back on when it is
setTimeout(() => enforceBilling(env), 20_000);
setInterval(() => enforceBilling(env), 60_000);

process.on("unhandledRejection", (e) => console.error("unhandled:", e));
