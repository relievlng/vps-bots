// Payment mode, part two: every other message the three bots have posted shows the payment notice too (every log card,
// welcome card, ticket message…), not only the panels and cards they keep (paymentHold.js does those first).
//  • swapAll() (payment mode): reads every channel and thread each bot can see and saves each of its messages in
//    data/payment-hold/<bot>-<channel>.json (a copy goes to data/payment-hold-last/) BEFORE swapping it for the notice:
//    the newest few in every channel first, then the rest.
//  • putAllBack() (normal start): puts every message that still shows the notice back as it was, newest first, in the
//    background while the bots carry on, and deletes each channel's file once it's done. One it can't put back now is
//    tried again at the next start (at three starts at most; the copy in payment-hold-last/ stays either way).
//  • data/payment-progress.json says how far either one is: Bot Control and PAYMENT-MODE.bat show it.
// A message that can't be swapped (in an archived thread, or a channel the bot can't reach) stays as it was, but while
// payment mode is on its buttons and menus only answer with the notice (payment.js answers everything).
import fs from 'node:fs';
import path from 'node:path';
import { Routes } from 'discord.js';
import { LAST_DIR, PROGRESS_FILE, SWEEP_DIR } from './paymentFlag.js';
import { asItWas, eachLimited, isNotice, noticeEdit, noticeIcon, restoreEdit } from './paymentHold.js';

const EDITABLE = new Set([0, 19, 20, 23]); // normal messages, replies and command replies: the kinds a bot can edit
const TEXT = new Set([0, 2, 5, 10, 11, 12, 13]); // text, voice-chat, announcement and stage channels, and threads
const SHUT = new Set([10003, 50001, 50013, 50083]); // channel gone, no access, no permission, archived thread
const DELETED = new Set([10003, 10008]); // channel or message deleted: nothing to put back
const INVALID_FORM = 50035;
const FIRST = 10; // the newest messages of every channel go first, so what people see changes within a minute or two
const TRIES = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const holdPath = (dir, key, channelId) => path.join(dir, `${key}-${channelId}.json`);
const newestFirst = (a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1);

/** This bot's files in a folder */
function filesOf(dir, key) {
  try {
    return fs.readdirSync(dir).filter((f) => f.startsWith(`${key}-`) && f.endsWith('.json')).map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

/** Writes a file all at once: a half-written one never replaces a good one. Windows may hold the old one a moment */
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  for (let i = 0; ; i += 1) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      if (i >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (i + 1));
    }
  }
}

/** A channel's saved messages (null when there are none). A file that can't be read is put aside, never overwritten */
function readHold(file, warn) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    const j = JSON.parse(text);
    if (!j || !Array.isArray(j.messages) || typeof j.channelId !== 'string') throw new Error('not a list of saved messages');
    return j;
  } catch (err) {
    const aside = `${file}.broken-${Date.now()}`;
    try {
      fs.renameSync(file, aside);
    } catch {
      /* left where it is */
    }
    warn(`data/payment-hold/${path.basename(file)} could not be read (${err.message}), so it was kept as ${path.basename(aside)}`);
    return null;
  }
}

/** At most perSecond calls a second, shared by every worker (leaves room for everything else the bot sends) */
function pacer(perSecond) {
  let next = 0;
  return async () => {
    const now = Date.now();
    const at = Math.max(now, next);
    next = at + 1000 / perSecond;
    if (at > now) await sleep(at - now);
  };
}

// ── data/payment-progress.json ───────────────────────────────
// { phase: swapping | swapped | restoring | restored, total, done, already, failed, skipped, channels, started,
//   updated, finished, bots: { main|staff|faction: { total, done, already, failed, skipped, channels, finished } } }
// already: messages that showed the notice from before a restart in payment mode (swapped then)
const progress = { phase: null, started: null, finishedAt: null, bots: {} };
let progressTimer = null;
const DONE_PHASE = { swapping: 'swapped', restoring: 'restored' };

function writeProgress() {
  const bots = Object.values(progress.bots);
  const sum = (k) => bots.reduce((n, b) => n + b[k], 0);
  const finished = bots.length > 0 && bots.every((b) => b.finished);
  if (finished) progress.finishedAt ??= new Date().toISOString();
  try {
    writeJson(PROGRESS_FILE, {
      phase: finished ? DONE_PHASE[progress.phase] : progress.phase,
      total: sum('total'),
      done: sum('done'),
      already: sum('already'),
      failed: sum('failed'),
      skipped: sum('skipped'),
      channels: sum('channels'),
      started: progress.started,
      updated: new Date().toISOString(),
      finished: finished ? progress.finishedAt : null,
      bots: progress.bots,
    });
  } catch {
    /* it's only there to show how far it is */
  }
  if (finished && progressTimer) {
    clearInterval(progressTimer);
    progressTimer = null;
  }
}

/** This bot's counts in the progress file (a new phase starts the file afresh) */
function track(phase, key) {
  if (progress.phase !== phase) Object.assign(progress, { phase, started: new Date().toISOString(), bots: {} });
  progress.finishedAt = null;
  progress.bots[key] = { total: 0, done: 0, already: 0, failed: 0, skipped: 0, channels: 0, finished: false };
  progressTimer ??= setInterval(writeProgress, 2000).unref();
  writeProgress();
  return progress.bots[key];
}

