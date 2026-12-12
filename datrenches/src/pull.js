// Commands for the FiveM server without connecting to it. Some hosts (their DDoS protection) don't let the bot reach
// the FiveM server, but the server can always reach the bot: that's how the logs arrive. So datrenches_bridge v3.4+
// fetches its commands the same way: POST <datrenches_url>/poll. The bot holds that request until a command is
// queued (or HOLD_MS pass) and answers with it; the resource runs the command and sends the result with its next
// poll, which it starts straight away. bridgeCommand (fivem.js) and the status panel use this while it's polling.
//
// The relay drops a request now and then, so a command (or its answer) can get lost on the way. A command handed out
// whose answer isn't in the next poll is sent again: read-only ones always, and every command to datrenches_bridge
// 3.4.1+, which keeps its answers until they've arrived and answers a repeat from memory instead of running it twice.
import crypto from 'node:crypto';

const HOLD_MS = 20_000; // how long a poll waits for a command before it's answered empty (the resource asks again)
const ACTIVE_MS = HOLD_MS + 15_000; // a poll this recent means the resource is listening
const ALIVE_MS = 10_000; // a poll waiting now, or one this recent: the FiveM server is up
const BATCH = 20;
const MAX_SENDS = 3; // a command whose answer got lost is sent at most this many times in all
const READ_ONLY = new Set(['players']); // fine to run twice, so sent again even to resources older than 3.4.1
const REPEATS_SAFE_FROM = '3.4.1'; // datrenches_bridge answers a repeated command from memory since this version

const state = { lastPollAt: 0, held: null, queue: [], pending: new Map(), version: null, drops: [], dropNoteAt: 0 };

const atLeast = (version, min) => {
  const a = String(version ?? '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const b = String(min).split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
};
const canSendAgain = (action) => READ_ONLY.has(action) || (state.version != null && atLeast(state.version, REPEATS_SAFE_FROM));

/** True while the FiveM resource is fetching commands (a poll is waiting now, or one came in a moment ago) */
export const pullActive = () => !!state.held || Date.now() - state.lastPollAt < ACTIVE_MS;

/** True while the resource is checking in right now, so the FiveM server is up even if one answer got lost */
export const pullAlive = () => !!state.held || Date.now() - state.lastPollAt < ALIVE_MS;

/** True while a poll is waiting for a command */
export const pullWaiting = () => !!state.held;

/** When the resource last checked in (0: not since the bot started) */
export const pullLastAt = () => (state.held ? Date.now() : state.lastPollAt);

/** The datrenches_bridge version that sent the last poll */
export const pullVersion = () => state.version;

// Hand the queued commands to a poll. Each remembers it was sent, so one that gets lost can be sent again.
function handOut() {
  const commands = state.queue.splice(0, BATCH);
  const now = Date.now();
  for (const command of commands) {
    const waiter = state.pending.get(command.pullId);
    if (!waiter) continue;
    waiter.sends += 1;
    waiter.sentAt = now;
  }
  return { ok: true, commands };
}

/** Queue a command for the FiveM server and wait for its answer (rejects with the server's error, or on timeout) */
export function pullCommand(action, payload = {}, timeoutMs = 12_000) {
  const pullId = crypto.randomUUID(); // its own field: commands use `id` for a player's server ID
  const command = { ...payload, action, pullId };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const sends = state.pending.get(pullId)?.sends ?? 0;
      state.pending.delete(pullId);
      const i = state.queue.indexOf(command);
      if (i >= 0) state.queue.splice(i, 1); // still waiting to be handed over: drop it, so it can't run late
      if (sends) console.warn(`[bridge] /fivem ${action}: no answer from the FiveM server in ${Math.round(timeoutMs / 1000)}s (sent ${sends}×)`);
      reject(new Error(sends && !READ_ONLY.has(action)
        ? 'The FiveM server didn\'t confirm it in time, so it may or may not have gone through. Check in-game before you try again.'
        : 'The FiveM server didn\'t answer in time. Try again in a moment.'));
    }, timeoutMs);
    timer.unref?.();
    state.pending.set(pullId, { resolve, reject, timer, command, sends: 0, sentAt: 0 });
    state.queue.push(command);
    state.held?.answer(handOut());
  });
}

// The relay hung up on a poll that was waiting: noted in bot.log at most once an hour, with how often it happened
function noteDrop(heldMs) {
  const now = Date.now();
  state.drops = state.drops.filter((at) => now - at < 3_600_000);
  state.drops.push(now);
  if (now - state.dropNoteAt < 3_600_000) return;
  state.dropNoteAt = now;
  console.log(`[bridge] The relay dropped a waiting /fivem/poll after ${Math.round(heldMs / 1000)}s (${state.drops.length}× in the last hour). Commands caught in a drop are sent again.`);
}

/**
 * POST /fivem/poll from the resource (its secret is already checked). Hands back the answers it brought, sends again
 * what got lost, then answers with the queued commands, or waits up to HOLD_MS for one. `res` is the HTTP response:
 * if the resource hangs up while waiting, nothing is handed to it.
 */
export function onPoll(body, res) {
  state.lastPollAt = Date.now();
  if (body?.version) state.version = String(body.version).slice(0, 20);
  for (const r of Array.isArray(body?.results) ? body.results.slice(0, 100) : []) {
    const waiter = state.pending.get(String(r?.pullId));
    if (!waiter) continue; // timed out already, or an answer that came in before
    state.pending.delete(String(r.pullId));
    clearTimeout(waiter.timer);
    const result = r.result && typeof r.result === 'object' ? r.result : {};
    if (result.ok === false) waiter.reject(new Error(String(result.error ?? 'The FiveM server refused that')));
    else waiter.resolve(result);
  }
  // Handed out before this poll came in, but not answered in it: the command or its answer got lost on the way
  for (const waiter of state.pending.values()) {
    if (!waiter.sentAt) continue; // still in the queue
    waiter.sentAt = 0;
    if (waiter.sends >= MAX_SENDS || !canSendAgain(waiter.command.action)) continue; // it may have run: wait it out
    state.queue.push(waiter.command);
    console.log(`[bridge] Sending /fivem ${waiter.command.action} to the FiveM server again: it got lost on the way`);
  }
  state.held?.answer({ ok: true, commands: [] }); // a new poll replaces the one that was waiting
  if (state.queue.length) return Promise.resolve(handOut());
  return new Promise((resolve) => {
    const held = {
      since: Date.now(),
      answer(out) {
        if (state.held === held) state.held = null;
        clearTimeout(held.timer);
        resolve(out);
      },
    };
    held.timer = setTimeout(() => held.answer({ ok: true, commands: [] }), HOLD_MS);
    held.timer.unref?.();
    state.held = held;
    res?.once?.('close', () => {
      if (res.writableEnded) return;
      held.answer({ ok: true, commands: [] }); // it hung up: hand it nothing
      noteDrop(Date.now() - held.since);
    });
  });
}

/** Forget the resource: answer a waiting poll, drop what's queued and fail what's still waiting for an answer */
export function pullReset() {
  state.held?.answer({ ok: true, commands: [] });
  state.queue.length = 0;
  for (const waiter of state.pending.values()) {
    clearTimeout(waiter.timer);
    waiter.reject(new Error('The FiveM server stopped fetching commands.'));
  }
  state.pending.clear();
  state.lastPollAt = 0;
  state.version = null;
}
