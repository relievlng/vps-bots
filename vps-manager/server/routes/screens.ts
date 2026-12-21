// /api/screens: who's logged in to the VPS and their screens. Owners only.
import { Hono } from "hono";
import type { AppEnv } from "../env";
import { inputLine, liveStream, screenState, sendInput, sessionUser } from "../lib/screens";
import { audit, body, fail, int, requireRole } from "../lib/util";

export const screens = new Hono<AppEnv>();

// The page asks every couple of seconds: log a viewing once per person per 10 minutes
const lastAudit = new Map<string, number>();

screens.get("/screens", async (c) => {
  requireRole(c, "owner");
  const data = await screenState();
  const who = c.get("user").id;
  if (Date.now() - (lastAudit.get(who) || 0) > 600_000) {
    lastAudit.set(who, Date.now());
    await audit(c, "screens.view", null, data.sessions.map((s) => s.user).join(", "));
  }
  return c.json(data);
});

screens.get("/screens/:id/live", (c) => {
  requireRole(c, "owner");
  const id = int(c.req.param("id"), "Session", { required: true, max: 65535 })!;
  return c.body(liveStream(id, c.req.raw.signal), 200, {
    "content-type": "multipart/x-mixed-replace; boundary=frame",
    "cache-control": "no-store, no-transform",
    "x-accel-buffering": "no",
  });
});

// Remote control: the page's mouse and keyboard events for a session, in order, a few dozen at a time.
// Logged when someone starts controlling a session, then at most every 10 minutes while they keep at it.
const lastControl = new Map<string, number>();

screens.post("/screens/:id/input", async (c) => {
  requireRole(c, "owner");
  const id = int(c.req.param("id"), "Session", { required: true, max: 65535 })!;
  const b = await body<{ events?: unknown[] }>(c);
  if (!Array.isArray(b.events) || b.events.length > 300) fail(422, "Send up to 300 events");
  const lines = b.events.map(inputLine);
  if (lines.some((l) => l === null)) fail(422, "An event has the wrong format");
  const mark = `${c.get("user").id}:${id}`;
  if (Date.now() - (lastControl.get(mark) || 0) > 600_000) {
    lastControl.set(mark, Date.now());
    await audit(c, "screens.control", sessionUser(id) || `session ${id}`);
  }
  try {
    await sendInput(id, lines as string[]);
  } catch (e: any) {
    fail(503, e.message);
  }
  return c.json({ ok: true });
});