/** Nothing to put back: a progress file still saying "swapping" is from before, so it goes */
function dropStaleProgress() {
  try {
    const j = JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8'));
    if (j?.phase === 'swapping' || j?.phase === 'swapped') fs.rmSync(PROGRESS_FILE, { force: true });
  } catch {
    /* no file */
  }
}

// ── Reading the channels ─────────────────────────────────────
/** Every channel and active thread the bot can see, where it may have posted */
async function channelsOf(client, warn) {
  const out = [];
  for (const guild of client.guilds.cache.values()) {
    try {
      out.push(...(await client.rest.get(Routes.guildChannels(guild.id))).filter((c) => TEXT.has(c.type)));
    } catch (err) {
      warn(`Could not list the channels of ${guild.name}: ${err.message}`);
    }
    try {
      out.push(...((await client.rest.get(Routes.guildActiveThreads(guild.id)))?.threads ?? []).filter((t) => TEXT.has(t.type)));
    } catch {
      /* no threads */
    }
  }
  return out;
}

/** The bot's own messages in a channel, newest first (what it read before an error, if it got that far) */
async function ownMessages(client, channel, skip, warn) {
  const out = [];
  let before;
  for (;;) {
    const query = new URLSearchParams({ limit: '100' });
    if (before) query.set('before', before);
    let page;
    try {
      page = await client.rest.get(Routes.channelMessages(channel.id), { query });
    } catch (err) {
      if (!SHUT.has(err?.code)) warn(`Could not read #${channel.name ?? channel.id}: ${err.message}`);
      return out;
    }
    for (const m of page) {
      if (m.author?.id === client.user.id && EDITABLE.has(m.type) && !skip.has(m.id)) out.push(m);
    }
    if (page.length < 100) return out;
    before = page[page.length - 1].id;
  }
}

/** The saved messages as they are now in their channel: Map id → message (the ones not found were deleted) */
async function heldNow(client, channelId, ids) {
  const oldest = [...ids].reduce((a, b) => (BigInt(a) < BigInt(b) ? a : b));
  const found = new Map();
  let before;
  for (;;) {
    const query = new URLSearchParams({ limit: '100' });
    if (before) query.set('before', before);
    const page = await client.rest.get(Routes.channelMessages(channelId), { query });
    for (const m of page) if (ids.has(m.id)) found.set(m.id, m);
    if (page.length < 100 || found.size === ids.size || BigInt(page[page.length - 1].id) <= BigInt(oldest)) return found;
    before = page[page.length - 1].id;
  }
}

/** The work, so the newest FIRST messages of every channel go before the rest of any */
const newestFirstEverywhere = (queues) => [
  ...queues.map((q) => ({ q, list: q.todo.slice(0, FIRST) })),
  ...queues.map((q) => ({ q, list: q.todo.slice(FIRST) })),
].filter((t) => t.list.length);

// ── Payment mode: swapping ───────────────────────────────────
/**
 * Swaps every message this bot posted for the notice (key: 'main' | 'staff' | 'faction'). Each one is saved before
 * it changes, and messages that show the notice already are left alone, so it's safe to run again after a restart in
 * payment mode. skip: message ids never to touch. since: when payment mode went on (the notice says so). Returns
 * { total, done, already, failed, skipped, channels }.
 */
export async function swapAll(client, key, { message, since = null, skip = new Set(), warn = () => {}, perSecond = 25, concurrency = 16 } = {}) {
  const s = track('swapping', key);
  const look = { since, icon: noticeIcon(client) };
  if (!filesOf(SWEEP_DIR, key).length) for (const f of filesOf(LAST_DIR, key)) fs.rmSync(f, { force: true }); // a new round
  const queues = [];
  await eachLimited(await channelsOf(client, warn), 6, async (channel) => {
    const msgs = await ownMessages(client, channel, skip, warn);
    if (!msgs.length) return;
    const file = holdPath(SWEEP_DIR, key, channel.id);
    const held = readHold(file, warn) ?? { bot: key, channelId: channel.id, name: channel.name ?? null, since: new Date().toISOString(), messages: [] };
    const saved = new Set(held.messages.map((m) => m.id));
    const todo = [];
    for (const m of msgs) {
      if (isNotice(m)) { // swapped already (and saved then), or a notice of its own
        if (saved.has(m.id)) s.already += 1;
        continue;
      }
      if (!saved.has(m.id)) {
        held.messages.push({ id: m.id, original: asItWas(m) });
        saved.add(m.id);
      }
      todo.push({ id: m.id, flags: m.flags ?? 0 });
    }
    if (!todo.length) {
      if (saved.size) s.channels += 1;
      return;
    }
    writeJson(file, held); // saved BEFORE anything in this channel changes
    writeJson(holdPath(LAST_DIR, key, channel.id), held);
    queues.push({ channel, todo, shut: false });
    s.total += todo.length;
    s.channels += 1;
  });
  const pace = pacer(perSecond);
  await eachLimited(newestFirstEverywhere(queues), concurrency, async ({ q, list }) => {
    for (const m of list) {
      if (q.shut) {
        s.skipped += 1;
        continue;
      }
      await pace();
      try {
        await client.rest.patch(Routes.channelMessage(q.channel.id, m.id), { body: noticeEdit(m, message, look) });
        s.done += 1;
      } catch (err) {
        if (err?.code === 10008) {
          s.total -= 1; // deleted meanwhile
        } else if (SHUT.has(err?.code)) {
          q.shut = true;
          s.skipped += 1;
          warn(`#${q.channel.name ?? q.channel.id}: ${err.message}. Its messages stay as they were (their buttons only answer with the notice).`);
        } else {
          s.failed += 1;
          if (s.failed <= 5) warn(`Could not swap a message in #${q.channel.name ?? q.channel.id} for the notice: ${err.message}`);
        }
      }
    }
  });
  s.finished = true;
  writeProgress();
  return { ...s };
}

