// The website: the React app (dist/), the API, Discord login and the webhooks. server/main.ts runs it.
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { serveStatic } from "@hono/node-server/serve-static";
import fs from "node:fs";
import path from "node:path";
import type { AppEnv } from "./env";
import { auth, requireSession } from "./routes/auth";
import { bots } from "./routes/bots";
import { subs } from "./routes/subs";
import { admin } from "./routes/admin";
import { pub } from "./routes/public";
import { deploy } from "./routes/deploy";
import { move } from "./routes/move";
import { screens } from "./routes/screens";
import { AgentError } from "./lib/agent";
import { enforceBilling } from "./lib/billing";

export function createApp() {
  const app = new Hono<AppEnv>();

  app.use("*", secureHeaders({
    xFrameOptions: "DENY",
    referrerPolicy: "same-origin",
    permissionsPolicy: { camera: [], microphone: [], geolocation: [] },
  }));

  app.route("/auth", auth);

  // No login: license API (API key) and the GitHub webhook (signature)
  app.route("/api", pub);
  // A new VPS being set up by the Deploy page's "Move to a new VPS" (its one-time code)
  app.route("/api/move", move);

  // Everything else under /api needs a session
  const api = new Hono<AppEnv>();
  api.use("*", requireSession);
  // A payment or subscription change can turn a bot off or back on: check right away instead of within the minute
  api.use("*", async (c, next) => {
    await next();
    if (c.req.method !== "GET" && c.res.ok && /^\/api\/(subscriptions|payments|customers)\b/.test(c.req.path)) {
      c.executionCtx.waitUntil(enforceBilling(c.env));
    }
  });
  api.route("/", admin);
  api.route("/", bots);
  api.route("/", subs);
  api.route("/", deploy);
  api.route("/", screens);
  api.all("*", (c) => c.json({ error: "Not found" }, 404));
  app.route("/api", api);

  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    if (err instanceof AgentError) return c.json({ error: err.message }, err.status as any);
    console.error(err);
    return c.json({ error: "Something went wrong on the server." }, 500);
  });

  // Novel's logo and background scripts, straight from its folder so they always match its website
  const NOVEL_FILES: Record<string, string> = { "logo.svg": "image/svg+xml", "favicon.svg": "image/svg+xml", "stars.js": "text/javascript", "lights.js": "text/javascript" };
  app.get("/novel/:file", (c) => {
    const file = c.req.param("file");
    const type = NOVEL_FILES[file];
    if (!type) return c.notFound();
    try {
      const data = fs.readFileSync(path.join(process.env.NOVEL_DIR || "", "website", "static", file));
      return c.body(data, 200, { "content-type": type, "cache-control": "public, max-age=3600" });
    } catch {
      return c.notFound();
    }
  });

  // The React app. Built files have a hash in their name, so they can be cached for good; index.html never is.
  app.use("/assets/*", async (c, next) => {
    await next();
    if (c.res.status === 200) c.header("cache-control", "public, max-age=31536000, immutable");
  });
  app.use("/*", serveStatic({ root: "./dist" }));
  app.get("*", serveStatic({
    path: "./dist/index.html",
    onFound: (_path, c) => { c.header("cache-control", "no-cache"); },
  }));
  return app;
}
