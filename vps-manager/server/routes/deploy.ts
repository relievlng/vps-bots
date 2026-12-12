// /api/deploy/*: the Deploy page (owners only). Every bot's code is in one private GitHub repo (C:\vps-bots, its
// deploy\bots.json lists the bots): save the live code to GitHub, redeploy GitHub's newest code to the bots, or move
// every bot to a new VPS. Bot control does the work (server/bots/deploy.js); these check who's asking and log it.
import { Hono } from "hono";
import fs from "node:fs";
import path from "node:path";
import type { AppEnv } from "../env";
import { agent } from "../lib/agent";
import { startJob } from "../lib/jobs";
import { audit, body, requireRole } from "../lib/util";
import { billingMap } from "../lib/billing";

export const deploy = new Hono<AppEnv>();

const meta = (c: any) => ({ user: c.get("user")?.username ?? null, userId: c.get("user")?.id ?? null, trigger: "manual" });

deploy.get("/deploy", async (c) => {
  requireRole(c, "owner");
  const q = c.req.query("fetch") === "1" ? "?fetch=1" : c.req.query("repo") === "0" ? "?repo=0" : "";
  return c.json(await agent(c.env, "GET", `/v1/deploy/status${q}`));
});

deploy.post("/deploy/save", async (c) => {
  requireRole(c, "owner");
  const job = await startJob(c.env, { botId: "deploy", action: "save", user: c.get("user"), path: "/v1/deploy/save" });
  await audit(c, "deploy.save", null);
  return c.json({ job });
});

deploy.post("/deploy/redeploy", async (c) => {
  requireRole(c, "owner");
  const b = await body<{ restartAll?: boolean }>(c);
  // A bot that a subscription keeps off gets the new code but isn't started
  const skip: Record<string, string> = {};
  for (const [id, bill] of await billingMap(c.env.DB)) {
    if (bill.enforce && bill.state === "unpaid") skip[id] = "its subscription isn't paid";
  }
  const job = await startJob(c.env, {
    botId: "deploy", action: "redeploy", user: c.get("user"), path: "/v1/deploy/redeploy",
    extra: { restartAll: !!b.restartAll, skip }, detail: b.restartAll ? "restart every running bot" : null,
  });
  await audit(c, "deploy.redeploy", null, { restartAll: !!b.restartAll });
  return c.json({ job });
});

// ---- moving every bot to a new VPS -------------------------------------------------------------------------------------
deploy.post("/deploy/move", async (c) => {
  requireRole(c, "owner");
  const res = await agent(c.env, "POST", "/v1/deploy/move", { base: c.env.PUBLIC_URL, meta: meta(c) });
  await audit(c, "deploy.move.start", null);
  return c.json(res);
});

deploy.post("/deploy/move/cancel", async (c) => {
  requireRole(c, "owner");
  const res = await agent(c.env, "POST", "/v1/deploy/move/cancel", { meta: meta(c) });
  await audit(c, "deploy.move.cancel", null);
  return c.json(res);
});

deploy.post("/deploy/move/handover", async (c) => {
  requireRole(c, "owner");
  // A copy of this website's database (logins, history, subscriptions) for the new VPS
  const dir = path.join(process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.resolve("data"), "move");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `panel-${Date.now()}.db`);
  await (c.env.DB as any).exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  try {
    const job = await startJob(c.env, {
      botId: "deploy", action: "handover", user: c.get("user"), path: "/v1/deploy/move/handover", extra: { panelDb: file },
    });
    await audit(c, "deploy.move.handover", null);
    return c.json({ job });
  } catch (e) {
    fs.rmSync(file, { force: true });
    throw e;
  }
});

deploy.post("/deploy/move/undo", async (c) => {
  requireRole(c, "owner");
  const job = await startJob(c.env, { botId: "deploy", action: "undo", user: c.get("user"), path: "/v1/deploy/move/undo" });
  await audit(c, "deploy.move.undo", null);
  return c.json({ job });
});
