// /api/move/:code/*: what a new VPS calls while deploy\new-vps.ps1 sets it up (Deploy page > Move to a new VPS).
// No login: the one-time code in the address is the key (32 random bytes; only its hash is kept; it works for one VPS,
// and for an hour until a VPS takes it). Bot control checks it (server/bots/deploy.js). Nothing here may be cached.
import { Hono } from "hono";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import fs from "node:fs";
import { Readable } from "node:stream";
import type { AppEnv } from "../env";
import { agent, AgentError } from "../lib/agent";
import { body, clientIp } from "../lib/util";

export const move = new Hono<AppEnv>();

const CODE = /^[A-Za-z0-9_-]{43}$/;
const NO_STORE = { "cache-control": "no-store, private", "x-robots-tag": "noindex" };

type Handler = (c: Context<AppEnv>, code: string) => Promise<Response>;
function handle(fn: Handler) {
  return async (c: Context<AppEnv>) => {
    const code = c.req.param("code") || "";
    if (!CODE.test(code)) return c.json({ error: "not found" }, 404, NO_STORE);
    try {
      return await fn(c, code);
    } catch (e) {
      const known = e instanceof AgentError || e instanceof HTTPException;
      const status = known ? (e as AgentError | HTTPException).status : 500;
      if (status >= 500) console.error("move:", e);
      return c.json({ error: known ? (e as Error).message : "Something went wrong on the server." }, status as any, NO_STORE);
    }
  };
}

const control = (c: Context<AppEnv>, what: string, code: string, extra: Record<string, unknown> = {}) =>
  agent<any>(c.env, "POST", `/v1/deploy/move/public/${what}`, { code, ...extra });

function sendFile(f: { file: string; size: number; name: string }) {
  const stream = Readable.toWeb(fs.createReadStream(f.file)) as unknown as ReadableStream;
  return new Response(stream, {
    status: 200,
    headers: {
      ...NO_STORE, "content-type": "application/octet-stream", "content-length": String(f.size),
      "content-disposition": `attachment; filename="${f.name}"`,
    },
  });
}

// The setup script with this website's address and the code filled in
move.get("/:code/install", handle(async (c, code) => {
  const { text } = await control(c, "script", code, { base: c.env.PUBLIC_URL });
  return c.body(text, 200, { ...NO_STORE, "content-type": "text/plain; charset=utf-8", "content-disposition": "attachment; filename=\"new-vps.ps1\"" });
}));

move.post("/:code/claim", handle(async (c, code) => {
  const b = await body<{ host?: string; os?: string; test?: boolean }>(c);
  return c.json(await control(c, "claim", code, { host: b.host, os: b.os, test: !!b.test, ip: clientIp(c) }), 200, NO_STORE);
}));

move.post("/:code/progress", handle(async (c, code) => {
  const b = await body<{ text?: string; kind?: string }>(c);
  return c.json(await control(c, "progress", code, { text: b.text, kind: b.kind }), 200, NO_STORE);
}));

move.get("/:code/bundle", handle(async (c, code) => sendFile(await control(c, "bundle", code))));

move.post("/:code/ready", handle(async (c, code) => c.json(await control(c, "ready", code), 200, NO_STORE)));

move.get("/:code/status", handle(async (c, code) => c.json(await control(c, "state", code), 200, NO_STORE)));

move.get("/:code/kit", handle(async (c, code) => sendFile(await control(c, "kit", code))));

move.post("/:code/done", handle(async (c, code) => c.json(await control(c, "done", code), 200, NO_STORE)));

move.post("/:code/failed", handle(async (c, code) => {
  const b = await body<{ error?: string }>(c);
  return c.json(await control(c, "failed", code, { error: b.error }), 200, NO_STORE);
}));

move.all("*", (c) => c.json({ error: "not found" }, 404, NO_STORE));