// ── Normal start: putting back ───────────────────────────────
/**
 * Puts back every message of this bot that still shows the notice, as it was saved, newest first, and deletes each
 * channel's file once it's done. Meant to run in the background. onStart(total, channels) is called once it knows how
 * many. Returns { total, done, failed, skipped, channels }, or null when nothing was waiting.
 */
export async function putAllBack(client, key, { warn = () => {}, onStart = () => {}, perSecond = 10, concurrency = 16 } = {}) {
  const files = filesOf(SWEEP_DIR, key);
  if (!files.length) {
    dropStaleProgress();
    return null;
  }
  const s = track('restoring', key);
  const queues = [];
  await eachLimited(files, 6, async (file) => {
    const held = readHold(file, warn);
    if (!held) return;
    const name = held.name ?? held.channelId;
    const remaining = new Map(held.messages.map((m) => [m.id, m]));
    const save = () => {
      if (!remaining.size) fs.rmSync(file, { force: true });
      else writeJson(file, { ...held, messages: [...remaining.values()] });
    };
    let now;
    try {
      now = remaining.size ? await heldNow(client, held.channelId, new Set(remaining.keys())) : new Map();
    } catch (err) {
      if (err?.code === 10003) {
        remaining.clear(); // the channel was deleted
      } else {
        held.tries = (held.tries ?? 0) + 1;
        if (held.tries >= TRIES) remaining.clear();
        warn(`Could not read #${name} to put its messages back: ${err.message}.`
          + `${held.tries >= TRIES ? ' Gave up on them (a copy stays in data/payment-hold-last).' : ' Trying again at the next start.'}`);
        s.skipped += remaining.size;
      }
      save();
      return;
    }
    // only the ones that still show the notice go back; deleted ones, and ones that never changed, are done
    for (const id of [...remaining.keys()]) if (!now.has(id) || !isNotice(now.get(id))) remaining.delete(id);
    save();
    if (!remaining.size) return;
    queues.push({ name, channelId: held.channelId, todo: [...remaining.values()].sort(newestFirst), remaining, save, dirty: 0, shut: false });
    s.total += remaining.size;
    s.channels += 1;
  });
  onStart(s.total, s.channels);
  const pace = pacer(perSecond);
  const patch = (q, entry, opts) => client.rest.patch(Routes.channelMessage(q.channelId, entry.id), { body: restoreEdit(entry.original, opts) });
  await eachLimited(newestFirstEverywhere(queues), concurrency, async ({ q, list }) => {
    for (const entry of list) {
      if (q.shut) {
        s.skipped += 1;
        continue;
      }
      await pace();
      try {
        try {
          await patch(q, entry);
        } catch (err) {
          if (err?.code !== INVALID_FORM) throw err;
          await patch(q, entry, { links: true }); // Discord can't find one of its files any more: their web links instead
          warn(`A message in #${q.name} went back with links instead of its files: ${err.message}`);
        }
        s.done += 1;
        q.remaining.delete(entry.id);
      } catch (err) {
        if (DELETED.has(err?.code)) {
          s.total -= 1;
          q.remaining.delete(entry.id); // deleted meanwhile
        } else if (SHUT.has(err?.code)) {
          q.shut = true;
          s.skipped += 1;
          warn(`#${q.name}: ${err.message}. Its messages are put back at the next start.`);
        } else {
          entry.tries = (entry.tries ?? 0) + 1;
          s.failed += 1;
          if (entry.tries >= TRIES) q.remaining.delete(entry.id);
          if (s.failed <= 5 || entry.tries >= TRIES) {
            warn(`Could not put back a message in #${q.name}: ${err.message}.`
              + `${entry.tries >= TRIES ? ' Gave up on it (a copy stays in data/payment-hold-last).' : ' Trying again at the next start.'}`);
          }
        }
      }
      if (++q.dirty >= 25) {
        q.dirty = 0;
        q.save();
      }
    }
    q.save();
  });
  s.finished = true;
  writeProgress();
  return { ...s };
}
