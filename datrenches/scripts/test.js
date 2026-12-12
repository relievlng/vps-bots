// Offline test suite: drives every feature with fake Discord objects plus two local mock servers
// (a fake Discord webhook endpoint and a fake FXServer). No bot token or internet needed.
//   npm test
// Every message the bot produces is checked against Discord's Components V2 rules
// (allowed component types, 40-component and 4000-character limits, sections, buttons, files).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  AuditLogEvent, ChannelType, Collection, Events, GatewayIntentBits, IntentsBitField, MessageFlags, MessageFlagsBitField, MessagePayload,
  OverwriteType, PermissionFlagsBits, PermissionsBitField,
} from 'discord.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'datrenches-bot-test-'));
fs.cpSync(path.join(ROOT, 'assets'), path.join(TMP, 'assets'), { recursive: true });
process.chdir(TMP); // the bot writes data/db.json here, never into your real data folder

// No real network: only the local mock servers may be called
const realFetch = globalThis.fetch;
globalThis.fetch = (url, opts) => {
  const { hostname } = new URL(String(url));
  if (hostname !== '127.0.0.1') return Promise.reject(new Error(`network blocked in tests (${hostname})`));
  return realFetch(url, opts);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (server) => new Promise((res) => server.listen(0, '127.0.0.1', () => res(server.address().port)));
const readBody = (req) => new Promise((res) => {
  const c = [];
  req.on('data', (d) => c.push(d));
  req.on('end', () => res(Buffer.concat(c)));
});

// ── Mock Discord webhook endpoint ─────────────────────────────
// hooks.relay: the relay address message (src/relay.js, webhooks named relay…), kept apart so it never counts as a log.
// A planned answer is for POST unless it says which method; json: the error body Discord would send with it.
const hooks = {
  hits: [], plan: [], rateLimited: 0, relay: [],
};
const hookServer = http.createServer(async (req, res) => {
  const body = await readBody(req);
  const i = hooks.plan.findIndex((p) => req.url.startsWith(p.path) && req.method === (p.method ?? 'POST'));
  if (i !== -1) {
    const [p] = hooks.plan.splice(i, 1);
    if (p.status === 429) {
      hooks.rateLimited++;
      res.writeHead(429, { 'Content-Type': 'application/json' }).end('{"retry_after":0.05,"global":false}');
      return;
    }
    if (p.json) res.writeHead(p.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(p.json));
    else res.writeHead(p.status).end();
    return;
  }
  if (/^\/api\/webhooks\/relay\w*\//.test(req.url)) {
    hooks.relay.push({
      method: req.method, url: req.url, headers: req.headers, body,
    });
    const id = /\/messages\/(\d+)/.exec(req.url)?.[1] ?? String(5000 + hooks.relay.length);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id }));
    return;
  }
  hooks.hits.push({ url: req.url, headers: req.headers, body });
  res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"id":"1"}');
});
const hookPort = await listen(hookServer);
const HOOK = (n) => `http://127.0.0.1:${hookPort}/api/webhooks/${n}/token-${n}`;

// ── Mock FXServer (status endpoints + datrenches_bridge command endpoint) ──
const SECRET = 'test-secret-123';
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='; // 1×1 pixel
// A tiny WebM laid out like MediaRecorder's: EBML header, then a Segment of unknown size (a live recording) holding
// Info without a Duration, Tracks and a Cluster
const ebmlSize = (n) => {
  if (n < 127) return Buffer.from([0x80 | n]);
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n) | (1n << 56n));
  return b;
};
const ebml = (idHex, payload) => Buffer.concat([Buffer.from(idHex, 'hex'), ebmlSize(payload.length), payload]);
const webmInfo = ebml('1549a966', Buffer.concat([ebml('2ad7b1', Buffer.from([0x0f, 0x42, 0x40])), ebml('4d80', Buffer.from('Chrome')), ebml('5741', Buffer.from('Chrome'))]));
const webmOf = (...parts) => Buffer.concat([ebml('1a45dfa3', ebml('4282', Buffer.from('webm'))), Buffer.from('1853806701ffffffffffffff', 'hex'), ...parts]);
const FAKE_WEBM = webmOf(webmInfo, ebml('1654ae6b', ebml('ae', ebml('d7', Buffer.from([1])))), ebml('1f43b675', Buffer.concat([ebml('e7', Buffer.from([0])), ebml('a3', Buffer.alloc(40, 7))])));
// What datrenches_bridge 3.6 sends with a clip or screenshot: the server's cheat signs and their game's own details
const FAKE_SIGNS = {
  godmode: true, superJump: false, visible: true, noCollision: false, weaponDamage: 2.5, meleeDamage: 1, weaponDefense: 1, vehicleDamage: 1,
  health: 200, maxHealth: 200, armour: 50, maxArmour: 100, cameraDist: 3, speed: 1.2, inVehicle: false, freemode: true,
};
const FAKE_GAME = {
  fps: 60, screen: '1920x1080', paused: false, nuiFocus: false, spectating: false, camDist: 3, alpha: 255, resources: 120, notOnServer: ['menu_x'], stoppedInGame: [],
};
const fx = {
  online: true, players: [], cmds: [], clipFail: null, oldBridge: false,
};
const fxServer = http.createServer(async (req, res) => {
  const body = await readBody(req);
  const json = (code, obj) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));
  if (req.url.startsWith('/icon.png')) return res.writeHead(200, { 'Content-Type': 'image/png' }).end(Buffer.from(TINY_PNG, 'base64')); // the server icon (logo)
  if (!fx.online) return json(503, {});
  if (req.method === 'GET' && req.url === '/dynamic.json') return json(200, { hostname: '^5Da ^7Trenches ~p~| Serious RP', clients: fx.players.length, sv_maxclients: 64 });
  if (req.method === 'GET' && req.url === '/players.json') return json(200, fx.players);
  if (req.method === 'GET' && req.url === '/info.json') {
    return json(200, {
      server: 'FXServer-master SERVER v1.0.0.12345 win32',
      resources: Array.from({ length: 152 }, (_, i) => `res${i}`),
      vars: { sv_projectDesc: '^3The best RP in town', onesync_enabled: 'true', sv_enforceGameBuild: '3258', sv_maxClients: '64' },
    });
  }
  if (req.method === 'POST' && req.url === '/datrenches_bridge/cmd') {
    const d = JSON.parse(body.toString());
    fx.cmds.push(d);
    if (d.secret !== SECRET) return json(401, { ok: false, error: 'Wrong secret' });
    if (d.action === 'players') {
      return json(200, { ok: true, max: 64, players: fx.players.map((p) => ({ ...p, identifiers: ['license:abc', 'discord:200000000000000001'], sessionMs: 600000 })) });
    }
    if (fx.oldBridge && ['clip', 'signs'].includes(d.action)) return json(400, { ok: false, error: 'Unknown action' }); // a bridge before 3.6
    if (fx.noReaper && d.action === 'reaper') return json(400, { ok: false, error: 'ReaperV4 (Reaper AntiCheat) is not running on the server' });
    if (['kick', 'dm', 'screenshot', 'reaper', 'clip', 'signs'].includes(d.action) && d.id === 999) return json(400, { ok: false, error: 'No player with that server ID' });
    const tester = (id) => ({
      id, name: 'Tester', ping: 30, health: 200, maxHealth: 200, armor: 0, postal: { code: '9080', dist: 12 }, identifiers: ['license:abc123', 'discord:200000000000000001'],
    });
    if (d.action === 'signs') return json(200, { ok: true, name: 'Tester', p: tester(d.id), signs: FAKE_SIGNS });
    if (d.action === 'clip') {
      // like the resource (3.6): answer right away; their game says how far it got, then the clip arrives on its own
      const clipPost = (extra) => fetch(`http://127.0.0.1:${bridgePort}/fivem/clip`, {
        method: 'POST',
        body: JSON.stringify({
          secret: SECRET, requestId: d.requestId, reason: `Requested by ${d.by} from Discord`, seconds: d.seconds, p: tester(d.id), ...extra,
        }),
      });
      setTimeout(async () => {
        if (fx.clipFail) return clipPost(fx.clipFail);
        await clipPost({ stage: 'starting' });
        await clipPost({ stage: 'recording', seconds: d.seconds });
        await clipPost({ stage: 'sending', size: FAKE_WEBM.length });
        return clipPost({
          video: FAKE_WEBM.toString('base64'), mime: 'video/webm', ms: d.seconds * 1000, frames: d.seconds * 30, codec: 'vp8', signs: FAKE_SIGNS, game: FAKE_GAME,
        });
      }, 50);
    }
    if (d.action === 'reaper') {
      // like the resource: answer right away, then send Reaper's screenshot + clip links as an event
      setTimeout(() => fetch(`http://127.0.0.1:${bridgePort}/fivem`, {
        method: 'POST',
        body: JSON.stringify({
          secret: SECRET,
          events: [{
            type: 'reaper',
            data: {
              kind: 'evidence', requestId: d.requestId, by: d.by, screenshot: fx.reaperNoShot ? null : 'https://cdn.reaperac.com/shots/tester.jpg', clip: 'https://cdn.reaperac.com/clips/tester.mp4',
              p: { id: d.id, name: 'Tester', ping: 30, postal: { code: '9080' }, identifiers: ['license:abc123', 'discord:200000000000000001'] },
            },
          }],
        }),
      }), 50);
    }
    if (d.action === 'screenshot') {
      // like the resource (3.5.1): answer right away; their game says how far it got, then the picture arrives on its own
      const shotPost = (extra) => fetch(`http://127.0.0.1:${bridgePort}/fivem/screenshot`, {
        method: 'POST',
        body: JSON.stringify({
          secret: SECRET, requestId: d.requestId, reason: `Requested by ${d.by} from Discord`, ...extra,
          p: { id: d.id, name: 'Tester', ping: 30, health: 200, maxHealth: 200, armor: 0, postal: { code: '9080', dist: 12 }, identifiers: ['license:abc123', 'discord:200000000000000001'] },
        }),
      });
      setTimeout(async () => {
        await shotPost({ stage: 'taking' });
        await shotPost({ stage: 'sending', size: TINY_PNG.length + 22 });
        await shotPost({ image: `data:image/png;base64,${TINY_PNG}` });
      }, 50);
    }
    return json(200, { ok: true, name: 'Tester' });
  }
  return json(404, {});
});
const fxPort = await listen(fxServer);

// ── Mock Tebex Plugin API ─────────────────────────────────────
const TEBEX_SECRET = 'test-tebex-secret';
const tebexPayment = (id, buyer, pkgId, pkgName, amount) => ({
  id, amount, date: '2026-11-20T10:00:00+00:00', currency: { iso_4217: 'USD', symbol: '$' }, status: 'Complete',
  player: { id: 5, name: buyer, uuid: 'a1b2c3' }, packages: [{ id: pkgId, name: pkgName }],
});
const tebexPayments = [tebexPayment('tbx-111', 'Tester', 77, 'VIP Gold', '25.00'), tebexPayment('tbx-222', 'SomeoneElse', 78, 'Car Pack', '10.00')];
const tebexServer = http.createServer(async (req, res) => {
  await readBody(req);
  const json = (code, obj) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));
  if (req.headers['x-tebex-secret'] !== TEBEX_SECRET) return json(401, { error_message: 'Invalid secret' });
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/payments') return json(200, { total: 2, per_page: 25, current_page: 1, last_page: 1, next_page_url: null, data: tebexPayments });
  const one = tebexPayments.find((p) => u.pathname === `/payments/${p.id}`);
  return one ? json(200, one) : json(404, { error_message: 'Payment not found' });
});
const tebexPort = await listen(tebexServer);
const bridgePort = await (async () => {
  const s = http.createServer();
  const p = await listen(s);
  await new Promise((r) => s.close(r));
  return p;
})();

// ── Bot configuration for the test run, then load the bot ─────
const GUILD = '100000000000000000';
Object.assign(process.env, {
  DISCORD_TOKEN: 'test', GUILD_ID: GUILD, BRAND_NAME: 'Da Trenches', FIVEM_HOST: '127.0.0.1', FIVEM_PORT: String(fxPort),
  FIVEM_JOIN_CODE: 'abc123', TXADMIN_URL: 'http://127.0.0.1:40120', RESTART_TIMES: '06:00,18:00', STATUS_INTERVAL: '15',
  BRIDGE_SECRET: SECRET, BRIDGE_PORT: String(bridgePort), BRIDGE_HOST: '127.0.0.1',
  TEBEX_SECRET, TEBEX_API_URL: `http://127.0.0.1:${tebexPort}`,
});
const { db } = await import('../src/store.js');
const { config, mainGuild } = await import('../src/config.js');
const ui = await import('../src/ui.js');
const util = await import('../src/util.js');
const emojis = await import('../src/emojis.js');
const logs = await import('../src/logs.js');
const discordLogs = await import('../src/discordLogs.js');
const moderation = await import('../src/moderation.js');
const automod = await import('../src/automod.js');
const honeypot = await import('../src/honeypot.js');
const verification = await import('../src/verification.js');
const verifyLog = await import('../src/verifyLog.js');
const status = await import('../src/status.js');
// the status check runs by itself every 15 s too, and poll() does nothing while one is running: wait for it first
const statusPoll = async () => { await waitFor(() => !status.pollRunning(), 20_000); return status.poll(); };
const bridge = await import('../src/bridge.js');
const general = await import('../src/general.js');
const staffMod = await import('../src/staff.js');
const staffVerify = await import('../src/staffVerify.js');
const fivemCmds = await import('../src/fivem.js');
const rules = await import('../src/rules.js');
const { mainModules, staffModules } = await import('../src/modules.js');
const tickets = await import('../src/tickets.js');
const branding = await import('../src/branding.js');
const invites = await import('../src/invites.js');
const welcome = await import('../src/welcome.js');
const giveaways = await import('../src/giveaways.js');
const sticky = await import('../src/sticky.js');
const reactionRoles = await import('../src/reactionroles.js');
const restart = await import('../src/restart.js');
const feedbackMod = await import('../src/feedback.js');
const vouch = await import('../src/vouch.js');
const activity = await import('../src/activity.js');
const logActions = await import('../src/logActions.js');
const changelog = await import('../src/changelog.js');
activity.timing.combatDelay = 400; // the bot waits for a fight's last hits before a kill / leave log (5s live)
activity.timing.moneyDelay = 300;
const EMOJI_COUNT = emojis.emojiNames().length; // every PNG in assets/emojis
const LOG_COUNT = Object.keys(logs.LOG_TYPES).length;

// ── Fake Discord ──────────────────────────────────────────────
let seq = 0;
const snow = () => String(300000000000000000n + BigInt(++seq));
const handlers = new Map();
const presence = [];
const dms = [];
const channels = new Map(); // what the MAIN bot can see
const staffChannels = new Map(); // what the STAFF bot can see
const ME_PERMS = PermissionsBitField.All & ~PermissionFlagsBits.ViewAuditLog & ~PermissionFlagsBits.Administrator;

const guild = {
  id: GUILD, name: 'Da Trenches', ownerId: '1', memberCount: 321, premiumSubscriptionCount: 7, vanityURLCode: null,
  members: { me: null, cache: new Collection(), fetch: async (id) => (id ? guild.members.cache.get(id) ?? null : guild.members.cache) },
  channels: {
    cache: new Collection(),
    create: async (opts) => {
      const ch = fakeChannel(snow(), opts.name, opts.type ?? ChannelType.GuildText);
      ch.parentId = opts.parent ?? null;
      ch.topic = opts.topic ?? null;
      ch.createdWith = opts.permissionOverwrites ?? [];
      return ch;
    },
  },
  roles: { cache: new Collection(), everyone: null },
  invites: { list: new Collection(), fetch: async () => guild.invites.list },
  bans: {
    calls: [],
    list: new Collection(), // the ban list /unban suggests from (tests fill it in)
    fetch: async () => guild.bans.list,
    create: async (id, o) => { guild.bans.calls.push(['create', id, o]); },
    remove: async (id, r) => { guild.bans.calls.push(['remove', id, r]); },
  },
  audit: new Collection(),
  fetchAuditLogs: async () => ({ entries: guild.audit }),
  iconURL: () => 'https://cdn.discordapp.com/icons/100/abc.png',
  toString: () => 'Da Trenches',
};

function fakeRole(id, name, perms = [], position = 1) {
  const r = {
    id, name, position, guild, managed: false, editable: true, hexColor: '#8b5cf6', hoist: false, mentionable: false, icon: null,
    unicodeEmoji: null, permissions: new PermissionsBitField(perms), members: new Collection(),
    toString: () => (id === GUILD ? '@everyone' : `<@&${id}>`),
  };
  guild.roles.cache.set(id, r);
  return r;
}
guild.roles.everyone = fakeRole(GUILD, '@everyone');

function fakeUser(id = snow(), extra = {}) {
  const u = { id, username: `user${id.slice(-4)}`, globalName: null, bot: false, avatar: 'a1', partial: false, createdTimestamp: Date.now() - 400 * 864e5, ...extra };
  u.tag = u.username;
  u.createdAt = new Date(u.createdTimestamp);
  u.displayAvatarURL = () => `https://cdn.discordapp.com/avatars/${id}/${u.avatar ?? 'x'}.png`;
  u.toString = () => `<@${id}>`;
  u.send = async (payload) => {
    dms.push({ to: id, payload });
    return { id: snow() };
  };
  return u;
}

function fakeMember(user, { perms = [], roles = [], position = 1, g = guild } = {}) {
  const m = {
    id: user.id, user, guild: g, partial: false, nickname: null, avatar: null, premiumSince: null, communicationDisabledUntilTimestamp: null,
    displayName: user.username, joinedTimestamp: Date.now() - 3 * 864e5, permissions: new PermissionsBitField(perms),
    moderatable: true, kickable: true, bannable: true, timeouts: [], kicked: null,
  };
  m.joinedAt = new Date(m.joinedTimestamp);
  m.roles = {
    cache: new Collection([[g.id, g.roles.everyone], ...roles.map((r) => [r.id, r])]),
    highest: { position },
    add: async (id) => { m.roles.cache.set(id, g.roles.cache.get(id) ?? { id }); },
    remove: async (id) => { m.roles.cache.delete(id); },
  };
  m.timeout = async (ms, reason) => { m.timeouts.push([ms, reason]); };
  m.kick = async (reason) => { m.kicked = reason; };
  m.send = (p) => user.send(p);
  m.toString = () => `<@${user.id}>`;
  m.displayAvatarURL = user.displayAvatarURL;
  m.avatarURL = () => null;
  m.isCommunicationDisabled = () => (m.communicationDisabledUntilTimestamp ?? 0) > Date.now();
  g.members.cache.set(user.id, m);
  return m;
}

function fakeChannel(id = snow(), name = 'general', type = ChannelType.GuildText, g = guild) {
  const ch = {
    id, name, type, guild: g, guildId: g.id, parentId: null, parent: null, topic: null, nsfw: false, rateLimitPerUser: 0,
    sent: [], edits: [], bulk: [], members: new Collection(),
    permissionOverwrites: {
      cache: new Collection(), edits: [], deleted: [],
      edit: async (target, perms, opts) => { ch.permissionOverwrites.edits.push([target, perms, opts]); },
      delete: async (target) => { ch.permissionOverwrites.deleted.push(target); },
    },
    permissionsFor: () => new PermissionsBitField(PermissionsBitField.All),
    isTextBased: () => true,
    toString: () => `<#${id}>`,
    setRateLimitPerUser: async (s) => { ch.rateLimitPerUser = s; },
    setName: async (n) => {
      ch.name = n;
      ch.renamed = (ch.renamed ?? 0) + 1;
      return ch;
    },
    setParent: async (parentId) => {
      ch.parentId = parentId;
      ch.moved = (ch.moved ?? 0) + 1;
      return ch;
    },
    createWebhook: async () => ({ url: HOOK(`auto${id.slice(-4)}`) }),
    createInvite: async () => {
      ch.invitesMade = (ch.invitesMade ?? 0) + 1;
      return { code: 'dtrzbrand', channelId: id };
    },
  };
  ch.delete = async () => {
    ch.deleted = true;
    g.channels.cache.delete(id);
    (g === guild ? channels : staffChannels).delete(id);
    await emit(Events.ChannelDelete, ch);
  };
  ch.messages = {
    cache: new Collection(),
    fetch: async (arg) => {
      if (arg && typeof arg === 'object' && arg.before) return new Collection(); // only one "page" in tests
      if (typeof arg !== 'string') return ch.messages.cache;
      const m = ch.messages.cache.get(arg);
      if (!m) throw Object.assign(new Error('Unknown Message'), { code: 10008 });
      return m;
    },
    edit: async (mid, payload) => {
      const m = ch.messages.cache.get(mid);
      if (!m) throw Object.assign(new Error('Unknown Message'), { code: 10008 });
      return m.edit(payload);
    },
    delete: async (mid) => { ch.messages.cache.delete(mid); },
  };
  ch.send = async (payload) => {
    const msg = {
      id: snow(), payload, channel: ch, channelId: id, guild: g, author: g === guild ? client.user : staffClient.user, createdTimestamp: Date.now(),
    };
    msg.url = `https://discord.com/channels/${g.id}/${id}/${msg.id}`;
    msg.edit = async (p) => {
      msg.payload = p;
      ch.edits.push(p);
      return msg;
    };
    msg.delete = async () => { ch.messages.cache.delete(msg.id); };
    reactable(msg);
    ch.sent.push(payload);
    ch.messages.cache.set(msg.id, msg);
    ch.lastMessageId = msg.id;
    return msg;
  };
  ch.bulkDelete = async (list) => {
    const ids = (Array.isArray(list) ? list : [...list.values()]).map((x) => (typeof x === 'string' ? x : x.id));
    ch.bulk.push(ids);
    for (const i of ids) ch.messages.cache.delete(i);
    return new Collection(ids.map((i) => [i, { id: i }]));
  };
  g.channels.cache.set(id, ch);
  (g === guild ? channels : staffChannels).set(id, ch);
  return ch;
}

function fakeMessage({ author, member = guild.members.cache.get(author.id) ?? null, channel, content = '', mentions = [], webhookId = null, attachments = [] }) {
  const msg = {
    id: snow(), guild, guildId: GUILD, channel, channelId: channel.id, author, member, content, webhookId, system: false, partial: false,
    createdTimestamp: Date.now() - 4000, editedTimestamp: null, embeds: [], reference: null, stickers: new Collection(), deleted: false,
    attachments: new Collection(attachments.map((a) => [a.id, a])),
    mentions: { users: new Collection(mentions.map((u) => [u.id, u])), roles: new Collection(), everyone: false },
  };
  msg.createdAt = new Date(msg.createdTimestamp);
  msg.url = `https://discord.com/channels/${GUILD}/${channel.id}/${msg.id}`;
  msg.delete = async () => {
    msg.deleted = true;
    channel.messages.cache.delete(msg.id);
    return msg;
  };
  reactable(msg);
  channel.messages.cache.set(msg.id, msg);
  channel.lastMessageId = msg.id;
  return msg;
}

// messages can be reacted to (reaction roles)
function reactable(msg) {
  msg.reacted = [];
  msg.reactions = { cache: new Collection() };
  msg.react = async (emoji) => { msg.reacted.push(emoji); };
  return msg;
}

// Each bot is its own Discord application with its own copy of the emojis (main: 8000…, staff: 7000…)
function makeApp(base) {
  const a = {
    emojis: {
      list: new Collection(),
      created: [],
      fetch: async () => a.emojis.list,
      create: async ({ attachment, name }) => {
        assert.ok(fs.existsSync(attachment), `emoji file missing: ${attachment}`);
        const em = { id: String(base + BigInt(a.emojis.created.length + 1)), name };
        em.delete = async () => a.emojis.list.delete(em.id);
        a.emojis.created.push(name);
        a.emojis.list.set(em.id, em);
        return em;
      },
    },
  };
  return a;
}
const app = makeApp(800000000000000000n);
const staffApp = makeApp(700000000000000000n);

// The staff Discord (only the staff bot is in it)
const STAFF_GUILD = '200000000000000000';
const staffGuild = {
  id: STAFF_GUILD, name: 'DTRZ Staff', ownerId: '1',
  members: { me: null, cache: new Collection(), fetch: async (id) => (id ? staffGuild.members.cache.get(id) ?? null : staffGuild.members.cache) },
  channels: {
    cache: new Collection(),
    create: async (opts) => {
      const ch = fakeChannel(snow(), opts.name, opts.type ?? ChannelType.GuildText, staffGuild);
      ch.parentId = opts.parent ?? null;
      ch.topic = opts.topic ?? null;
      ch.createdWith = opts.permissionOverwrites;
      return ch;
    },
    fetch: async (id) => staffGuild.channels.cache.get(id) ?? null,
  },
  roles: { cache: new Collection(), everyone: { id: STAFF_GUILD, toString: () => '@everyone' } },
};
staffGuild.roles.cache.set(STAFF_GUILD, staffGuild.roles.everyone);
const staffClient = {
  user: {
    id: '888888888888888888', tag: 'DTRZ Staff#0001', username: 'DTRZ Staff', bot: true,
    displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/2.png',
    setPresence: () => null,
    toString: () => '<@888888888888888888>',
  },
  application: { fetch: async () => staffApp },
  guilds: { cache: new Collection([[STAFF_GUILD, staffGuild]]) },
  channels: { fetch: async (id) => staffChannels.get(id) ?? Promise.reject(Object.assign(new Error('Unknown Channel'), { code: 10003 })) },
  users: { fetch: async (id) => fakeUser(id) },
};

const client = {
  user: {
    id: '999999999999999999', tag: 'DaTrenches#0001', username: 'Da Trenches', bot: true,
    displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/1.png',
    setPresence: (p) => presence.push(p),
    toString: () => '<@999999999999999999>',
  },
  application: { fetch: async () => app },
  guilds: { cache: new Collection([[GUILD, guild]]) },
  channels: { fetch: async (id) => channels.get(id) ?? Promise.reject(Object.assign(new Error('Unknown Channel'), { code: 10003 })) },
  users: { fetch: async (id) => fakeUser(id) },
  fetchInvite: async (code) => ({ guild: { id: code === 'ourserver' ? GUILD : '555' } }),
  on: (ev, fn) => {
    if (!handlers.has(ev)) handlers.set(ev, []);
    handlers.get(ev).push(fn);
  },
};
const emit = async (ev, ...args) => {
  for (const fn of handlers.get(ev) ?? []) await fn(...args);
};
const meUser = fakeUser(client.user.id, { bot: true, username: 'Da Trenches' });
guild.members.me = fakeMember(meUser, { perms: ME_PERMS, position: 100 });
staffGuild.members.me = fakeMember(fakeUser(staffClient.user.id, { bot: true, username: 'DTRZ Staff' }), { perms: ME_PERMS, position: 100, g: staffGuild });

// selected: the users picked in a form's user menus ({ leader: [user] })
function fakeInteraction({ user, g = guild, c = client, member = g.members.cache.get(user.id), options = {}, channel = null, ephemeralMessage = false, messageId = 'm0', values, fields = null, selected = null, kind = null } = {}) {
  const i = {
    user, member, guild: g, guildId: g.id, client: c, channel, channelId: channel?.id ?? null, values, replies: [], updates: [], edits: [], modals: [], deferred: false, replied: false,
    isButton: () => kind === 'button',
    isAnySelectMenu: () => kind === 'select',
    showModal: async (modal) => { i.modals.push(modal); },
    fields: {
      getTextInputValue: (id) => {
        if (!fields || !(id in fields)) throw new Error(`No field ${id}`);
        return fields[id];
      },
      getSelectedUsers: (id) => (selected?.[id] ? new Collection(selected[id].map((u) => [u.id, u])) : null),
    },
    memberPermissions: member?.permissions,
    message: { id: messageId, flags: new MessageFlagsBitField(ephemeralMessage ? MessageFlags.Ephemeral : 0) },
    options: {
      getSubcommand: () => null,
      getUser: (n) => options[n] ?? null,
      getMember: (n) => (options[n] ? g.members.cache.get(options[n].id) ?? null : null),
      getString: (n) => options[n] ?? null,
      getInteger: (n) => options[n] ?? null,
      getNumber: (n) => options[n] ?? null,
      getBoolean: (n) => options[n] ?? null,
      getChannel: (n) => options[n] ?? null,
      getRole: (n) => options[n] ?? null,
      getAttachment: (n) => options[n] ?? null,
    },
  };
  i.reply = async (p) => { i.replies.push(p); i.replied = true; };
  i.update = async (p) => { i.updates.push(p); };
  i.deferReply = async (o) => {
    i.deferred = true;
    i.deferOptions = o ?? null; // { flags: Ephemeral } = only they see it
  };
  i.deferUpdate = async () => { i.deferred = true; };
  i.editReply = async (p) => { i.edits.push(p); i.replied = true; };
  i.followUp = async (p) => { i.replies.push(p); };
  return i;
}

// register the bot's event listeners on the fake client
for (const m of [branding, invites, discordLogs, welcome, automod, honeypot, verification, tickets, sticky, reactionRoles, restart, vouch]) m.register(client);

// ── Components V2 validator ───────────────────────────────────
function validateV2(body, { webhook = false, files = [] } = {}) {
  const errors = [];
  if (!(Number(body.flags) & MessageFlags.IsComponentsV2)) errors.push('missing IS_COMPONENTS_V2 flag');
  if (body.content) errors.push('content is not allowed with Components V2');
  if (body.embeds?.length) errors.push('embeds are not allowed with Components V2');
  let count = 0;
  let text = 0;
  const walk = (c, parent) => {
    count++;
    switch (c.type) {
      case 17:
        if (parent) errors.push('container inside container');
        if (c.accent_color != null && !(Number.isInteger(c.accent_color) && c.accent_color >= 0 && c.accent_color <= 0xffffff)) errors.push('bad accent colour');
        if (!c.components?.length) errors.push('empty container');
        for (const x of c.components ?? []) {
          if (![1, 9, 10, 12, 13, 14].includes(x.type)) errors.push(`type ${x.type} not allowed in a container`);
          walk(x, c);
        }
        break;
      case 10:
        if (!c.content?.length) errors.push('empty text display');
        text += c.content?.length ?? 0;
        break;
      case 9:
        if (!(c.components?.length >= 1 && c.components.length <= 3)) errors.push('section needs 1-3 text displays');
        for (const x of c.components ?? []) {
          if (x.type !== 10) errors.push('section child must be a text display');
          walk(x, c);
        }
        if (!c.accessory) errors.push('section without accessory');
        else {
          if (![2, 11].includes(c.accessory.type)) errors.push('section accessory must be a button or thumbnail');
          walk(c.accessory, c);
        }
        break;
      case 11:
        if (!/^https?:\/\//.test(c.media?.url ?? '')) errors.push(`bad thumbnail url ${c.media?.url}`);
        break;
      case 12:
        if (!(c.items?.length >= 1 && c.items.length <= 10)) errors.push('gallery needs 1-10 items');
        for (const it of c.items ?? []) {
          const u = it.media?.url ?? '';
          if (u.startsWith('attachment://')) {
            if (!files.includes(u.slice(13))) errors.push(`gallery image ${u} was not uploaded`);
          } else if (!/^https?:\/\//.test(u)) errors.push('bad gallery url');
        }
        break;
      case 13: {
        const u = c.file?.url ?? '';
        if (!u.startsWith('attachment://')) errors.push('file component must use attachment://');
        else if (!files.includes(u.slice(13))) errors.push(`file ${u} was not uploaded`);
        break;
      }
      case 14:
        if (![1, 2].includes(c.spacing ?? 1)) errors.push('bad separator spacing');
        break;
      case 1:
        if (!(c.components?.length >= 1 && c.components.length <= 5)) errors.push('action row needs 1-5 components');
        if (c.components?.some((x) => x.type !== 2) && c.components.length !== 1) errors.push('a select menu must be alone in its row');
        for (const x of c.components ?? []) walk(x, c);
        break;
      case 3: // string select
      case 5: // user select
      case 6: // role select
      case 7: // mentionable select
      case 8: // channel select
        if (!c.custom_id || c.custom_id.length > 100) errors.push('select custom_id missing/too long');
        if (c.placeholder?.length > 150) errors.push('select placeholder too long');
        if (c.type === 3 && !(c.options?.length >= 1 && c.options.length <= 25)) errors.push('string select needs 1-25 options');
        if (c.type === 3) {
          for (const o of c.options ?? []) {
            if (!o.label || o.label.length > 100 || !o.value || o.value.length > 100 || o.description?.length > 100) errors.push(`bad select option ${o.value}`);
          }
        }
        if (webhook) errors.push('interactive select in a webhook message');
        break;
      case 2:
        if (c.style === 5) {
          if (!c.url || c.custom_id) errors.push('link button needs a url and no custom_id');
          if (c.url?.length > 512) errors.push(`link button url too long (${c.url.length})`);
        } else {
          if (!c.custom_id || c.custom_id.length > 100) errors.push('button custom_id missing/too long');
          if (webhook) errors.push('interactive button in a webhook message');
        }
        if (!c.label && !c.emoji) errors.push('button needs a label or emoji');
        if (c.label?.length > 80) errors.push('button label too long');
        break;
      default:
        errors.push(`unknown component type ${c.type}`);
    }
  };
  for (const c of body.components ?? []) {
    if (![1, 9, 10, 12, 13, 14, 17].includes(c.type)) errors.push(`type ${c.type} not allowed at top level`);
    walk(c, null);
  }
  if (count > 40) errors.push(`${count} components (max 40)`);
  if (text > 4000) errors.push(`${text} characters of text (max 4000)`);
  for (const m of JSON.stringify(body).matchAll(/<a?:([^:<>]*):([^<>]*)>/g)) {
    if (!/^\w{2,32}$/.test(m[1]) || !/^\d+$/.test(m[2])) errors.push(`bad emoji markup ${m[0]}`);
  }
  return { errors, count, text };
}

const fakeTarget = { client: { options: { allowedMentions: { parse: [] } } }, messages: { resolveId: (m) => (typeof m === 'string' ? m : m?.id) } };
const body = (options) => new MessagePayload(fakeTarget, options).resolveBody().body;
// kept: files the message already has (an edit that doesn't upload the banner again)
function check(options, label = 'payload', { kept = [] } = {}) {
  assert.ok(options, `${label}: nothing was sent`);
  const b = body(options);
  const { errors } = validateV2(b, { files: [...(options.files ?? []).map((f) => f.name), ...kept] });
  assert.deepEqual(errors, [], `${label}: ${errors.join('; ')}`);
  return b;
}
function textOf(b) {
  const out = [];
  const walk = (c) => {
    if (c.type === 10) out.push(c.content);
    (c.components ?? []).forEach(walk);
    if (c.accessory) walk(c.accessory);
  };
  (b.components ?? []).forEach(walk);
  return out.join('\n');
}

async function parseHit(hit) {
  const ct = hit.headers['content-type'] ?? '';
  if (ct.startsWith('multipart/form-data')) {
    const form = await new Response(hit.body, { headers: { 'content-type': ct } }).formData();
    const files = [];
    const fileText = {};
    for (const [k, v] of form.entries()) {
      if (k.startsWith('files[')) {
        files.push(v.name);
        fileText[v.name] = await v.text();
      }
    }
    return { payload: JSON.parse(form.get('payload_json')), files, fileText };
  }
  return { payload: JSON.parse(hit.body.toString('utf8')), files: [], fileText: {} };
}
async function checkHit(hit) {
  const u = new URL(hit.url, 'http://x');
  assert.equal(u.searchParams.get('with_components'), 'true', 'webhook call must use with_components=true');
  assert.equal(u.searchParams.get('wait'), 'true');
  const parsed = await parseHit(hit);
  const { errors } = validateV2(parsed.payload, { webhook: true, files: parsed.files });
  assert.deepEqual(errors, [], `webhook log: ${errors.join('; ')}`);
  return { ...parsed, url: hit.url, text: textOf(parsed.payload) };
}
async function waitFor(fn, ms = 6000) {
  const end = Date.now() + ms;
  while (!fn() && Date.now() < end) await sleep(20);
  return fn();
}
async function hitsAfter(before, n, ms = 8000) {
  await waitFor(() => hooks.hits.length >= before + n, ms);
  assert.ok(hooks.hits.length >= before + n, `expected ${n} webhook log(s), got ${hooks.hits.length - before}`);
  const out = [];
  for (const h of hooks.hits.slice(before, before + n)) out.push(await checkHit(h));
  return out;
}
const joined = (hits) => hits.map((h) => h.text).join('\n');
async function settle(quiet = 250, max = 6000) {
  const end = Date.now() + max;
  let last = hooks.hits.length;
  let since = Date.now();
  while (Date.now() < end) {
    await sleep(40);
    if (hooks.hits.length !== last) {
      last = hooks.hits.length;
      since = Date.now();
    } else if (Date.now() - since >= quiet) return;
  }
}

const results = [];
async function test(name, fn) {
  await settle();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ok    ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log(`  FAIL  ${name}\n        ${String(err?.stack ?? err).split('\n').slice(0, 5).join('\n        ')}`);
  }
}

const general_ = fakeChannel(undefined, 'general');
const chatter = (opts) => fakeMember(fakeUser(), opts);
async function say(member, content, extra = {}) {
  const msg = fakeMessage({ author: member.user, member, channel: extra.channel ?? general_, content, ...extra });
  await emit(Events.MessageCreate, msg);
  return msg;
}
const admin = () => chatter({ perms: [PermissionFlagsBits.Administrator], position: 50 });

console.log('\nDa Trenches bots — offline tests\n');

// ── 1. Basics ─────────────────────────────────────────────────
await test('util: durations, quoting, progress bar', () => {
  assert.equal(util.parseDuration('1h30m'), 5_400_000);
  assert.equal(util.parseDuration('2d'), 172_800_000);
  assert.equal(util.parseDuration('soon'), null);
  assert.equal(util.dur(93_784_000), '1d 2h');
  assert.ok(util.quote('a```b').includes('`​``'));
  assert.equal(util.bar(5, 10, 10), '▰▰▰▰▰▱▱▱▱▱');
});

await test('emojis: every PNG is uploaded as an application emoji (main bot)', async () => {
  app.emojis.list.set('810000000000000001', { id: '810000000000000001', name: 'p_warning', delete: async () => {} });
  const res = await emojis.syncEmojis(client, { set: 'main' });
  assert.equal(res.total, EMOJI_COUNT);
  assert.equal(res.created, EMOJI_COUNT - 1, 'the one that already existed is reused');
  assert.equal(emojis.e('warning'), '<:p_warning:810000000000000001>');
  assert.match(emojis.e('crown'), /^<:p_crown:8\d+>$/);
  assert.equal(emojis.eObj('trap').name, 'p_trap');
  assert.match(emojis.eUrl('chat'), /^https:\/\/cdn\.discordapp\.com\/emojis\/\d+\.png\?size=128$/);
});

await test('staff bot: gets its own copy of the same emojis, then logs start flowing', async () => {
  const res = await emojis.syncEmojis(staffClient, { set: 'logs' });
  assert.equal(res.total, EMOJI_COUNT);
  const staffCrown = emojis.withEmojiSet('logs', () => emojis.e('crown'));
  assert.match(staffCrown, /^<:p_crown:7\d+>$/, 'staff bot uses its own emoji IDs');
  assert.notEqual(staffCrown, emojis.e('crown'));
  const swapped = emojis.retarget({ content: `${emojis.e('crown')} hi`, emoji: emojis.eObj('trap') }, 'logs');
  assert.equal(swapped.content, `${staffCrown} hi`);
  assert.match(swapped.emoji.id, /^7/);
  logs.logsBotReady(staffClient);
});

await test('bot split: main bot has no /logs or /fivem; staff bot has /logs, /lookup, /fivem, /changelog and /setup verify', () => {
  const names = (mods) => mods.flatMap((m) => m.commands ?? []).map((c) => c.toJSON().name);
  assert.ok(!names(mainModules).includes('logs'));
  assert.ok(!names(mainModules).includes('fivem'));
  assert.ok(!names(mainModules).includes('changelog'), 'changelogs are written in the staff Discord');
  assert.ok(names(mainModules).includes('rules'));
  assert.deepEqual(names(staffModules).sort(), ['changelog', 'fivem', 'help', 'logs', 'lookup', 'setup']);
  const staffSetup = staffModules.flatMap((m) => m.commands ?? []).map((c) => c.toJSON()).find((c) => c.name === 'setup');
  assert.deepEqual(staffSetup.options.map((o) => o.name), ['verify', 'staffapps'], 'the staff bot\'s /setup: verify, and where staff applications go');
  const mainSetup = mainModules.flatMap((m) => m.commands ?? []).map((c) => c.toJSON()).find((c) => c.name === 'setup');
  assert.ok(mainSetup.options.some((o) => o.name === 'staffapps'), 'the main bot\'s /setup posts the staff application panel');
  // each bot's routes stay apart: the staff panel's buttons are sverify:…, the main bot's verify:…; staff applications
  // are sapp:… on the main bot's panel and sappr:… on the staff bot's cards
  const prefixes = (mods) => mods.flatMap((m) => Object.keys(m.onComponent ?? {}));
  assert.ok(prefixes(staffModules).includes('sverify') && !prefixes(staffModules).includes('verify'));
  assert.ok(prefixes(mainModules).includes('verify') && !prefixes(mainModules).includes('sverify'));
  assert.ok(prefixes(mainModules).includes('sapp') && !prefixes(mainModules).includes('sappr'));
  assert.ok(prefixes(staffModules).includes('sappr') && !prefixes(staffModules).includes('sapp'));
});

await test('Card: never exceeds 40 components or 4000 characters', () => {
  const card = new ui.Card();
  for (let n = 0; n < 30; n++) card.section(`row ${n} ${'x'.repeat(400)}`, { thumbnail: 'https://cdn.discordapp.com/embed/avatars/0.png' });
  for (let n = 0; n < 30; n++) card.sep();
  card.footer('footer');
  check(ui.v2(card), 'huge card');
});

// ── 2. Log delivery ───────────────────────────────────────────
await test('logs: webhook delivery is Components V2 with the log type\'s name + emoji avatar', async () => {
  db.logs.all = { webhook: HOOK('all') };
  const before = hooks.hits.length;
  await logs.sendLog(client, 'messages', logs.logCard('messages', 'Hello', 'chat').text('Test body'));
  const [hit] = await hitsAfter(before, 1);
  assert.equal(hit.payload.flags, MessageFlags.IsComponentsV2);
  assert.equal(hit.payload.username, 'Da Trenches • Deleted Messages');
  assert.match(hit.payload.avatar_url, /cdn\.discordapp\.com\/emojis/);
  assert.deepEqual(hit.payload.allowed_mentions, { parse: [] });
  assert.equal(hit.payload.components[0].type, 17);
  assert.equal(hit.payload.components[0].accent_color, 0x8b5cf6);
});

await test('logs: waits and retries after a 429 rate limit', async () => {
  db.logs.voice = { webhook: HOOK('voice') };
  hooks.plan.push({ path: '/api/webhooks/voice/', status: 429 });
  const before = hooks.hits.length;
  await logs.sendLog(client, 'voice', logs.logCard('voice', 'Rate limited', 'voice').text('retry me'));
  await hitsAfter(before, 1);
  assert.equal(hooks.rateLimited, 1);
  delete db.logs.voice;
});

await test('logs: a deleted webhook falls back to its log channel (no log lost)', async () => {
  const fallback = fakeChannel(undefined, 'server-logs', ChannelType.GuildText, staffGuild);
  db.logs.server = { webhook: HOOK('dead'), channelId: fallback.id };
  hooks.plan.push({ path: '/api/webhooks/dead/', status: 404 });
  await logs.sendLog(client, 'server', logs.logCard('server', 'First', 'sliders').text('one'));
  await waitFor(() => fallback.sent.length === 1, 3000);
  await logs.sendLog(client, 'server', logs.logCard('server', 'Second', 'sliders').text('two'));
  assert.equal(fallback.sent.length, 2);
  fallback.sent.forEach((p, n) => check(p, `fallback log ${n}`));
  delete db.logs.server;
});

// ── 3. Discord server logs ────────────────────────────────────
await test('message logs: deleted (cached + uncached) and edited messages', async () => {
  const ch = fakeChannel(undefined, 'city-chat');
  const u = fakeUser();
  fakeMember(u);
  const m = fakeMessage({ author: u, channel: ch, content: 'secret message', attachments: [{ id: '1', name: 'pic.png', proxyURL: 'https://media.discordapp.net/x/pic.png', size: 20480 }] });
  const before = hooks.hits.length;
  await emit(Events.MessageDelete, m);
  await emit(Events.MessageDelete, { id: snow(), partial: true, guild, channelId: ch.id, author: null });
  const old = { ...m, partial: false, content: 'before text' };
  const edited = fakeMessage({ author: u, channel: ch, content: 'after text' });
  await emit(Events.MessageUpdate, old, edited);
  const hits = await hitsAfter(before, 3);
  const t = joined(hits);
  assert.ok(t.includes('secret message') && t.includes('pic.png'));
  assert.ok(t.includes('wasn\'t cached'));
  assert.ok(t.includes('before text') && t.includes('after text'));
  assert.ok(JSON.stringify(hits.map((h) => h.payload)).includes('"style":5'), 'edit log has a link button');
});

await test('message logs: bulk delete uploads a .txt transcript', async () => {
  const ch = fakeChannel(undefined, 'general-2');
  const u = fakeUser();
  fakeMember(u);
  const msgs = new Collection();
  for (let n = 0; n < 5; n++) {
    const m = fakeMessage({ author: u, channel: ch, content: `spam ${n}` });
    msgs.set(m.id, m);
  }
  const before = hooks.hits.length;
  await emit(Events.MessageBulkDelete, msgs, ch);
  const [hit] = await hitsAfter(before, 1);
  assert.deepEqual(hit.files, ['transcript.txt']);
  assert.ok(hit.text.includes('Bulk Delete'));
  assert.ok(hit.fileText['transcript.txt'].includes('spam 4'));
});

await test('member logs: join with invite tracking, role/nickname/timeout changes, leave', async () => {
  guild.invites.list = new Collection([['abc', { code: 'abc', uses: 3, inviterId: '42' }]]);
  await discordLogs.ready(client);
  await invites.ready(client); // invite tracking loads the server's invites
  guild.invites.list = new Collection([['abc', { code: 'abc', uses: 4, inviterId: '42' }]]);
  const u = fakeUser(undefined, { createdTimestamp: Date.now() - 2 * 864e5, avatar: null });
  const member = fakeMember(u);
  let before = hooks.hits.length;
  await emit(Events.GuildMemberAdd, member);
  const [join] = await hitsAfter(before, 1);
  assert.ok(join.text.includes('`abc` by <@42>'), 'shows which invite was used');
  assert.ok(join.text.includes('New account'));

  const adminRole = fakeRole(snow(), 'Admin', [PermissionFlagsBits.Administrator], 10);
  const oldM = { ...member, roles: { ...member.roles, cache: new Collection(member.roles.cache) } };
  member.nickname = 'Sneaky';
  member.roles.cache.set(adminRole.id, adminRole);
  member.communicationDisabledUntilTimestamp = Date.now() + 3_600_000;
  before = hooks.hits.length;
  await emit(Events.GuildMemberUpdate, oldM, member);
  const t = joined(await hitsAfter(before, 3));
  assert.ok(t.includes('Nickname Changed') && t.includes('Sneaky'));
  assert.ok(t.includes('Roles Updated') && t.includes('staff-level permissions'));
  assert.ok(t.includes('Member Timed Out'));

  before = hooks.hits.length;
  await emit(Events.GuildMemberRemove, member);
  const [leave] = await hitsAfter(before, 1);
  assert.ok(leave.text.includes('Member Left') && leave.text.includes(`<@&${adminRole.id}>`));
});

await test('voice logs: join, move + stream, leave with time spent', async () => {
  const m = chatter();
  const vc1 = fakeChannel(undefined, 'Patrol 1', ChannelType.GuildVoice);
  const vc2 = fakeChannel(undefined, 'Patrol 2', ChannelType.GuildVoice);
  const st = (ch, extra = {}) => ({ member: m, guild, channelId: ch?.id ?? null, channel: ch ?? null, serverMute: false, serverDeaf: false, streaming: false, selfVideo: false, ...extra });
  const before = hooks.hits.length;
  await emit(Events.VoiceStateUpdate, st(null), st(vc1));
  await emit(Events.VoiceStateUpdate, st(vc1), st(vc2, { streaming: true }));
  await emit(Events.VoiceStateUpdate, st(vc2, { streaming: true }), st(null));
  const t = joined(await hitsAfter(before, 3));
  assert.ok(t.includes('Joined Voice') && t.includes('Switched Voice Channel') && t.includes('Started streaming') && t.includes('Left Voice'));
});

await test('message + member logs: ghost pings (deleted or edited out), a rejoin shows their history, voice says who else is there', async () => {
  const ch = fakeChannel(undefined, 'city-chat-2');
  const u = fakeUser();
  fakeMember(u);
  const target = fakeUser();
  fakeMember(target);
  const pinged = (content) => fakeMessage({ author: u, channel: ch, content, mentions: [target] });
  let before = hooks.hits.length;
  await emit(Events.MessageDelete, pinged(`<@${target.id}> get on`));
  const old = pinged(`<@${target.id}> look at this`);
  await emit(Events.MessageUpdate, old, { ...old, content: 'look at this', mentions: { users: new Collection(), roles: new Collection(), everyone: false } });
  const plain = fakeMessage({ author: u, channel: ch, content: 'no pings here' });
  await emit(Events.MessageDelete, plain);
  const three = await hitsAfter(before, 3);
  let t = joined(three);
  assert.ok(t.includes('Ghost Ping') && t.includes(`**Ghost ping:** they pinged <@${target.id}>`), 'a ping deleted seconds later');
  assert.ok(t.includes(`**Ghost ping:** the edit took out a ping to <@${target.id}>`) && t.includes('Ghost Ping (edited out)'), 'a ping edited out');
  const normal = three.filter((h) => h.text.includes('Message Deleted'));
  assert.ok(normal.length === 1 && normal[0].text.includes('no pings here') && !normal[0].text.includes('Ghost'), 'a deleted message without pings is a normal delete');
  // each goes to its own channel: both ghost pings to 👻》ghost-pings, the normal delete to 🗑️》deleted-messages
  assert.equal(three.filter((h) => h.text.includes('Ghost Pings •')).length, 2, 'the ghost pings are in the Ghost Pings log');
  assert.ok(normal[0].text.includes('Deleted Messages •'), 'the normal delete is in the Deleted Messages log');
  assert.ok(/account \d+\w* old • in the server \d/.test(t), 'who the author is (account age, time in the server)');

  // leaves within minutes, comes back: the rejoin says how often and when they left
  const joiner = fakeMember(fakeUser());
  joiner.joinedTimestamp = Date.now() - 90_000;
  joiner.joinedAt = new Date(joiner.joinedTimestamp);
  before = hooks.hits.length;
  await emit(Events.GuildMemberAdd, joiner);
  await emit(Events.GuildMemberRemove, joiner);
  await emit(Events.GuildMemberAdd, joiner);
  t = joined(await hitsAfter(before, 3));
  assert.ok(t.includes('Member Joined') && t.includes('Member Left') && t.includes('Member Rejoined'));
  assert.ok(t.includes('**Left within') && t.includes('of joining'), 'left soon after joining');
  assert.ok(t.includes('their 2nd time joining') && t.includes('gone'), 'rejoin with when they left');
  assert.deepEqual([db.members[joiner.id].joins, db.members[joiner.id].leaves], [2, 1]);

  // voice: who they joined, who is still there when they leave
  const friend = chatter();
  const vm = chatter();
  const vc = fakeChannel(undefined, 'Squad VC', ChannelType.GuildVoice);
  vc.members.set(friend.id, friend);
  vc.members.set(vm.id, vm);
  const st = (c) => ({ member: vm, guild, channelId: c?.id ?? null, channel: c ?? null, serverMute: false, serverDeaf: false, streaming: false, selfVideo: false });
  before = hooks.hits.length;
  await emit(Events.VoiceStateUpdate, st(null), st(vc));
  vc.members.delete(vm.id);
  await emit(Events.VoiceStateUpdate, st(vc), st(null));
  t = joined(await hitsAfter(before, 2));
  assert.ok(t.includes(`with <@${friend.id}>`) && t.includes(`still there: <@${friend.id}>`));
});

await test('server logs: permission overwrite diff, dangerous role perms, settings, emojis, invites, threads', async () => {
  const ch = fakeChannel(undefined, 'rules');
  const staff = fakeRole(snow(), 'Staff', [], 5);
  const ow = (id, allow, deny) => ({ id, type: OverwriteType.Role, allow: new PermissionsBitField(allow), deny: new PermissionsBitField(deny) });
  const oldCh = { ...ch, permissionOverwrites: { cache: new Collection([[GUILD, ow(GUILD, [], [])]]) } };
  const newCh = {
    ...ch, name: 'rules-and-info',
    permissionOverwrites: { cache: new Collection([[GUILD, ow(GUILD, [], [PermissionFlagsBits.SendMessages])], [staff.id, ow(staff.id, [PermissionFlagsBits.ManageMessages], [])]]) },
  };
  const newRole = { ...staff, name: 'Senior Staff', permissions: new PermissionsBitField([PermissionFlagsBits.BanMembers, PermissionFlagsBits.ManageRoles]) };
  const before = hooks.hits.length;
  await emit(Events.ChannelUpdate, oldCh, newCh);
  await emit(Events.GuildRoleUpdate, staff, newRole);
  await emit(Events.GuildUpdate, { ...guild, name: 'Old Name' }, guild);
  await emit(Events.GuildEmojiCreate, { id: snow(), name: 'pepe', animated: false, guild, imageURL: () => 'https://cdn.discordapp.com/emojis/1.png' });
  await emit(Events.InviteCreate, { code: 'xyz', guild, channelId: ch.id, inviter: fakeUser(), inviterId: '1', uses: 0, maxUses: 5, expiresTimestamp: Date.now() + 864e5, temporary: false });
  await emit(Events.InviteDelete, { code: 'xyz', guild, channelId: ch.id });
  await emit(Events.ThreadCreate, { id: snow(), name: 'Help thread', guild, parentId: ch.id, ownerId: '1', toString: () => '<#t1>' }, true);
  const t = joined(await hitsAfter(before, 7));
  assert.ok(t.includes('rules-and-info'));
  assert.ok(t.includes('Send Messages') && t.includes('Manage Messages'), 'permission diff lists the changed permissions');
  assert.ok(t.includes('Dangerous permissions granted'));
  assert.ok(t.includes('Server Settings Changed') && t.includes('Emoji Added') && t.includes('Invite Created') && t.includes('Thread Created'));
});

await test('audit log: finds who deleted a message, skips the bot\'s own bans', async () => {
  guild.members.me.permissions = new PermissionsBitField(ME_PERMS | PermissionFlagsBits.ViewAuditLog);
  const ch = fakeChannel();
  const author = fakeUser();
  fakeMember(author);
  const mod = fakeUser();
  guild.audit = new Collection([['e1', {
    id: 'e1', action: AuditLogEvent.MessageDelete, targetId: author.id, executor: mod, executorId: mod.id,
    createdTimestamp: Date.now() - 3_600_000, extra: { channel: { id: ch.id }, count: 1 },
  }]]);
  const before = hooks.hits.length;
  await emit(Events.MessageDelete, fakeMessage({ author, channel: ch, content: 'first' })); // primes the counter
  guild.audit.get('e1').extra.count = 2; // a moderator deleted another one
  await emit(Events.MessageDelete, fakeMessage({ author, channel: ch, content: 'second' }));
  const [h1, h2] = await hitsAfter(before, 2);
  assert.ok(h1.text.includes('The author themselves'));
  assert.ok(h2.text.includes(`**Deleted by:** ${mod}`));

  const victim = fakeUser();
  guild.audit = new Collection([['b1', { id: 'b1', action: AuditLogEvent.MemberBanAdd, targetId: victim.id, executor: meUser, executorId: client.user.id, createdTimestamp: Date.now(), reason: 'x' }]]);
  const n0 = hooks.hits.length;
  await emit(Events.GuildBanAdd, { guild, user: victim, reason: null });
  await sleep(300);
  assert.equal(hooks.hits.length, n0, 'bans done by the bot are logged by the feature that did them, not twice');

  // channels the STAFF bot creates (its log channels) aren't logged as server changes either
  const made = fakeChannel(undefined, 'staff-made');
  guild.audit = new Collection([['c1', { id: 'c1', action: AuditLogEvent.ChannelCreate, targetId: made.id, executor: staffClient.user, executorId: staffClient.user.id, createdTimestamp: Date.now() }]]);
  await emit(Events.ChannelCreate, made);
  await sleep(300);
  assert.equal(hooks.hits.length, n0, 'staff bot setup is not logged as a server change');
  guild.members.me.permissions = new PermissionsBitField(ME_PERMS);
  guild.audit = new Collection();
});

// ── 4. AutoMod ────────────────────────────────────────────────
await test('automod: lookalike scam domain is deleted + user timed out + logged', async () => {
  const m = chatter();
  const before = hooks.hits.length;
  const msg = await say(m, 'claim your gift here https://dlscord-gift.ru/claim');
  assert.ok(msg.deleted);
  assert.equal(m.timeouts.length, 1);
  const [log] = await hitsAfter(before, 1);
  assert.ok(log.text.includes('Scams & Phishing') && log.text.includes('dlscord-gift.ru'));
  check(general_.sent.at(-1), 'automod channel notice');
});

await test('automod: real Discord/Steam links and normal chat are left alone', async () => {
  const m = chatter();
  for (const text of [
    'anyone want to do a bank heist later? meet at legion square',
    'gift link https://discord.gift/AbCdEf123',
    'my profile https://steamcommunity.com/id/someone',
    'check https://discord.com/channels/1/2/3',
  ]) {
    const msg = await say(m, text);
    assert.equal(msg.deleted, false, `wrongly removed: ${text}`);
  }
});

await test('automod: spam burst is bulk-deleted and timed out', async () => {
  const m = chatter();
  for (let n = 0; n < 6; n++) await say(m, `buy now ${n}`);
  assert.ok(general_.bulk.some((ids) => ids.length === 6), 'all 6 spam messages removed');
  assert.equal(m.timeouts.length, 1);
});

await test('automod: duplicates, l33t blocked words, foreign invites, mass mentions, caps', async () => {
  const dup = chatter();
  for (let n = 0; n < 3; n++) await say(dup, 'join my crew');
  assert.ok(general_.bulk.some((ids) => ids.length === 3));

  db.automod.badWords = ['noob'];
  const w = chatter();
  assert.ok((await say(w, 'you are such a n00b lol')).deleted);
  assert.equal(db.warnings[w.id]?.length, 1);

  const inv = chatter();
  assert.equal((await say(inv, 'join us discord.gg/ourserver')).deleted, false, 'own invite allowed');
  assert.ok((await say(chatter(), 'better server: discord.gg/otherplace')).deleted, 'foreign invite removed');

  const mm = chatter();
  assert.ok((await say(mm, 'hey', { mentions: Array.from({ length: 5 }, () => fakeUser()) })).deleted);
  assert.equal(mm.timeouts.length, 1);

  const caps = chatter();
  assert.ok((await say(caps, 'WHY IS NOBODY ANSWERING MY QUESTION')).deleted);
  assert.equal(caps.timeouts.length, 0, 'caps only deletes');
});

await test('automod: staff are exempt', async () => {
  const staff = chatter({ perms: [PermissionFlagsBits.ManageMessages] });
  assert.equal((await say(staff, 'FREE NITRO https://dlscord-gift.ru')).deleted, false);
});

await test('automod panel: renders within limits and toggles filters (staff only)', async () => {
  const a = admin();
  const i = fakeInteraction({ user: a.user });
  await automod.onCommand['automod.panel'](i, client);
  check(i.replies[0], 'automod panel');
  const t = fakeInteraction({ user: a.user });
  await automod.onComponent.am(t, client, ['toggle', 'links']);
  assert.equal(db.automod.filters.links.enabled, true);
  check(t.updates[0], 'panel after toggle');
  const nope = fakeInteraction({ user: chatter().user });
  await automod.onComponent.am(nope, client, ['master']);
  assert.equal(db.automod.enabled, true, 'non-staff cannot turn AutoMod off');
  db.automod.filters.links.enabled = false;
});

// ── 5. Honeypot ───────────────────────────────────────────────
await test('honeypot: setup creates #honeypot and posts the warning panel', async () => {
  const i = fakeInteraction({ user: admin().user, options: { action: 'kick' } });
  await honeypot.onCommand['honeypot.setup'](i, client);
  const ch = channels.get(db.honeypot.channelId);
  assert.equal(ch.name, 'honeypot');
  const t = textOf(check(ch.sent[0], 'honeypot panel'));
  assert.ok(t.includes('Honeypot Channel') && t.includes('This is a honeypot channel.') && t.includes('**kicked**'));
  check(i.edits[0], 'setup reply');
});

await test('honeypot: compromised account is DMed, its spam cleaned up, and kicked', async () => {
  const hp = channels.get(db.honeypot.channelId);
  const victim = chatter();
  const spamElsewhere = await say(victim, 'free gifts https://scam.example');
  const before = hooks.hits.length;
  const dmsBefore = dms.length;
  const bait = fakeMessage({ author: victim.user, member: victim, channel: hp, content: '@everyone free nitro https://dlscord.gift-scam.ru' });
  await emit(Events.MessageCreate, bait);
  assert.ok(bait.deleted);
  assert.ok(victim.kicked?.startsWith('Honeypot'));
  assert.ok(general_.bulk.some((ids) => ids.includes(spamElsewhere.id)), 'recent spam in other channels removed');
  assert.equal(dms.length, dmsBefore + 1);
  check(dms.at(-1).payload, 'honeypot DM');
  assert.equal(db.honeypot.caught, 1);
  const [log] = await hitsAfter(before, 1);
  assert.ok(log.text.includes('Honeypot • Kicked') && log.text.includes('Recent messages cleaned up:** 1'));
});

await test('honeypot: staff ignored, webhooks deleted, softban = ban + unban', async () => {
  const hp = channels.get(db.honeypot.channelId);
  const staff = chatter({ perms: [PermissionFlagsBits.ManageGuild] });
  const s = fakeMessage({ author: staff.user, member: staff, channel: hp, content: 'testing' });
  await emit(Events.MessageCreate, s);
  assert.ok(s.deleted);
  assert.equal(staff.kicked, null);
  const hookMsg = fakeMessage({ author: fakeUser(undefined, { bot: true }), member: null, channel: hp, content: 'webhook spam', webhookId: '123' });
  await emit(Events.MessageCreate, hookMsg);
  assert.ok(hookMsg.deleted);
  db.honeypot.action = 'softban';
  const v = chatter();
  guild.bans.calls.length = 0;
  await emit(Events.MessageCreate, fakeMessage({ author: v.user, member: v, channel: hp, content: 'hi' }));
  assert.deepEqual(guild.bans.calls.map((c) => c[0]), ['create', 'remove']);
  assert.equal(guild.bans.calls[0][2].deleteMessageSeconds, 86_400);
  db.honeypot.action = 'kick';
});

// ── 6. Verification ───────────────────────────────────────────
const POOL = { crown: 'crown', heart: 'heart', bolt: 'lightning bolt', sparkle: 'sparkle', gamepad: 'game controller', key: 'key', cube: 'box', megaphone: 'megaphone', clock: 'clock', mail: 'envelope', skull: 'skull', lock: 'padlock', calendar: 'calendar' };
function solve(b) {
  const wanted = /Click the \*\*(.+?)\*\* below/.exec(textOf(b))[1];
  const key = Object.keys(POOL).find((k) => POOL[k] === wanted);
  const row = b.components[0].components.find((c) => c.type === 1);
  // p_ = the purple bots' icons, r_ = the faction bot's red ones
  return { idx: row.components.findIndex((btn) => btn.emoji.name.replace(/^[pr]_/, '') === key), ids: row.components.map((btn) => btn.custom_id) };
}
const pickArgs = (customId) => customId.split(':').slice(1);
let verified;

await test('verification: wrong answer, retry, right answer gives the role', async () => {
  const verifyCh = fakeChannel(undefined, 'verify');
  verified = fakeRole(snow(), 'Verified', [], 2);
  const setup = fakeInteraction({ user: admin().user, options: { channel: verifyCh, role: verified } });
  await verification.onCommand['setup.verify'](setup, client);
  check(verifyCh.sent[0], 'verify panel');
  check(setup.edits[0], 'setup reply');

  const newbie = chatter();
  const start = fakeInteraction({ user: newbie.user });
  await verification.onComponent.verify(start, client, ['start']);
  assert.ok(start.replies[0].flags & MessageFlags.Ephemeral, 'challenge is only visible to the user');
  const first = solve(check(start.replies[0], 'challenge'));
  assert.ok(first.idx >= 0);
  const w = fakeInteraction({ user: newbie.user, ephemeralMessage: true });
  await verification.onComponent.verify(w, client, pickArgs(first.ids[(first.idx + 1) % first.ids.length]));
  assert.ok(textOf(check(w.updates[0], 'wrong answer')).includes('Not quite'));
  assert.equal(newbie.roles.cache.has(verified.id), false);

  const again = fakeInteraction({ user: newbie.user, ephemeralMessage: true });
  await verification.onComponent.verify(again, client, ['start']);
  const second = solve(check(again.updates[0], 'retry challenge'));
  const right = fakeInteraction({ user: newbie.user, ephemeralMessage: true });
  await verification.onComponent.verify(right, client, pickArgs(second.ids[second.idx]));
  assert.ok(newbie.roles.cache.has(verified.id), 'verified role given');
  assert.ok(textOf(check(right.edits[0], 'success')).includes('verified'));
});

await test('verification: 3 wrong answers lock you out; too-new accounts are blocked', async () => {
  const u = chatter();
  for (let n = 0; n < 3; n++) {
    const s = fakeInteraction({ user: u.user, ephemeralMessage: n > 0 });
    await verification.onComponent.verify(s, client, ['start']);
    const { idx, ids } = solve(body(n === 0 ? s.replies[0] : s.updates[0]));
    const w = fakeInteraction({ user: u.user, ephemeralMessage: true });
    await verification.onComponent.verify(w, client, pickArgs(ids[(idx + 1) % ids.length]));
  }
  const locked = fakeInteraction({ user: u.user });
  await verification.onComponent.verify(locked, client, ['start']);
  assert.ok(textOf(body(locked.replies[0])).includes('Too many wrong answers'));

  db.verify.minAccountAgeDays = 30;
  const young = fakeMember(fakeUser(undefined, { createdTimestamp: Date.now() - 864e5 }));
  const y = fakeInteraction({ user: young.user });
  await verification.onComponent.verify(y, client, ['start']);
  assert.ok(textOf(body(y.replies[0])).includes('Account too new'));
  db.verify.minAccountAgeDays = 0;
});

await test('verification log: who they are, the check, profile (badges, server tag, Nitro), invite, rejoins, FiveM, Low risk; the welcome has what\'s next + Connect', async () => {
  const inviter = fakeUser();
  const u = fakeUser(undefined, { avatar: 'a_9f1c', globalName: 'Big Tony', createdTimestamp: Date.now() - (3 * 365 + 70) * 864e5 });
  const member = fakeMember(u);
  Object.assign(member, { nickname: 'Tony', displayName: 'Tony', flags: { bitfield: 2 } }); // 2: finished onboarding
  // GET /users/:id has what discord.js leaves out (server tag, nameplate, Discord's spam flag); the fake client has no REST
  client.rest = {
    get: async (route) => {
      assert.equal(route, `/users/${u.id}`);
      return {
        id: u.id, avatar: u.avatar, banner: 'a_77', accent_color: null, public_flags: 4194304 | 64, // Active Developer, HypeSquad Bravery
        primary_guild: { identity_enabled: true, identity_guild_id: GUILD, tag: 'DTRP' },
        collectibles: { nameplate: { asset: 'x' } }, avatar_decoration_data: { asset: 'y' },
      };
    },
  };
  db.members[u.id] = { joins: 2, leaves: 1, firstJoin: Date.now() - 40 * 864e5, lastLeave: Date.now() - 5 * 864e5, lastJoin: member.joinedTimestamp };
  db.invites.joins[u.id] = { inviterId: inviter.id, code: 'trench1', at: Date.now(), fake: false };
  db.fivem.players['license:tony'] = {
    key: 'license:tony', discord: u.id, names: ['Tony Marino', 'Tony M'], joins: 6, playtimeMs: 9 * 36e5,
    firstSeen: Date.now() - 4 * 864e5, lastSeen: Date.now() - 36e5, actions: [],
  };
  const recent = (db.verify.recent ?? []).length;
  try {
    const before = hooks.hits.length;
    const s = fakeInteraction({ user: u });
    await verification.onComponent.verify(s, client, ['start']);
    const challenge = textOf(check(s.replies[0], 'challenge'));
    assert.ok(challenge.includes('Only you can see this') && challenge.includes('3 tries left'), challenge);
    const { idx, ids } = solve(body(s.replies[0]));
    await sleep(900); // a person reading the question: under 0.8s counts against them
    const right = fakeInteraction({ user: u, ephemeralMessage: true });
    await verification.onComponent.verify(right, client, pickArgs(ids[idx]));
    assert.ok(member.roles.cache.has(db.verify.roleId), 'verified');

    // what they see
    const done = check(right.edits[0], 'welcome card');
    const doneText = textOf(done);
    for (const part of ['You\'re verified!', 'Welcome to **Da Trenches**, **Tony**', `Verified member **#${db.verify.verified}**`, 'What\'s next', '**Jump in:**']) {
      assert.ok(doneText.includes(part), `welcome card: ${part}`);
    }
    assert.ok(JSON.stringify(done).includes('"url":"https://cfx.re/join/abc123"'), 'Connect button');

    // what staff see
    const [hit] = await hitsAfter(before, 1);
    const t = hit.text;
    for (const part of [
      'Member Verified', `Verified member **#${db.verify.verified}**`, '### Tony', 'display name **Big Tony**', '**3y 2mo old**',
      'Risk: Low', 'Looks fine:', 'own profile picture', 'right first time', '2 badges', 'invited by a member', 'plays in the city',
      ', **right first time**', `Got <@&${db.verify.roleId}>`, 'First pressed **Verify**',
      '**Avatar:** own picture, **animated**', '**Banner:** animated banner', '**Nitro**', 'avatar decoration', 'nameplate',
      '**Server tag:** `DTRP` (**this server\'s tag**', 'Active Developer', 'HypeSquad Bravery', '**Nickname here:** `Tony`',
      '**Discord says:** finished onboarding',
      `\`trench1\` by <@${inviter.id}>`, '**Joined 2 times**, left 1 time', '**Moderation:** clean',
      '`Tony Marino`', '9h played', 'aka Tony M', 'Before this: never tried to verify', `User ID ${u.id}`,
    ]) assert.ok(t.includes(part), `verify log is missing: ${part}\n${t}`);
    assert.ok(!t.includes('Risk: Medium') && !t.includes('Risk: High'));
    assert.equal(db.verify.people[u.id].verified.length, 1, 'their verification is remembered');
    assert.equal(db.verify.recent.length, recent + 1);

    // the staff bot's buttons (webhook posts drop them, so the card itself is checked)
    const ctx = await verifyLog.verifyContext(client, u, member);
    const card = JSON.stringify(check(ui.v2(verifyLog.verifyLogCard('verified', 'Member Verified', ctx, { solveMs: 2400, wrong: 0 })), 'verify log card'));
    assert.ok(card.includes(`"custom_id":"lg:u:${u.id}"`) && card.includes('"custom_id":"lg:p:license:tony"'), 'User info + Player history buttons');
  } finally {
    delete client.rest;
    delete db.fivem.players['license:tony'];
    delete db.invites.joins[u.id];
  }
});

await test('verification log: a brand-new account with no picture that Discord flags, rejoining and clicking instantly, rates High and gets locked out', async () => {
  const u = fakeUser(undefined, { avatar: null, createdTimestamp: Date.now() - 5 * 36e5 });
  fakeMember(u);
  client.rest = {
    get: async (route) => {
      if (route !== `/users/${u.id}`) throw new Error('Unknown User'); // anyone else: the log falls back to what discord.js has
      return { id: u.id, avatar: null, banner: null, accent_color: 0xff0000, public_flags: 1 << 20 }; // 1<<20: likely spammer
    },
  };
  db.members[u.id] = { joins: 3, leaves: 2, firstJoin: Date.now() - 864e5, lastLeave: Date.now() - 60_000, lastJoin: Date.now() - 30_000 };
  try {
    const before = hooks.hits.length;
    for (let n = 0; n < 3; n++) {
      const s = fakeInteraction({ user: u, ephemeralMessage: n > 0 });
      await verification.onComponent.verify(s, client, ['start']);
      const shown = body(n === 0 ? s.replies[0] : s.updates[0]);
      assert.ok(textOf(shown).includes(`${3 - n} ${n === 2 ? 'try' : 'tries'} left`), `tries left shown (${n})`);
      const { idx, ids } = solve(shown);
      const w = fakeInteraction({ user: u, ephemeralMessage: true });
      await verification.onComponent.verify(w, client, pickArgs(ids[(idx + 1) % ids.length]));
      const said = textOf(check(w.updates[0], 'wrong answer'));
      assert.ok(/That was the \*\*.+?\*\*, not the \*\*.+?\*\*\./.test(said), said);
      if (n < 2) assert.ok(said.includes(`**${2 - n}** ${n === 1 ? 'try' : 'tries'} left`), said);
      else assert.ok(said.includes('Too many wrong answers'), said);
    }
    const hits = await hitsAfter(before, 3);
    assert.ok(hits[0].text.includes('Verification Failed') && hits[0].text.includes('wrong answer **1/3**'), hits[0].text);
    assert.ok(/Asked for the \*\*.+?\*\*, clicked the \*\*.+?\*\*/.test(hits[0].text));
    const t = hits[2].text;
    for (const part of [
      'Verification Locked Out', 'wrong answer **3/3**', '**Locked out** until', 'Risk: High', 'brand-new account', 'no profile picture',
      'likely spammer', 'faster than a person can read the question', 'joined the server 3 times', '**Joined 3 times**, left 2 times',
      'Before this: 2 wrong answers', '**Avatar:** Discord\'s default', '**Banner:** colour `#ff0000`', '**Badges:** none',
      'no FiveM account has joined with this Discord linked yet', '**Account made**',
    ]) assert.ok(t.includes(part), `lockout log is missing: ${part}\n${t}`);
    assert.equal(hits[2].payload.components[0].accent_color, ui.Colors.magenta, 'High risk: magenta');
    assert.deepEqual([db.verify.people[u.id].fails, db.verify.people[u.id].lockouts], [3, 1]);

    // blocked as too new: logged before any check, with when they can verify
    db.verify.minAccountAgeDays = 7;
    const kid = fakeUser(undefined, { createdTimestamp: Date.now() - 2 * 864e5 });
    fakeMember(kid);
    const b2 = hooks.hits.length;
    await verification.onComponent.verify(fakeInteraction({ user: kid }), client, ['start']);
    const [young] = await hitsAfter(b2, 1);
    for (const part of ['Blocked: Account Too New', 'Stopped before the check', '**7 days** old', 'They can verify <t:', 'Risk: Medium']) {
      assert.ok(young.text.includes(part), `too-new log is missing: ${part}\n${young.text}`);
    }
    assert.equal(db.verify.people[kid.id].young, 1);
  } finally {
    delete client.rest;
    db.verify.minAccountAgeDays = 0;
  }
});

await test('verification panel: how it works, what opens up, rules link and live numbers', async () => {
  const saved = { ...db.rules };
  const savedStore = db.vouch.storeUrl;
  const rulesCh = snow();
  Object.assign(db.rules, { channelId: rulesCh, messageIds: ['555'] });
  db.vouch.storeUrl = 'https://shop.example.test'; // no STORE_URL: the whitelist's store link is used
  try {
    const p = check(ui.v2(verification.panel(guild)), 'verify panel');
    const t = textOf(p);
    for (const part of [
      'Welcome to Da Trenches', 'Verification required', '### How it works', `Read the rules in <#${rulesCh}>`, 'Press **Verify** below',
      '### Once you\'re in', 'Giveaways', '321 members', `${db.verify.verified} verified`, 'in the last 24h',
    ]) assert.ok(t.includes(part), `panel is missing: ${part}\n${t}`);
    const json = JSON.stringify(p);
    assert.ok(json.includes('"custom_id":"verify:start"'), 'Verify button');
    assert.ok(json.includes(`"url":"${rules.RULES_PAGE}"`) && json.includes('Read the rules'), 'the rules button opens the rules page');
    assert.ok(json.includes('"url":"https://shop.example.test"') && json.includes('"label":"Store"'), 'Store button');
  } finally {
    Object.assign(db.rules, saved);
    db.vouch.storeUrl = savedStore;
  }
});

// ── 7. Moderation ─────────────────────────────────────────────
await test('moderation: warn, warnings, timeout, kick, ban, case (with DMs + case logs)', async () => {
  const mod = admin();
  const target = chatter();
  const run = async (name, options) => {
    const i = fakeInteraction({ user: mod.user, options });
    await moderation.onCommand[name](i, client);
    return i;
  };
  const before = hooks.hits.length;
  let i = await run('warn', { user: target.user, reason: 'RDM in city' });
  assert.ok(textOf(check(i.edits[0], 'warn')).includes('Case #'));
  i = await run('warnings', { user: target.user });
  assert.ok(textOf(check(i.replies[0], 'warnings')).includes('RDM in city'));
  i = await run('timeout', { user: target.user, duration: 'banana' });
  assert.ok(textOf(body(i.replies[0])).includes('Check the duration'));
  i = await run('timeout', { user: target.user, duration: '1h30m', reason: 'cool down' });
  assert.equal(target.timeouts.at(-1)[0], 5_400_000);
  check(i.edits[0], 'timeout');
  // /timeout duration:off takes it away (replaces /untimeout)
  target.communicationDisabledUntilTimestamp = Date.now() + 5_400_000;
  i = await run('timeout', { user: target.user, duration: 'off' });
  assert.equal(target.timeouts.at(-1)[0], null);
  assert.ok(textOf(check(i.edits[0], 'timeout off')).includes('timeout'));
  target.communicationDisabledUntilTimestamp = null;
  // the duration box suggests lengths (and reads what you type)
  const ac = (focused) => ({ options: { getFocused: () => focused }, respond: async (list) => { ac.list = list; } });
  let a = ac('');
  await moderation.onAutocomplete.timeout(a);
  assert.ok(ac.list.some((o) => o.value === '1h') && ac.list.some((o) => o.value === 'off'));
  a = ac('45m');
  await moderation.onAutocomplete.timeout(a);
  assert.equal(ac.list[0].value, '45m', 'what you typed comes first');
  i = await run('kick', { user: target.user, reason: 'bye' });
  assert.ok(target.kicked);
  i = await run('ban', { user: target.user, reason: 'cheating', delete_messages: 86400 });
  assert.equal(guild.bans.calls.at(-1)[2].deleteMessageSeconds, 86_400);
  i = await run('case', { number: db.caseCounter });
  assert.ok(textOf(check(i.replies[0], 'case')).includes('Ban'));
  const self = await run('kick', { user: mod.user });
  assert.ok(textOf(body(self.replies[0])).includes('can\'t do that to yourself'));
  const t = joined(await hitsAfter(before, 5));
  assert.ok(t.includes('• Warn') && t.includes('• Timeout') && t.includes('• Kick') && t.includes('• Ban') && t.includes('• Timeout Removed'));
  assert.ok(dms.slice(-4).every((d) => d.to === target.id), 'the user was DMed for each action');

  // /case suggests recent cases; /warnings has a Clear button (replaces /clearwarnings)
  const caseAc = { options: { getFocused: () => String(db.caseCounter) }, respond: async (list) => { caseAc.list = list; } };
  await moderation.onAutocomplete.case(caseAc);
  assert.equal(caseAc.list[0].value, db.caseCounter);
  assert.match(caseAc.list[0].name, /^#\d+ Ban — /);
  i = await run('warnings', { user: target.user });
  const clearBtn = JSON.stringify(body(i.replies[0]));
  assert.ok(clearBtn.includes(`mod:clearwarns:${target.id}`));
  const clear = fakeInteraction({ user: mod.user });
  await moderation.onComponent.mod(clear, client, ['clearwarns', target.id]);
  assert.equal(db.warnings[target.id], undefined);
  assert.ok(textOf(check(clear.updates[0], 'warnings cleared')).includes('Cleared **1** warning'));
  const nope = fakeInteraction({ user: chatter().user });
  await moderation.onComponent.mod(nope, client, ['clearwarns', target.id]);
  assert.ok(textOf(body(nope.replies[0])).includes('No permission'), 'members can\'t press it');
});

await test('moderation: /unban suggests the ban list; right-click → Moderate warns, times out and bans with a form', async () => {
  const mod = admin();
  const banned = fakeUser(undefined, { username: 'griefer99', globalName: 'The Griefer' });
  guild.bans.list.set(banned.id, { user: banned, reason: 'Griefing' });
  const ac = { guild, guildId: GUILD, options: { getFocused: () => 'grief' }, respond: async (list) => { ac.list = list; } };
  await moderation.onAutocomplete.unban(ac);
  assert.deepEqual(ac.list, [{ name: 'The Griefer (@griefer99) — Griefing', value: banned.id }]);
  const u = fakeInteraction({ user: mod.user, options: { user: 'griefer99' } });
  await moderation.onCommand.unban(u, client);
  assert.equal(guild.bans.calls.at(-1)[0], 'remove');
  assert.equal(guild.bans.calls.at(-1)[1], banned.id, 'a typed name finds the banned user');
  check(u.edits[0], 'unban');
  guild.bans.list.delete(banned.id);

  const target = chatter();
  const menu = fakeInteraction({ user: mod.user });
  menu.targetUser = target.user;
  await moderation.onCommand.Moderate(menu, client);
  const panel = check(menu.replies[0], 'moderate menu');
  assert.ok(menu.replies[0].flags & MessageFlags.Ephemeral, 'only the moderator sees it');
  const ids = JSON.stringify(panel);
  for (const what of ['warn', 'timeout', 'kick', 'ban']) assert.ok(ids.includes(`mod:ask:${what}:${target.id}`), `${what} button`);

  const ask = fakeInteraction({ user: mod.user });
  await moderation.onComponent.mod(ask, client, ['ask', 'timeout', target.id]);
  assert.equal(ask.modals[0].toJSON().custom_id, `mod:do:timeout:${target.id}`, 'the button opens a form');
  const form = fakeInteraction({ user: mod.user, fields: { duration: '2h', reason: 'cool off' } });
  await moderation.onComponent.mod(form, client, ['do', 'timeout', target.id]);
  assert.equal(target.timeouts.at(-1)[0], 7_200_000);
  assert.ok(textOf(check(form.edits[0], 'timeout from the menu')).includes('Timed out'));
  const warnForm = fakeInteraction({ user: mod.user, fields: { reason: 'Fail RP' } });
  await moderation.onComponent.mod(warnForm, client, ['do', 'warn', target.id]);
  assert.equal(db.warnings[target.id].at(-1).reason, 'Fail RP');
  const banForm = fakeInteraction({ user: mod.user, fields: { reason: '' } });
  await moderation.onComponent.mod(banForm, client, ['do', 'ban', target.id]);
  assert.equal(guild.bans.calls.at(-1)[1], target.id);
  const nope = fakeInteraction({ user: chatter().user });
  await moderation.onComponent.mod(nope, client, ['ask', 'ban', target.id]);
  assert.ok(textOf(body(nope.replies[0])).includes('No permission'));
  assert.equal(nope.modals.length, 0);
});

await test('moderation: purge, lock (notice posted before locking), slowmode', async () => {
  const mod = admin();
  const ch = fakeChannel(undefined, 'city-chat-2');
  const u = chatter();
  for (let n = 0; n < 4; n++) fakeMessage({ author: u.user, member: u, channel: ch, content: `msg ${n}` });
  const p = fakeInteraction({ user: mod.user, channel: ch, options: { amount: 3 } });
  await moderation.onCommand.purge(p, client);
  assert.equal(ch.bulk.at(-1).length, 3);
  check(p.edits[0], 'purge reply');
  const l = fakeInteraction({ user: mod.user, channel: ch, options: { reason: 'raid' } });
  await moderation.onCommand['channel.lock'](l, client);
  assert.equal(ch.permissionOverwrites.edits.at(-1)[1].SendMessages, false);
  assert.ok(textOf(check(ch.sent.at(-1), 'lock notice')).includes('Channel Locked'));
  check(l.edits[0], 'lock reply');
  const s = fakeInteraction({ user: mod.user, channel: ch, options: { delay: 30 } });
  await moderation.onCommand['channel.slowmode'](s, client);
  assert.equal(ch.rateLimitPerUser, 30);
  const un = fakeInteraction({ user: mod.user, channel: ch });
  await moderation.onCommand['channel.unlock'](un, client);
  assert.equal(ch.permissionOverwrites.edits.at(-1)[1].SendMessages, null);
});

// ── 8. Rules ──────────────────────────────────────────────────
await test('rules: /setup rules posts ONE short card with buttons to the rules pages (no ping by default), /rules shows it, the links can change', async () => {
  const rulesCh = fakeChannel(undefined, 'rules');
  const s = fakeInteraction({ user: admin().user, options: { channel: rulesCh } });
  await rules.onCommand['setup.rules'](s, client);
  assert.ok(textOf(check(s.edits[0], 'setup rules reply')).includes(rules.RULES_PAGE));
  assert.equal(rulesCh.sent.length, 1, 'one message');
  const card = check(rulesCh.sent[0], 'rules card');
  const all = textOf(card);
  assert.ok(all.includes('WELCOME TO DTRZ') && all.includes('THANK YOU FOR PLAYING DTRZ') && all.includes('```diff'));
  assert.ok(all.includes('Rules last updated <t:') && all.includes('faction rules'), 'when they last changed, and a word about the faction rules');
  const json = JSON.stringify(card);
  assert.ok(json.includes(`"url":"${rules.RULES_PAGE}"`) && json.includes('"label":"Read the rules"'), 'a button to the server rules page');
  assert.ok(json.includes(`"url":"${rules.FACTION_RULES_PAGE}"`) && json.includes('"label":"Faction rules"'), 'and one to the faction rules page');
  assert.ok(json.includes('banner.webp'), 'the banner on top');
  assert.deepEqual(card.allowed_mentions, { parse: [] }, '@everyone is not pinged unless asked');
  assert.deepEqual(db.rules.messageIds.length, 1);

  const ping = fakeInteraction({ user: admin().user, options: { channel: rulesCh, ping_everyone: true } });
  await rules.onCommand['setup.rules'](ping, client);
  assert.deepEqual(body(rulesCh.sent.at(-1)).allowed_mentions, { parse: ['everyone'] });

  const r = fakeInteraction({ user: chatter().user });
  await rules.onCommand.rules(r, client);
  assert.equal(r.replies.length, 1);
  assert.ok(JSON.stringify(check(r.replies[0], '/rules')).includes(rules.RULES_PAGE));
  assert.ok(r.replies[0].flags & MessageFlags.Ephemeral);

  // only the links change: the posted card is edited in place, nothing new is posted
  const [sentBefore, editsBefore] = [rulesCh.sent.length, rulesCh.edits.length];
  const links = fakeInteraction({ user: admin().user, options: { page: 'https://rules.example.test/server', faction_page: 'https://rules.example.test/faction' } });
  await rules.onCommand['setup.rules'](links, client);
  const lt = textOf(check(links.edits[0], 'links saved'));
  assert.ok(lt.includes('Rules links saved') && lt.includes('server rules page, faction rules page'));
  assert.equal(rulesCh.sent.length, sentBefore);
  assert.equal(rulesCh.edits.length, editsBefore + 1, 'the posted card is edited');
  const edited = JSON.stringify(rulesCh.edits.at(-1));
  assert.ok(edited.includes('https://rules.example.test/server') && edited.includes('https://rules.example.test/faction'));
  assert.equal(rules.rulesLink(GUILD).url, 'https://rules.example.test/server', 'the welcome and verify buttons follow it');
  const bad = fakeInteraction({ user: admin().user, options: { page: 'rules dot com' } });
  await rules.onCommand['setup.rules'](bad, client);
  assert.ok(textOf(check(bad.edits[0], 'bad link')).includes('Not saved'));
  assert.equal(rules.rulesPage(), 'https://rules.example.test/server', 'a bad link changes nothing');
  await rules.onCommand['setup.rules'](fakeInteraction({ user: admin().user, options: { page: 'default', faction_page: 'reset' } }), client);
  assert.equal(rules.rulesPage(), rules.RULES_PAGE);
  assert.equal(rules.factionRulesPage(), rules.FACTION_RULES_PAGE);
  const none = fakeInteraction({ user: admin().user, options: {} });
  await rules.onCommand['setup.rules'](none, client);
  assert.ok(textOf(check(none.edits[0], 'nothing to do')).includes('Nothing to do'));

  // rules posted by the old two-message version: on restart the first message is edited, the second deleted
  const oldSecond = await rulesCh.send({ components: [] });
  db.rules.messageIds = [db.rules.messageIds[0], oldSecond.id];
  const editsNow = rulesCh.edits.length;
  await rules.ready(client);
  assert.equal(rulesCh.edits.length, editsNow + 1, 'the rules are re-rendered in place');
  assert.ok(!rulesCh.messages.cache.has(oldSecond.id), 'the old second half is deleted');
  assert.equal(db.rules.messageIds.length, 1);
});

// ── 9. Status panel ───────────────────────────────────────────
let panelCh;
await test('status: live panel, presence, offline + back-online logs', async () => {
  fx.players = Array.from({ length: 3 }, (_, n) => ({ id: n + 1, name: `^2Player${n + 1}`, ping: 30 + n, identifiers: [] }));
  status.ready(client);
  await waitFor(() => presence.length > 0);
  await sleep(100);
  assert.equal(presence.at(-1).activities[0].name, '3/64 players');
  panelCh = fakeChannel(undefined, 'server-status');
  const s = fakeInteraction({ user: admin().user, options: { channel: panelCh } });
  await status.onCommand['setup.status'](s, client);
  check(s.edits[0], 'setup reply');
  const t = textOf(check(panelCh.sent[0], 'status panel'));
  assert.ok(t.includes('## Da Trenches') && t.includes('Connect to the city!'), 'txAdmin-style header');
  // txAdmin-style boxes: label row + value row, two columns lined up in a monospace code block
  assert.ok(t.includes('```\nSTATUS            PLAYERS\n🟣 Online         3/64\n```'), 'STATUS / PLAYERS box lined up');
  assert.ok(t.includes('```\nF8 CONNECT COMMAND\nF8 connect abc123\n```'), 'connect code kept as "F8 connect <code>"');
  assert.ok(/```\nNEXT RESTART      UPTIME\nin \d+[hm]/.test(t), 'NEXT RESTART / UPTIME box');
  assert.ok(t.includes('Artifact 12345') && t.includes('Updated every 15s'), 'txAdmin-style footer');

  const before = hooks.hits.length;
  fx.online = false;
  await statusPoll();
  assert.equal(presence.at(-1).status, 'dnd');
  const offline = panelCh.edits.at(-1);
  assert.ok(textOf(check(offline, 'offline panel', { kept: ['banner.webp'] })).includes('Offline'));
  assert.ok(!offline.files, 'the panel is edited without uploading the banner again');
  fx.online = true;
  await statusPoll();
  const hits = await hitsAfter(before, 2);
  assert.ok(joined(hits).includes('Server Offline') && joined(hits).includes('Server Online'));
  assert.equal(panelCh.sent.length, 1, 'the panel is edited in place, never re-posted');
});

await test('status: /status, its Players button, refresh button, 150-player server stays within limits', async () => {
  const u = chatter();
  const st = fakeInteraction({ user: u.user });
  await status.onCommand.status(st, client);
  check(st.replies[0] ?? st.edits[0], '/status');
  fx.players = Array.from({ length: 150 }, (_, n) => ({ id: n + 1, name: `Player_With_A_Long_Name_${n + 1}`, ping: 40, identifiers: [] }));
  await statusPoll();
  const big = check(ui.v2(status.statusCard()), '150-player status card');
  assert.ok(textOf(big).includes('150/64') || textOf(big).includes('150/'), 'player count shown');
  assert.ok(JSON.stringify(big).includes('status:players'), 'the status card has a Players button (it replaced /players)');
  const pl = fakeInteraction({ user: u.user });
  await status.onComponent.status(pl, client, ['players']);
  check(pl.replies[0], 'Players button with 150 players');
  const btn = fakeInteraction({ user: u.user, messageId: db.status.messageId });
  await status.onComponent.status(btn, client, ['refresh']);
  assert.ok(btn.deferred);
  fx.players = fx.players.slice(0, 3);
});

await test('/server live: connect code card with Connect button, pings the Verified role', async () => {
  const live = await import('../src/live.js');
  const ch = fakeChannel(undefined, 'announcements');
  const i = fakeInteraction({ user: admin().user, options: { channel: ch, message: 'Restart done — new cars added!' } });
  await live.onCommand['server.live'](i, client);
  assert.ok(textOf(check(i.edits[0], 'server live reply')).includes('pinged'));
  const b = check(ch.sent[0], 'server live card');
  const t = textOf(b);
  assert.ok(t.includes('__**Da Trenches - Server Live**__') && t.includes('- Connect With F8') && t.includes('`F8 connect abc123`'));
  assert.ok(t.includes(`<@&${db.verify.roleId}>`) && t.includes('Restart done'));
  assert.deepEqual(b.allowed_mentions, { roles: [db.verify.roleId] }, 'only the Verified role is pinged');
  assert.ok(JSON.stringify(b).includes('https://cfx.re/join/abc123'), 'Connect button');

  const quiet = fakeInteraction({ user: admin().user, options: { channel: ch, ping: false } });
  await live.onCommand['server.live'](quiet, client);
  const q = check(ch.sent[1], 'no-ping card');
  assert.deepEqual(q.allowed_mentions, { roles: [] });
  assert.ok(!textOf(q).includes('<@&'));
});

// ── 10. FiveM bridge ──────────────────────────────────────────
await test('bridge: rejects wrong secret, bad JSON, null body and wrong path (no crash)', async () => {
  bridge.ready(client);
  await sleep(150);
  const url = `http://127.0.0.1:${bridgePort}/fivem`;
  const post = (b) => fetch(url, { method: 'POST', body: b }).then((r) => r.status);
  assert.equal(await post('{"secret":"nope","events":[]}'), 401);
  assert.equal(await post('not json'), 400);
  assert.equal(await post('null'), 400);
  assert.equal(await post('[1,2]'), 400);
  assert.equal(await fetch(url).then((r) => r.status), 404);
});

await test('bridge: everything that happens in-game becomes a detailed log (+ player history)', async () => {
  const P = (id, name, extra = {}) => ({
    id, name, ping: 40, health: 175, maxHealth: 200, armor: 25, bucket: 0, tokens: 5, coords: { x: 215.3, y: -810.1, z: 30.7 },
    postal: { code: '9080', dist: 14 }, weapon: 'WEAPON_PISTOL',
    identifiers: ['license:abc123', 'license2:def789', 'steam:110000112345678', 'discord:200000000000000001', 'fivem:123', 'ip:1.2.3.4'], ...extra,
  });
  const p = P(7, 'Tester');
  const k = P(8, 'Killer', { identifiers: ['license:def456'], vehicle: { plate: 'DTRZ 001', driver: true } });
  const tx = (event, data) => ({ type: 'tx', data: { event, data } });
  const events = [
    { type: 'bridgeOnline', data: { hostname: '^5Da Trenches', resources: 150, maxClients: 64, onesync: 'on', gameBuild: '3258' } },
    { type: 'playerConnecting', data: { name: 'Tester', identifiers: p.identifiers, tokens: 5 } },
    { type: 'playerJoined', data: { p, playerCount: 12 } },
    { type: 'chat', data: { p, message: 'hello city' } },
    { type: 'command', data: { p, command: 'car sultan' } },
    { type: 'kill', data: { victim: p, killer: k, weapon: 1593441988, weaponName: 'WEAPON_COMBATPISTOL', distance: 23.4, killerInVehicle: true, killerVehicle: 'SULTAN', killerSeat: -1 } },
    { type: 'death', data: { victim: p, cause: 'WEAPON_FALL' } },
    { type: 'damage', data: { attacker: k, victim: p, hits: 4, damage: 96, weapons: ['WEAPON_PISTOL'], killed: true, seconds: 6, healthBefore: 200, armorBefore: 50, distance: 12.4 } },
    { type: 'shooting', data: { p, weapon: 'WEAPON_PISTOL', weaponHash: 453432689, shots: 12, seconds: 3, silenced: false, driveBy: true } },
    { type: 'report', data: { p, message: 'someone is RDMing at legion', nearby: [{ id: 8, name: 'Killer', dist: 12.3 }] } },
    { type: 'explosion', data: { p: k, type: 4, x: 1, y: 2, z: 3, postal: { code: '7001' }, invisible: true, audible: true, damageScale: 1, suppressed: 3, screenshot: true } },
    { type: 'giveWeapon', data: { p: k, target: p, weaponName: 'WEAPON_RPG', ammo: 10, screenshot: true } },
    { type: 'removeWeapon', data: { p: k, target: p, weaponName: 'WEAPON_PISTOL' } },
    { type: 'removeAllWeapons', data: { p: k, target: p } },
    { type: 'clearTasks', data: { p: k, target: p, immediately: true } },
    { type: 'spam', data: { kind: 'projectiles', p: k, count: 35, seconds: 4, detail: 'WEAPON_RPG' } },
    { type: 'vehicleEnter', data: { p, vehicle: 'SULTAN', plate: 'DTRZ 001', seat: -1 } },
    { type: 'vehicleExit', data: { p, vehicle: 'SULTAN', plate: 'DTRZ 001', seat: -1 } },
    { type: 'resource', data: { name: 'qb-core', state: 'started' } },
    { type: 'charLoaded', data: { framework: 'QBCore', p, citizenid: 'ABC12345', char: 'Tony Trench', job: 'Police', grade: 'Officer', gang: 'None', cash: 500, bank: 12_400 } },
    { type: 'jobChange', data: { p, name: 'Mechanic', grade: 'Boss', onduty: true } },
    { type: 'money', data: { p, account: 'bank', amount: 500, action: 'add', reason: 'paycheck', balance: 12_900 } },
    { type: 'item', data: { p, item: 'lockpick', count: 2, action: 'add' } },
    { type: 'custom', data: { title: 'Car bought', description: 'Bought a Sultan', fields: { Price: '$25,000' }, p, category: 'economy', resource: 'dealership' } },
    { type: 'playerDropped', data: { p, reason: 'Exiting', sessionMs: 3_725_000, playerCount: 11 } },
    tx('announcement', { author: 'Admin', message: 'Restart soon' }),
    tx('serverShuttingDown', { author: 'Admin', delay: 5000, message: 'bye' }),
    tx('scheduledRestart', { secondsRemaining: 600, translatedMessage: 'Server restarting in 10 minutes' }),
    tx('scheduledRestartSkipped', { secondsRemaining: 600, temporary: true, author: 'Admin' }),
    tx('playerBanned', { author: 'Admin', reason: 'Cheating', actionId: 'B1', expiration: false, durationTranslated: 'permanent', targetNetId: 7, targetIds: p.identifiers, targetName: 'Tester' }),
    tx('playerWarned', { author: 'Admin', reason: 'RDM', actionId: 'W1', targetNetId: 7, targetIds: p.identifiers, targetName: 'Tester' }),
    tx('playerKicked', { target: 7, author: 'Admin', reason: 'AFK', _player: p }),
    tx('playerKicked', { target: -1, author: 'Admin', reason: 'Restart' }),
    tx('playerDirectMessage', { target: 7, author: 'Admin', message: 'hey', _player: p }),
    tx('playerHealed', { target: -1, author: 'Admin' }),
    tx('whitelistPlayer', { action: 'added', license: 'abc', playerName: 'Tester', adminName: 'Admin' }),
    tx('whitelistPreApproval', { action: 'added', identifier: 'discord:1', playerName: 'Tester', adminName: 'Admin' }),
    tx('whitelistRequest', { action: 'requested', playerName: 'Tester', requestId: 'R1', license: 'abc' }),
    tx('actionRevoked', { actionId: 'B1', actionType: 'ban', actionReason: 'Cheating', actionAuthor: 'Admin', playerName: 'Tester', revokedBy: 'Owner' }),
    tx('adminAuth', { netid: 7, isAdmin: true, username: 'admin1', _player: p }),
    tx('consoleCommand', { author: 'Admin', channel: 'txAdmin', command: 'ensure qb-core' }),
    tx('configChanged', {}),
    tx('somethingNew', { foo: 'bar' }),
  ];
  const before = hooks.hits.length;
  const res = await fetch(`http://127.0.0.1:${bridgePort}/fivem`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: SECRET, events }) });
  assert.equal(res.status, 200);
  logs.flushAllDigests(); // chat, commands, shooting, vehicles, money and items are bundled; send the bundles now
  bridge.flushResources(); // resource starts are collected for a moment too (a burst becomes one card)
  // 37 single logs (a suspicious explosion is logged twice: explosions + anticheat) + 6 bundles + 2 unusual-activity
  // flags (Tester is brand new and fires a pistol; Tester leaves seconds after being shot)
  const hits = await hitsAfter(before, 45, 15_000);
  const t = joined(hits);
  assert.ok(t.includes('New Player With a Gun') && t.includes('Left Mid-Fight (Combat Logging?)'), 'unusual activity flagged');
  assert.ok(t.includes('Player Left Mid-Fight') && t.includes('Who started it'), 'the leave + kill logs explain the fight');
  // the JD_logs-style player block: name + server ID, then postal • health • armour, ping • time on, vehicle • holding
  assert.ok(t.includes('Tester `[7]`') && t.includes('Ping:** `40ms`'), 'server ID (next to the name) + ping');
  assert.ok(t.includes('Postal:** `9080` *(14m)* • **Health:**'), 'nearest postal, on one line with health');
  // most logs only name their Discord; joins, flags, anticheat and bans list every identifier
  const died = hits.find((h) => h.text.includes('Player Died'));
  assert.ok(died.text.includes('Discord:** <@200000000000000001>') && !died.text.includes('License:**') && !died.text.includes('||1.2.3.4||'), 'a death log shows their Discord, not every identifier');
  const connecting = hits.find((h) => h.text.includes('Player Connecting'));
  assert.ok(connecting.text.includes('License:** `license:abc123`') && connecting.text.includes('||1.2.3.4||'), 'connecting shows every identifier');
  assert.ok(t.includes('Health:** `75/100`') && t.includes('Armour:** `25/100`'), 'health shown out of 100 like in-game');
  assert.ok(t.includes('Discord:** <@200000000000000001>') && t.includes('(`200000000000000001`)'), 'linked Discord account + ID');
  assert.ok(t.includes('Steam:** ||`steam:110000112345678`||') && t.includes('steamcommunity.com/profiles/76561198265685624'), 'Steam hex hidden + profile link');
  assert.ok(t.includes('License:** `license:abc123`') && t.includes('License 2:** `license2:def789`'), 'both licenses');
  assert.ok(t.includes('||1.2.3.4||'), 'IPs are hidden behind a spoiler');
  assert.ok(t.includes('Hardware tokens:** `5`') && t.includes('Holding:** Pistol'));
  // what happened
  assert.ok(t.includes('**Tester** `[7]` has been damaged by **Killer** `[8]` and lost `25` health and `25` armour'), 'JD-style damage line');
  assert.ok(t.includes('Pistol • 4 hits in 6s • 12.4m away'), 'damage details');
  assert.ok(t.includes('Combat Pistol') && t.includes('23.4m') && t.includes('Killed from a vehicle'), 'kill details');
  assert.ok(t.includes('fired **12 shots** with **Pistol** in 3s') && t.includes('from a vehicle'), 'shooting bundle');
  assert.ok(t.includes('someone is RDMing at legion') && t.includes('`[8]` Killer *(12m)*'), 'report with nearby players');
  assert.ok(t.includes('caused a **Rocket** explosion near postal `7001`') && t.includes('screenshot of their screen'), 'explosion + screenshot note');
  assert.ok(t.includes('ran `/car sultan`') && t.includes('hello city'), 'chat + commands bundled');
  assert.ok(t.includes('got in **SULTAN** `DTRZ 001`') && t.includes('got out of'), 'vehicle bundle');
  assert.ok(t.includes('**+$500** bank') && t.includes('now $12,900') && t.includes('+2× **lockpick**'), 'economy');
  assert.ok(t.includes('First visit'), 'first-time player flagged');
  assert.ok(t.includes('Total playtime'), 'playtime tracked');
  assert.ok(t.includes('from resource `dealership`'), 'custom script log');
  for (const title of ['Bridge Connected', 'Player Connecting', 'New Player Joined', 'Player Left', 'Game Chat • 1', 'Player Commands • 1',
    'Player Killed', 'Player Died', 'Fatal Damage', 'Shots Fired • 1', 'In-Game Report', 'Suspicious Explosion', 'Gave a Weapon to Another Player',
    'Removed Another Player\'s Weapon', 'Stripped Another Player\'s Weapons', 'Froze / Pulled Another Player', 'Projectile Spam', 'Vehicles • 2',
    'Resource Started', 'Character Loaded', 'Job Changed', 'Money • 1', 'Items • 1', 'Car bought', 'Server Announcement', 'Server Shutting Down',
    'Scheduled Restart', 'Player Banned', 'Player Warned', 'Player Kicked', 'Everyone Kicked', 'Admin DM', 'Whole Server Healed', 'Whitelist Added',
    'Whitelist Request', 'ban Revoked', 'Admin Logged In', 'Live Console Command', 'txAdmin Settings Changed', 'txAdmin: somethingNew']) {
    assert.ok(t.includes(title), `missing log: ${title}`);
  }
  // each kind of event goes to its own log type (their names show up as the webhook name)
  const sentAs = (title) => hits.filter((h) => h.text.includes(title)).map((h) => h.payload.username);
  assert.ok(sentAs('Fatal Damage').includes('Da Trenches • Damage'));
  assert.deepEqual(sentAs('caused a **Rocket** explosion').sort(), ['Da Trenches • Anticheat', 'Da Trenches • Explosions']);
  // txAdmin's events go to the txAdmin category, one channel per kind
  assert.ok(sentAs('Player Banned').includes('Da Trenches • txAdmin Bans') && sentAs('Player Warned').includes('Da Trenches • txAdmin Warnings'));
  assert.ok(sentAs('Admin DM').includes('Da Trenches • Admin DMs') && sentAs('Scheduled Restart').includes('Da Trenches • Restarts'));
  assert.ok(sentAs('Live Console Command').includes('Da Trenches • Live Console') && sentAs('Whitelist Added').includes('Da Trenches • Whitelist'));
  assert.ok(sentAs('ban Revoked').includes('Da Trenches • Revoked Actions') && sentAs('Admin Logged In').includes('Da Trenches • Admin Logins'));
  assert.ok(sentAs('Server Announcement').includes('Da Trenches • Announcements') && sentAs('Whole Server Healed').includes('Da Trenches • txAdmin Heals'));
  assert.ok(sentAs('txAdmin: somethingNew').includes('Da Trenches • txAdmin System') && sentAs('Everyone Kicked').includes('Da Trenches • txAdmin Kicks'));
  assert.ok(sentAs('Player Left').includes('Da Trenches • Leaving') && sentAs('In-Game Report').includes('Da Trenches • In-Game Reports'));
  assert.ok(sentAs('New Player With a Gun').includes('Da Trenches • Unusual Activity'), 'flags have their own channel');
  assert.ok(sentAs('Left Mid-Fight (Combat Logging?)').includes('Da Trenches • Combat Logging'), 'combat logging has its own channel');
  // the busy channels are split up (layout 7): kills, connecting, new players, characters, jobs, items, resources
  assert.ok(sentAs('Player Killed').includes('Da Trenches • Kills') && sentAs('Player Died').includes('Da Trenches • Deaths'), 'kills apart from other deaths');
  assert.ok(sentAs('Player Connecting').includes('Da Trenches • Connecting') && sentAs('New Player Joined').includes('Da Trenches • New Players'), 'connecting + new players');
  assert.ok(sentAs('Character Loaded').includes('Da Trenches • Characters') && sentAs('Job Changed').includes('Da Trenches • Jobs & Gangs'), 'characters + jobs');
  assert.ok(sentAs('Items • 1').includes('Da Trenches • Items') && sentAs('Money • 1').includes('Da Trenches • Money'), 'items apart from money');
  assert.ok(sentAs('Resource Started').includes('Da Trenches • Resources') && sentAs('Bridge Connected').includes('Da Trenches • Server Events'), 'resources apart from server events');
  // (hitsAfter checks every webhook post: the Player history / Screenshot buttons were taken off, webhooks can't have them)
  // player history was recorded
  const record = staffMod.recordFor(p.identifiers);
  assert.equal(record.joins, 1);
  assert.equal(record.playtimeMs, 3_725_000);
  assert.deepEqual(record.actions.map((a) => a.type).sort(), ['ban', 'kick', 'warn']);
});

await test('bridge: a burst of resource starts (a slow server boot) becomes one card, a lone one keeps its own', async () => {
  const post = async (events) => {
    const res = await fetch(`http://127.0.0.1:${bridgePort}/fivem`, { method: 'POST', body: JSON.stringify({ secret: SECRET, events }) });
    assert.equal(res.status, 200);
  };
  const started = (name) => ({ type: 'resource', data: { name, state: 'started' } });
  const names = Array.from({ length: 240 }, (_, i) => `JamaringMaps_Pack${i}`);
  await settle();
  const before = hooks.hits.length;
  // the resource sends at most 50 events a second, so a boot arrives in several batches
  for (let i = 0; i < names.length; i += 50) {
    await post(names.slice(i, i + 50).map(started));
    await sleep(150);
  }
  await post([{ type: 'resource', data: { name: 'old_hud', state: 'stopped' } }]);
  const hits = await hitsAfter(before, 2, 10_000);
  await settle();
  assert.equal(hooks.hits.length - before, 2, 'one card for the 240 starts and one for the stop, not 241');
  const burst = hits.find((h) => h.text.includes('240 Resources Started'));
  assert.ok(burst, 'the burst card');
  assert.ok(burst.text.includes('**240 resources** were started at once') && burst.text.includes('JamaringMaps_Pack0, JamaringMaps_Pack1'), 'lists them, unescaped');
  assert.ok(/…and \d+ more/.test(burst.text) && burst.text.length < 4000, 'the list is cut to fit one message');
  const lone = hits.find((h) => h.text.includes('Resource Stopped'));
  assert.ok(lone && lone.text.includes('`old_hud` was **stopped**'), 'a single stop still gets its own card, no \\_ in the name');
});

await test('bridge: txAdmin admin logins say what happened (logged in, refused, lost it, admin list changed), one card per scheduled restart', async () => {
  const pull = await import('../src/pull.js');
  const P = (id, name, license) => ({ id, name, ping: 30, identifiers: [`license:${license}`] });
  const boss = P(4, 'BossAdmin', 'boss1');
  const rando = P(5, 'Rando', 'rando1');
  const tx = (event, data) => ({ type: 'tx', data: { event, data } });
  const send = async (events) => {
    const res = await fetch(`http://127.0.0.1:${bridgePort}/fivem`, { method: 'POST', body: JSON.stringify({ secret: SECRET, events }) });
    assert.equal(res.status, 200);
  };
  pull.pullReset(); // the server's bridge version isn't known
  await settle();
  let before = hooks.hits.length;
  await send([
    tx('adminAuth', { netid: 5, isAdmin: false, _player: rando }), // txAdmin refuses someone who never had it
    tx('adminAuth', { netid: 4, isAdmin: true, username: 'boss', _player: boss }),
    tx('adminAuth', { netid: 4, isAdmin: false, _player: boss }), // and takes it from someone who had it
    tx('adminAuth', { netid: -1, isAdmin: false }), // the admin list changed (all an older bridge sends)
    tx('adminsUpdated', { admins: [{ id: 4, name: 'BossAdmin' }] }),
    tx('scheduledRestart', { secondsRemaining: 1800 }),
    tx('scheduledRestart', { secondsRemaining: 1799 }), // the same restart's next warning
    tx('playerKicked', { target: 5, author: 'Admin', reason: 'AFK', dropMessage: 'You were kicked: AFK', _player: rando }),
    tx('playerKicked', { target: 5, author: 'Admin', reason: '', dropMessage: 'Kicked by Admin, no reason given', _player: rando }),
    tx('scheduledRestartSkipped', { secondsRemaining: 1790, author: 'Admin' }),
  ]);
  await hitsAfter(before, 9, 10_000);
  await settle();
  const all = await Promise.all(hooks.hits.slice(before).map(checkHit));
  const t = joined(all);
  assert.ok(t.includes('Admin Login Refused') && t.includes('**Rando** `[5]`') && t.includes('did **not** make them an admin in-game'), 'refused, not "removed"');
  assert.ok(t.includes('Admin Logged In') && t.includes('logged in as a txAdmin admin in-game: account **boss**'));
  assert.ok(t.includes('Admin Permissions Removed') && t.includes('**BossAdmin** `[4]` lost their txAdmin admin permissions'), 'removed only when they had it');
  assert.ok(t.includes('Admins Re-checked'), 'an older bridge: the reset is logged');
  assert.ok(t.includes('Admin List Changed') && t.includes('**Admins in the server now:** **BossAdmin** `[4]`'), 'admins online, by name');
  assert.equal(all.filter((h) => /Restarting <t:\d+:R>/.test(h.text)).length, 1, 'one card per scheduled restart, not one per warning');
  assert.ok(t.includes('Scheduled Restart Skipped'));
  assert.ok(!t.includes('What they saw:** You were kicked: AFK'), 'the kick message is left out when it only repeats the reason');
  assert.ok(t.includes('**What they saw:** Kicked by Admin, no reason given'));
  assert.ok(t.includes('\n**Reason:** AFK'), 'no icon in front of a fact line');

  // bridge 3.6.3+ forwards adminsUpdated: its card says it, the reset that comes with it isn't logged again
  const held = pull.onPoll({ version: '3.6.3' }, null);
  before = hooks.hits.length;
  await send([tx('adminAuth', { netid: -1, isAdmin: false }), tx('adminsUpdated', { admins: [] })]);
  await hitsAfter(before, 1, 8000);
  await settle();
  const t2 = joined(await Promise.all(hooks.hits.slice(before).map(checkHit)));
  pull.pullReset();
  await held;
  assert.ok(t2.includes('Admin List Changed') && t2.includes('**Admins in the server now:** none'));
  assert.ok(!t2.includes('Admins Re-checked'), 'one card for one change');
});

await test('logs: a fact line has no icon in front of it, titles and sentences keep theirs', () => {
  const card = { type: 17, components: [{ type: 10, content: '## <:p_key:1> Title\n<:p_file:2> **Reason:** x\n-# 📄 **By:** y\n<:p_gamepad:3> **Bob** joined\n⚠️ **Severity: HIGH**' }] };
  const out = logs.tidyLog(card);
  assert.equal(out.components[0].content, '## <:p_key:1> Title\n**Reason:** x\n-# **By:** y\n<:p_gamepad:3> **Bob** joined\n⚠️ **Severity: HIGH**');
  assert.ok(card.components[0].content.startsWith('## <:p_key:1> Title\n<:p_file:2>'), 'the card itself is left as it was');
});

await test('bridge: Bridge Connected says where the postals came from, or what to do without them', async () => {
  const send = async (data) => {
    const res = await fetch(`http://127.0.0.1:${bridgePort}/fivem`, { method: 'POST', body: JSON.stringify({ secret: SECRET, events: [{ type: 'bridgeOnline', data }] }) });
    assert.equal(res.status, 200);
  };
  await settle();
  const before = hooks.hits.length;
  await send({ hostname: 'Da Trenches', postals: 1284, postalFrom: 'jg-hud/data/nearest-postal/new-postals.json' });
  await send({ hostname: 'Da Trenches', postals: 0 });
  const [found, none] = await hitsAfter(before, 2, 8000);
  assert.ok(found.text.includes('Postals: 1284 loaded from `jg-hud/data/nearest-postal/new-postals.json`, so logs show the nearest postal'), found.text);
  assert.ok(none.text.includes('no postal list found, so logs show coordinates. Install `nearest-postal`'), none.text);
  await settle();
});

await test('map: kills, deaths, explosions and reports show where it happened on the map (red dot, yellow for the other player)', async () => {
  const png = await import('../src/png.js');
  const map = await import('../src/mapImage.js');
  // a picture comes back the same after writing and reading it, with and without row filters
  const rgb = Buffer.from(Array.from({ length: 7 * 5 * 3 }, (_, i) => (i * 37) % 256));
  for (const opts of [{}, { level: 6, filter: 'none' }]) assert.deepEqual(png.decodePng(png.encodePng({ width: 7, height: 5, rgb }, opts)).rgb, rgb, 'PNG round trip');
  // no map tiles downloaded: no picture
  map.mapReset();
  assert.equal(map.mapPicture([{ x: 195, y: -934 }]), null, 'no tiles, no picture');
  // a made-up map: plain green tiles around Legion Square
  const dir = path.resolve('data', 'map', 'atlas');
  fs.mkdirSync(dir, { recursive: true });
  const green = png.encodePng({ width: 256, height: 256, rgb: Buffer.alloc(256 * 256 * 3).fill(Buffer.from([40, 160, 60])) }, { level: 1, filter: 'none' });
  for (let x = 18; x <= 22; x++) for (let y = 30; y <= 34; y++) fs.writeFileSync(path.join(dir, `7-${x}_${y}.png`), green);
  for (let x = 9; x <= 11; x++) for (let y = 15; y <= 17; y++) fs.writeFileSync(path.join(dir, `6-${x}_${y}.png`), green);
  map.mapReset();
  try {
    const pic = map.mapPicture([{ x: 195, y: -934 }, { x: 225, y: -960 }]);
    assert.ok(pic, 'a picture');
    assert.equal(pic.name, 'map.png');
    assert.deepEqual(pic.shown, [true, true]);
    assert.equal(pic.across, '700m');
    const img = png.decodePng(pic.data);
    assert.equal(img.width, 640);
    assert.equal(img.height, 400);
    const centre = ([r, g, b]) => { // (left of the small island map, which has a red dot of its own)
      let n = 0; let sx = 0; let sy = 0;
      for (let i = 0; i < 640 * 400; i++) {
        if (i % 640 < 500 && img.rgb[i * 3] === r && img.rgb[i * 3 + 1] === g && img.rgb[i * 3 + 2] === b) { n += 1; sx += i % 640; sy += Math.floor(i / 640); }
      }
      return n ? [sx / n + 0.5, sy / n + 0.5, n] : null;
    };
    const red = centre([239, 68, 68]);
    const yellow = centre([245, 158, 11]);
    assert.ok(red?.[2] > 50 && yellow?.[2] > 50, 'a red dot and a yellow dot');
    // the yellow point is 30 m east and 26 m south: right and down, about 0.89 pixels a metre at this zoom
    const [dx, dy] = [yellow[0] - red[0], yellow[1] - red[1]];
    assert.ok(Math.abs(dx - 26.7) < 1.5 && Math.abs(dy - 22.9) < 1.5, `yellow dot ${dx}, ${dy} from the red one`);
    assert.ok(Math.abs((red[0] + yellow[0]) / 2 - 320) < 2 && Math.abs((red[1] + yellow[1]) / 2 - 200) < 2, 'the two dots in the middle');
    const px = (x, y) => [...img.rgb.subarray((y * 640 + x) * 3, (y * 640 + x) * 3 + 3)];
    assert.deepEqual(px(60, 340), [40, 160, 60], 'the map tiles around them');
    assert.deepEqual(px(530, 20), [15, 168, 210], 'the whole island, small, in the top-right corner (sea here: only the made-up tiles exist)');
    assert.ok(fs.existsSync(path.resolve('data', 'map', 'island.png')), 'the island picture is kept for next time');
    // too far apart to fit even zoomed out: the red dot alone; no position or off the map: no picture
    assert.deepEqual(map.mapPicture([{ x: 195, y: -934 }, { x: 195, y: 6000 }]).shown, [true, false]);
    assert.equal(map.mapPicture([null]), null);
    assert.equal(map.mapPicture([{ x: null, y: null }]), null);
    assert.equal(map.mapPicture([{ x: 99999, y: 0 }]), null);

    // the logs: the map at the bottom, with a line saying what the dots are
    const at = (x, y) => ({ x, y, z: 30 });
    const P = (id, name, coords) => ({ id, name, coords, identifiers: [`license:map${id}`] });
    const vic = P(31, 'MapVictim', at(195, -934));
    const kil = P(32, 'MapKiller', at(225, -960));
    await settle();
    const before = hooks.hits.length;
    const res = await fetch(`http://127.0.0.1:${bridgePort}/fivem`, {
      method: 'POST',
      body: JSON.stringify({
        secret: SECRET,
        events: [
          { type: 'kill', data: { victim: vic, killer: kil, weaponName: 'WEAPON_PISTOL', distance: 39.6 } },
          { type: 'death', data: { victim: P(33, 'MapFaller', at(195, -934)), cause: 'WEAPON_FALL' } },
          { type: 'death', data: { victim: P(34, 'FarAway', at(1850, 3700)), cause: 'WEAPON_FALL' } }, // no tiles there
          { type: 'explosion', data: { p: kil, type: 4, x: 200, y: -940, z: 30, invisible: true, damageScale: 1 } },
          { type: 'report', data: { p: vic, message: 'map test report', nearby: [] } },
        ],
      }),
    });
    assert.equal(res.status, 200);
    await settle(1000, 15_000); // (the kill log waits 400 ms for the fight's last hits)
    const hits = [];
    for (const h of hooks.hits.slice(before)) hits.push(await checkHit(h)); // (checks every gallery picture was uploaded)
    const find = (s) => hits.find((h) => h.text.includes(s)) ?? assert.fail(`no log with ${s}`);
    const kill = find('was killed by **MapKiller**');
    assert.ok(kill.files.includes('map.png') && JSON.stringify(kill.payload).includes('attachment://map.png'), 'kill: the map is in the card');
    assert.ok(kill.text.includes('**Map:** the red dot is where **MapVictim** died, the yellow dot is **MapKiller** • 700m across'), kill.text);
    assert.ok(find('**MapFaller**').text.includes('**Map:** the red dot is where **MapFaller** died • 700m across'));
    const far = find('**FarAway**');
    assert.ok(!far.files.includes('map.png') && !far.text.includes('**Map:**'), 'no map where there are no tiles');
    const booms = hits.filter((h) => h.text.includes('caused a **Rocket** explosion'));
    assert.equal(booms.length, 2, 'explosions + anticheat');
    for (const b of booms) assert.ok(b.files.includes('map.png') && b.text.includes('the red dot is the explosion, the yellow dot is **MapKiller** (32m from it)'), b.text);
    const report = find('map test report');
    assert.ok(report.files.includes('map.png') && report.text.includes('the red dot is where **MapVictim** was when they sent it'), report.text);
  } finally {
    fs.rmSync(path.resolve('data', 'map'), { recursive: true, force: true });
    map.mapReset();
  }
});

await test('bridge: the txAdmin menu and Luxu Admin are logged (a refused menu action goes to anticheat)', async () => {
  const P = (id, name, license) => ({
    id, name, ping: 30, health: 200, maxHealth: 200, armor: 0, postal: { code: '7001', dist: 5 }, identifiers: [`license:${license}`, `discord:2000000000000000${id}`],
  });
  const adminP = P(3, 'AdminAlex', 'adm1');
  const rule = P(9, 'Rulebreaker', 'luxu1');
  const send = async (events) => {
    const res = await fetch(`http://127.0.0.1:${bridgePort}/fivem`, { method: 'POST', body: JSON.stringify({ secret: SECRET, events }) });
    assert.equal(res.status, 200);
  };
  await send([{ type: 'playerJoined', data: { p: rule, playerCount: 5 } }]); // the bot remembers them, so Luxu's ban is kept in their history
  await waitFor(() => staffMod.recordFor(rule.identifiers));
  await settle();
  const before = hooks.hits.length;
  await send([
    { type: 'txMenu', data: { action: 'spectatePlayer', allowed: true, p: adminP, targetId: 9, target: rule } },
    { type: 'txMenu', data: { action: 'spawnVehicle', allowed: true, p: adminP, value: 'adder' } },
    { type: 'txMenu', data: { action: 'setOnFire', allowed: false, p: rule, targetId: 3, target: adminP } },
    { type: 'txMenu', data: { action: 'playerModeChanged', allowed: true, p: adminP, value: 'noclip' } },
    { type: 'txMenu', data: { action: 'teleportCoords', allowed: true, p: adminP, coords: { x: 1, y: 2, z: 3 }, postal: { code: '7001' } } },
    { type: 'txMenu', data: { action: 'healPlayer', allowed: true, p: adminP, targetId: 9, target: rule } },
    {
      type: 'luxu',
      data: {
        event: 'banned', banId: 4242, playerName: 'Rulebreaker', reason: 'Exploiting', identifiers: rule.identifiers,
        staff: { name: 'AdminAlex', staffId: 1, group: 'admin', p: adminP }, createdAt: Date.now(), expiresAt: Date.now() + 3 * 864e5,
      },
    },
    { type: 'luxu', data: { event: 'kicked', targetId: 9, target: rule, reason: 'AFK', staff: { name: 'AdminAlex' } } },
    { type: 'luxu', data: { event: 'warned', targetId: 9, target: rule, reason: 'Fail RP', staff: { name: 'AdminAlex' } } },
    { type: 'luxu', data: { event: 'jailed', charId: 'ABC123', target: rule, duration: 600, reason: 'VDM', staff: { name: 'AdminAlex' } } },
    { type: 'luxu', data: { event: 'reportCreated', reportId: 77, author: rule } },
    { type: 'luxu', data: { event: 'reportClosed', reportId: 77, closedBy: 'staff', staff: { name: 'AdminAlex' } } },
    { type: 'luxu', data: { event: 'duty', on: true, p: adminP } },
  ]);
  await sleep(500);
  logs.flushAllDigests();
  // 9 single logs + 2 bundles (small menu actions, staff duty); the heal is logged once, by txAdmin's own playerHealed event
  const hits = await hitsAfter(before, 11, 15_000);
  const t = joined(hits);
  const sentAs = (title) => hits.filter((h) => h.text.includes(title)).map((h) => h.payload.username);
  assert.ok(sentAs('Spectating a Player').includes('Da Trenches • txAdmin Menu'));
  assert.ok(t.includes('**AdminAlex** `[3]`') && t.includes('started spectating **Rulebreaker** `[9]`'), 'who did it, to whom');
  assert.ok(t.includes('spawned a **adder**'));
  assert.ok(sentAs('txAdmin Menu Action Blocked').includes('Da Trenches • Anticheat') && t.includes('tried **Troll: Set on Fire**'), 'refused actions are flagged');
  assert.ok(t.includes('turned on **noclip**') && t.includes('teleported to coordinates → `1.0, 2.0, 3.0` (postal `7001`)'), 'small menu actions are bundled');
  assert.ok(!t.includes('Healed a Player'), 'heals are logged once (from txAdmin\'s playerHealed event)');
  // Luxu Admin has its own category: one channel per kind of event
  assert.ok(sentAs('Player Banned').includes('Da Trenches • Luxu Bans') && t.includes('**Ban ID:** `4242`'));
  assert.ok(sentAs('Player Kicked').includes('Da Trenches • Luxu Kicks') && sentAs('Player Warned').includes('Da Trenches • Luxu Warnings'));
  assert.ok(sentAs('Player Jailed').includes('Da Trenches • Luxu Jail') && t.includes('jailed for **10m**'));
  assert.ok(sentAs('Report #77 Opened').includes('Da Trenches • Luxu Reports') && sentAs('Report #77 Closed').includes('Da Trenches • Luxu Reports'));
  assert.ok(sentAs('Staff Duty').includes('Da Trenches • Luxu Staff Duty') && t.includes('went **on duty** in Luxu Admin'));
  // Luxu bans are remembered like txAdmin bans: /lookup shows them, and a ban appeal with ID 4242 finds it
  const ban = staffMod.findBan('4242');
  assert.ok(ban && ban.action.source === 'luxu' && ban.action.reason === 'Exploiting');
  const beforeUnban = hooks.hits.length;
  await send([{ type: 'luxu', data: { event: 'unbanned', playerName: 'Rulebreaker', reason: 'Exploiting', identifiers: rule.identifiers, staff: { name: 'Owner' } } }]);
  await waitFor(() => staffMod.findBan('4242')?.action.revoked);
  assert.equal(staffMod.findBan('4242').action.revoked.by, 'Owner', 'unbanning in Luxu marks the ban as lifted');
  const [unban] = await hitsAfter(beforeUnban, 1);
  assert.equal(unban.payload.username, 'Da Trenches • Luxu Unbans');
  assert.ok(unban.text.includes('Player Unbanned') && unban.text.includes('**Ban ID:** `4242`'));
});

await test('bridge: Reaper AntiCheat detections, evidence, bans, console, player history and the daily report', async () => {
  const sniper = {
    id: 12, name: 'Sniper', ping: 45, health: 200, maxHealth: 200, armor: 50, postal: { code: '8061', dist: 3 },
    identifiers: ['license:reaper1', 'discord:200000000000000012'],
  };
  const send = async (events) => {
    const res = await fetch(`http://127.0.0.1:${bridgePort}/fivem`, { method: 'POST', body: JSON.stringify({ secret: SECRET, events }) });
    assert.equal(res.status, 200);
  };
  await send([{ type: 'playerJoined', data: { p: sniper, playerCount: 6 } }]);
  await waitFor(() => staffMod.recordFor(sniper.identifiers));
  await settle();
  const before = hooks.hits.length;
  const shot = 'https://cdn.reaperac.com/shots/sniper.jpg';
  const clip = 'https://cdn.reaperac.com/clips/sniper.mp4';
  await send([
    { type: 'reaper', data: { kind: 'detection', name: 'Sniper', reason: 'Attempting to teleport. Distance: 254.3', p: sniper, online: true, screenshot: shot, clip } },
    { type: 'reaper', data: { kind: 'detection', name: 'GhostPlayer', reason: 'Attempting to trigger a server or client event', p: { name: 'GhostPlayer' }, online: false, left: true } },
    { type: 'reaper', data: { kind: 'console', text: 'Uncommon execution event: esx:giveMoney from resource [shop]', channel: 'script:ReaperV4' } },
    {
      type: 'reaper',
      data: {
        kind: 'removed', banned: true, reason: 'You have been banned for possibly cheating.', p: sniper, sessionMs: 900_000,
        last: { reason: 'Attempting to teleport. Distance: 254.3', at: Math.floor(Date.now() / 1000), screenshot: shot, clip },
      },
    },
  ]);
  await sleep(400);
  logs.flushAllDigests();
  // detection + its evidence, the second detection, the console bundle, the ban
  const hits = await hitsAfter(before, 5, 15_000);
  const sentAs = (title) => hits.filter((h) => h.text.includes(title)).map((h) => h.payload.username);
  const detection = hits.find((h) => h.text.includes('Reaper Detection • Teleport / Noclip'));
  assert.equal(detection.payload.username, 'Da Trenches • Reaper Detections');
  assert.ok(detection.text.includes('> Attempting to teleport. Distance: 254.3') && detection.text.includes('**First Reaper detection** for this player'));
  assert.ok(/on the server today/.test(detection.text), 'with the server-wide count');
  const detJson = JSON.stringify(detection.payload);
  assert.ok(detJson.includes(shot) && detJson.includes(clip), 'Reaper\'s screenshot is shown and its screen recording is a button');
  assert.ok(detection.text.includes('Postal:** `8061`') && detection.text.includes('license:reaper1'), 'with the full player block');
  assert.ok(sentAs('Reaper Detection • Event Exploit').includes('Da Trenches • Reaper Detections'));
  assert.ok(hits.some((h) => h.text.includes('they had already left')), 'a player who already left is still logged');
  assert.ok(sentAs('Evidence • Sniper').includes('Da Trenches • Reaper Evidence'));
  assert.ok(sentAs('Reaper Console • 1').includes('Da Trenches • Reaper Console') && hits.some((h) => h.text.includes('esx:giveMoney')));
  const ban = hits.find((h) => h.text.includes('Banned by Reaper'));
  assert.equal(ban.payload.username, 'Da Trenches • Reaper Bans');
  assert.ok(ban.text.includes('**Caught for:** Attempting to teleport') && ban.text.includes('Teleport / Noclip • detected <t:') && ban.text.includes('Ban Manager') && ban.text.includes('15m'));
  // the player's history: Reaper flags + the Reaper ban, so /lookup and every later log show them
  const rec = staffMod.recordFor(sniper.identifiers);
  assert.equal(rec.reaper.count, 1);
  assert.ok(rec.actions.some((a) => a.type === 'ban' && a.source === 'reaper'));
  assert.ok(staffMod.historySummary(rec).includes('1 Reaper flag'));

  // the daily report (posted the day after, once)
  const today = Object.keys(db.reaper.days).sort().at(-1);
  const yesterday = (() => { const d = new Date(Date.now() - 864e5); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
  db.reaper.days[yesterday] = structuredClone(db.reaper.days[today]);
  db.reaper.lastReport = null;
  const beforeReport = hooks.hits.length;
  await bridge.reaperDailyReport(client);
  const [report] = await hitsAfter(beforeReport, 1);
  assert.equal(report.payload.username, 'Da Trenches • Reaper Daily Report');
  assert.ok(report.text.includes('**2 detections**') && report.text.includes('**1 ban**') && report.text.includes('Teleport / Noclip — **1**') && report.text.includes('Most flagged players'));
  assert.equal(await bridge.reaperDailyReport(client), null, 'only once a day');

  // /fivem reaper: Reaper's screenshot + clip of a player, on demand
  const staffUser = fakeMember(fakeUser(), { perms: [PermissionFlagsBits.Administrator], g: staffGuild }).user;
  const i = fakeInteraction({ user: staffUser, g: staffGuild, c: staffClient, options: { id: 7 } });
  await settle();
  const beforeAsk = hooks.hits.length;
  await emojis.withEmojiSet('logs', () => fivemCmds.onCommand['fivem.reaper'](i, staffClient));
  assert.ok(textOf(check(i.edits[0], 'reaper waiting')).includes('Asking Reaper about Tester'));
  const answer = check(i.edits[1], 'reaper evidence reply');
  assert.ok(JSON.stringify(answer).includes('https://cdn.reaperac.com/shots/tester.jpg') && JSON.stringify(answer).includes('https://cdn.reaperac.com/clips/tester.mp4'));
  const [evidence] = await hitsAfter(beforeAsk, 1);
  assert.ok(evidence.text.includes('Requested by:** ') && evidence.payload.username === 'Da Trenches • Reaper Evidence');
  await assert.rejects(emojis.withEmojiSet('logs', () => fivemCmds.onCommand['fivem.reaper'](fakeInteraction({ user: staffUser, g: staffGuild, c: staffClient, options: { id: 999 } }), staffClient)), /No player with that server ID/);
});

const sendBridge = (events) => fetch(`http://127.0.0.1:${bridgePort}/fivem`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: SECRET, events }),
});

await test('bridge v3.5: guns pulled out, ox_inventory items, ESX money; a new player with a gun or big money is flagged (alert role pinged)', async () => {
  const P = (id, name, license) => ({ id, name, ping: 30, postal: { code: '8001', dist: 5 }, identifiers: [`license:${license}`, `discord:2000000000000000${id}`] });
  const rookie = P(41, 'Rookie', 'rookie41');
  const giver = P(42, 'Giver', 'giver42');
  const role = '700000000000000041';
  db.flags.alertRoleId = role;
  try {
    let before = hooks.hits.length;
    await sendBridge([{ type: 'playerJoined', data: { p: rookie, playerCount: 3 } }]);
    await hitsAfter(before, 1);
    before = hooks.hits.length;
    await sendBridge([
      { type: 'weaponOut', data: { p: rookie, weapon: 'WEAPON_KNIFE', hash: 2578778090 } }, // melee: not a gun, not logged
      { type: 'weaponOut', data: { p: rookie, weapon: null, weaponLabel: 'Glock 17', hash: 1234567 } }, // an add-on gun, by its name on the server
      { type: 'itemGot', data: { p: rookie, item: 'WEAPON_CARBINERIFLE', label: 'Carbine Rifle', count: 1, how: 'given', from: giver } },
      { type: 'itemGot', data: { p: rookie, item: 'lockpick', label: 'Lockpick', count: 3, how: 'bought', shop: 'General', price: 150 } },
      { type: 'money', data: { p: rookie, account: 'money', amount: 1_200_000, action: 'add', reason: 'Sold goods', balance: 1_200_500 } },
      { type: 'itemGot', data: { p: rookie, item: 'money', label: 'Money', count: 1_200_000, how: 'created' } }, // ox_inventory's money item: the same $1.2M
      { type: 'money', data: { p: rookie, account: 'money', amount: 1_200_500, action: 'set', reason: 'Sync account with item' } }, // no change: not logged
    ]);
    await waitFor(() => hooks.hits.length >= before + 2, 5000); // the two flags (money is looked at a moment later)
    logs.flushAllDigests();
    // the two flags + Weapons Drawn, Guns Received, Items and Money bundles
    const hits = await hitsAfter(before, 6);
    const t = joined(hits);
    const flags = hits.filter((h) => ['Da Trenches • Unusual Activity', 'Da Trenches • Money Flags'].includes(h.payload.username));
    assert.equal(flags.length, 2, 'one flag for the gun, one for the money (the rifle is the same flag, still quiet)');
    assert.ok(flags.some((f) => f.payload.username === 'Da Trenches • Money Flags' && f.text.includes('New Player With Big Money')), 'money flags have their own channel');
    assert.ok(t.includes('New Player With a Gun') && t.includes('pulled out **Glock 17**') && t.includes('Why this is flagged'));
    assert.ok(t.includes('New Player With Big Money') && t.includes('gained **$1,200,000**') && t.includes('Sold goods'));
    for (const f of flags) {
      assert.deepEqual(f.payload.allowed_mentions, { roles: [role] }, 'HIGH flags ping the alert role');
      assert.ok(f.text.includes(`<@&${role}>`));
    }
    assert.ok(t.includes('Weapons Drawn • 1') && !t.includes('Knife'), 'only guns are logged when pulled out');
    assert.ok(t.includes('was given **1× Carbine Rifle** by **Giver**') && t.includes('bought **3× Lockpick** at **General** for $150'), 'how they got each item');
    const items = hits.find((h) => h.text.includes('Items • 1'));
    const guns = hits.find((h) => h.text.includes('Guns Received • 1'));
    const moneyLog = hits.find((h) => h.text.includes('Money • 1')); // the sync that changed nothing isn't a line
    assert.ok(items && !items.text.includes('1,200,000') && !items.text.includes('Carbine'), 'ox_inventory\'s money item is not logged a second time');
    assert.ok(guns?.text.includes('Carbine Rifle') && guns.payload.username === 'Da Trenches • Guns Received', 'guns received have their own channel');
    assert.ok(moneyLog?.text.includes('**+$1,200,000** cash — Sold goods'), 'ESX\'s "money" account is cash');
    const record = staffMod.recordFor(rookie.identifiers);
    assert.deepEqual(record.flags.map((f) => f.rule).sort(), ['gun_new', 'money_new'], 'flags are kept in their history');
    // where it came from: the money flag sums it up by source; the gun flag says where the gun came from (or why it can't)
    const moneyFlag = flags.find((f) => f.text.includes('New Player With Big Money'));
    assert.ok(moneyFlag.text.includes('**Where it came from:**') && moneyFlag.text.includes('**$1,200,000** cash — "Sold goods"'), 'the reason the paying script gave');
    assert.ok(flags.find((f) => f.text.includes('New Player With a Gun')).text.includes('**Where they got it:**'));
    assert.deepEqual(record.got.map((g) => `${g.kind}:${g.how}`), ['money:created', 'gun:given'], 'the rifle and the big payment are kept in their history');

    // the rifle Giver handed over, pulled out in a later session: the flag still knows where it came from
    before = hooks.hits.length;
    await sendBridge([
      { type: 'playerDropped', data: { p: rookie, reason: 'Exiting', sessionMs: 600_000, playerCount: 2 } },
      { type: 'playerJoined', data: { p: rookie, playerCount: 3 } },
      { type: 'weaponOut', data: { p: rookie, weapon: 'WEAPON_CARBINERIFLE', weaponLabel: 'Carbine Rifle', hash: 2210333304 } },
    ]);
    await waitFor(() => hooks.hits.length >= before + 3, 5000); // the leave, the join and the flag
    await settle();
    const later = (await hitsAfter(before, hooks.hits.length - before)).find((h) => h.text.includes('New Player With a Gun'))?.text ?? '';
    assert.ok(later.includes('pulled out **Carbine Rifle**') && later.includes('**Where they got it:** given by **Giver** `[42]`'), 'from their history');
    assert.ok(later.includes('Carbine Rifle *(given by **Giver**'), 'the session block says it too');
  } finally {
    db.flags.alertRoleId = null;
  }
});

await test('unusual activity: what counts as a gun, money counted once, lots of guns, kill streaks, ban evasion, combat logging', async () => {
  assert.equal(activity.isGun('WEAPON_PISTOL'), true);
  assert.equal(activity.isGun('WEAPON_KNIFE'), false);
  assert.equal(activity.isGun('GADGET_PARACHUTE'), false);
  assert.equal(activity.isGun('WEAPON_STUNGUN'), false, 'a taser is not a gun');
  assert.equal(activity.isGun('Glock 17'), true);
  assert.equal(activity.isGun('3219281620'), true, 'an add-on gun the server has no name for');
  assert.equal(activity.isGunItem('weapon_pistol'), true);
  assert.equal(activity.isGunItem('WEAPON_BAT'), false);
  assert.equal(activity.isGunItem('lockpick'), false);

  // money: ESX's event + ox_inventory's money item are one change; two separate payments of the same size are two
  const vet = { id: 51, name: 'Vet', identifiers: ['license:vet51'] };
  assert.equal(activity.noteMoney(vet, { account: 'money', amount: 1000 }).change, 1000);
  assert.deepEqual(activity.noteMoney(vet, { account: 'money', amount: 1000, via: 'item' }), { duplicate: true });
  assert.equal(activity.noteMoney(vet, { account: 'money', amount: 1000 }).change, 1000, 'a second $1,000 counts');
  assert.equal(activity.noteMoney(vet, { account: 'bank', amount: 2000, action: 'remove' }).change, -2000);

  // anyone (not only new players) getting 4 guns in 10 minutes
  let before = hooks.hits.length;
  for (const gun of ['WEAPON_PISTOL', 'WEAPON_SMG', 'WEAPON_PUMPSHOTGUN', 'WEAPON_CARBINERIFLE']) {
    assert.equal(activity.noteItem(vet, { item: gun, how: 'bought', shop: 'Ammunation', price: 2500 }), 'gun');
  }
  let [hit] = await hitsAfter(before, 1);
  assert.ok(hit.text.includes('Lots of Guns at Once') && hit.text.includes('**4 guns** in 10 minutes') && hit.text.includes('bought'));
  assert.ok(hit.text.includes('**Where they came from:** 4× bought at **Ammunation**'), 'grouped by where they came from');

  // a kill streak
  before = hooks.hits.length;
  for (let n = 0; n < 4; n++) activity.noteKill(vet, { id: 60 + n, name: `Victim${n}`, identifiers: [`license:victim${n}`] }, { weapon: 'WEAPON_PISTOL' });
  [hit] = await hitsAfter(before, 1);
  assert.ok(hit.text.includes('Kill Streak'));

  // money: a new player is flagged once they gain $1,000,000 within 30 minutes, not before
  assert.deepEqual([db.flags.bigMoney, db.flags.hugeMoney, db.flags.richBalance], [1_000_000, 1_000_000, 1_000_000]);
  const newbie = { id: 55, name: 'Newbie', identifiers: ['license:newbie55'] };
  staffMod.trackJoin(newbie);
  before = hooks.hits.length;
  activity.noteMoney(newbie, { account: 'bank', amount: 900_000, reason: 'Paycheck' });
  await sleep(activity.timing.moneyDelay + 400);
  await settle();
  assert.equal(hooks.hits.length, before, '$900,000 is under the limit: no flag');
  activity.noteMoney(newbie, { account: 'bank', amount: 200_000, reason: 'Sold a car' });
  [hit] = await hitsAfter(before, 1);
  assert.ok(hit.text.includes('New Player With Big Money') && hit.text.includes('gained **$1,100,000**'));
  const [paycheck, car] = ['**$900,000** bank — "Paycheck"', '**$200,000** bank — "Sold a car"'].map((s) => hit.text.indexOf(s));
  assert.ok(hit.text.includes('**Where it came from:**') && paycheck > 0 && car > paycheck, 'one line per source, biggest first');

  // logging in rich (next session): where the money came from is in their history
  before = hooks.hits.length;
  activity.noteJoin(newbie);
  activity.noteCharacter(newbie, { cash: 0, bank: 1_100_000, char: 'Nate New' });
  [hit] = await hitsAfter(before, 1);
  assert.ok(hit.text.includes('New Player Logged In Rich') && hit.text.includes('**$900,000** bank — "Paycheck" <t:'), 'from their history');
  // an admin set the balance (what it was before is unknown): said so, with what ESX's admin commands give as the reason
  const granted = { id: 56, name: 'Granted', identifiers: ['license:granted56'] };
  staffMod.trackJoin(granted);
  activity.noteMoney(granted, { account: 'bank', amount: 5_000_000, action: 'set', reason: 'Government Grant' });
  before = hooks.hits.length;
  activity.noteJoin(granted);
  activity.noteCharacter(granted, { cash: 0, bank: 5_000_000 });
  [hit] = await hitsAfter(before, 1);
  assert.ok(hit.text.includes('their balance was set') && hit.text.includes('bank balance set to **$5,000,000** — "Government Grant"') && hit.text.includes('/giveaccountmoney'));

  // ban evasion: same Discord as a banned player, new licence
  const banned = { id: 70, name: 'Cheater', identifiers: ['license:cheat70', 'discord:200000000000000070'] };
  staffMod.trackJoin(banned);
  staffMod.trackDrop(banned, 60_000);
  staffMod.trackAction(banned.identifiers, { type: 'ban', by: 'Admin', reason: 'Aimbot', ref: 'BX70' });
  before = hooks.hits.length;
  const lines = activity.noteAlts({ id: 71, name: 'TotallyNew', identifiers: ['license:alt71', 'discord:200000000000000070'] });
  assert.ok(lines[0].includes('Cheater') && lines[0].includes('banned'));
  [hit] = await hitsAfter(before, 1);
  assert.ok(hit.text.includes('Possible Ban Evasion') && hit.text.includes('Aimbot') && hit.text.includes('shares a **discord** with **Cheater**'));

  // combat logging: leaves seconds after being shot (a restart isn't)
  const shooter = { id: 80, name: 'Shooter', identifiers: ['license:shoot80'] };
  const runner = { id: 81, name: 'Runner', identifiers: ['license:run81'] };
  const calm = { id: 82, name: 'Calm', identifiers: ['license:calm82'] };
  activity.noteHit(shooter, runner, { hits: 3, hp: 60, weapons: ['WEAPON_PISTOL'], seconds: 2 });
  activity.noteHit(shooter, calm, { hits: 1, hp: 10, weapons: ['WEAPON_PISTOL'], seconds: 1 });
  before = hooks.hits.length;
  assert.equal(activity.noteDrop(calm, { reason: 'Server shutting down: scheduled restart' }).combatLog, null, 'a restart is not combat logging');
  const drop = activity.noteDrop(runner, { reason: 'Exiting' });
  assert.equal(drop.combatLog?.otherName, 'Shooter');
  [hit] = await hitsAfter(before, 1);
  assert.ok(hit.text.includes('Left Mid-Fight (Combat Logging?)') && hit.text.includes('Shooter'));

  // a flag that's off sends nothing
  db.flags.enabled = false;
  before = hooks.hits.length;
  for (const gun of ['WEAPON_PISTOL', 'WEAPON_SMG', 'WEAPON_PUMPSHOTGUN', 'WEAPON_CARBINERIFLE']) activity.noteItem(calm, { item: gun, how: 'created' });
  await settle();
  assert.equal(hooks.hits.length, before, 'flags switched off');
  db.flags.enabled = true;
});

await test('/fivem (staff bot): announce, dm, kick, players, console reach the server with the secret', async () => {
  // run exactly like the staff bot's router does: in the staff server, with the staff bot's emojis
  const run = (name, i) => emojis.withEmojiSet('logs', () => fivemCmds.onCommand[name](i, staffClient));
  const cmdsStart = fx.cmds.length; // earlier tests (Reaper) already sent commands
  const staffAdminUser = fakeMember(fakeUser(), { perms: [PermissionFlagsBits.Administrator], g: staffGuild }).user;
  const mk = (options) => fakeInteraction({ user: staffAdminUser, g: staffGuild, c: staffClient, options });
  let i = mk({ message: 'Server restart in 5' });
  await run('fivem.announce', i);
  const announced = check(i.edits[0], 'announce');
  assert.ok(!/<:p_\w+:8\d+>/.test(JSON.stringify(announced)), 'reply uses the staff bot\'s emojis');
  i = mk({ id: 7, message: 'come to the PD' });
  await run('fivem.dm', i);
  check(i.edits[0], 'dm');
  i = mk({ id: 7, reason: 'afk' });
  await run('fivem.kick', i);
  check(i.edits[0], 'kick');
  i = mk({});
  await run('fivem.players', i);
  assert.ok(textOf(check(i.edits[0], 'players')).includes('<@200000000000000001>'));
  i = mk({ command: 'ensure qb-core' });
  await run('fivem.console', i);
  check(i.edits[0], 'console');
  // screenshot: the server answers right away, the picture arrives on its own and is shown to the staff member + logged
  await settle(); // let the console command's log land first
  const before = hooks.hits.length;
  i = mk({ id: 7 });
  await run('fivem.screenshot', i);
  assert.ok(textOf(check(i.edits[0], 'screenshot waiting')).includes('Taking a screenshot of Tester'));
  const shotReply = i.edits[1];
  assert.equal(shotReply.files?.length, 1, 'the picture is attached');
  assert.ok(textOf(check(shotReply, 'screenshot reply')).includes('Tester\'s screen'));
  assert.ok(JSON.stringify(body(shotReply)).includes(`attachment://${shotReply.files[0].name}`), 'shown in a media gallery');
  const [shotLog] = await hitsAfter(before, 1);
  assert.ok(shotLog.text.includes('Requested by') && shotLog.text.includes('Postal:** `9080`'), 'screenshot log with the player block');
  assert.equal(shotLog.payload.username, 'Da Trenches • Screenshots');
  assert.ok(textOf(body(shotReply)).includes('also saved in 📸》screenshots'), 'the reply says where it was saved');
  assert.equal(shotLog.files.length, 1, 'the screenshot log has the image');
  const sent = fx.cmds.slice(cmdsStart);
  assert.deepEqual(sent.map((c) => c.action), ['announce', 'dm', 'kick', 'players', 'console', 'screenshot']);
  assert.ok(fx.cmds.every((c) => c.secret === SECRET));
  assert.ok(sent.every((c) => c.author === undefined || c.author === staffAdminUser.username), 'author is the staff member');
  await assert.rejects(run('fivem.screenshot', mk({ id: 999 })), /No player with that server ID/);
  await assert.rejects(fivemCmds.bridgeCommand('kick', { id: 999 }), /No player with that server ID/);
  const n = fakeInteraction({ user: fakeMember(fakeUser(), { perms: [PermissionFlagsBits.ManageGuild], g: staffGuild }).user, g: staffGuild, c: staffClient, options: { command: 'quit' } });
  await run('fivem.console', n);
  assert.ok(textOf(body(n.replies[0])).includes('Administrator only'));
});

await test('screenshots: datrenches_bridge 3.5.1 says how far it got, so one that never comes says where it got stuck', async () => {
  const pull = await import('../src/pull.js');
  const post = (payload) => fetch(`http://127.0.0.1:${bridgePort}/fivem/screenshot`, { method: 'POST', body: JSON.stringify({ secret: SECRET, ...payload }) });
  // waits for screenshot `id` while sending the steps (numbers = pause), and gives back why it didn't come
  const outcome = async (id, ms, ...steps) => {
    const arrived = bridge.waitForScreenshot(id, ms).then(() => 'arrived', (err) => err.message);
    for (const s of steps) {
      if (typeof s === 'number') await sleep(s);
      else await post({ requestId: id, ...s });
    }
    return arrived;
  };
  pull.pullReset(); // no bridge version known
  assert.match(await outcome('s1', 200), /^No screenshot came back within \d+ seconds\. The player may have left/, 'nothing heard back');
  assert.match(await outcome('s2', 300, { stage: 'taking' }), /^Their game got the request but didn't finish the picture/);
  // once it's on its way the wait gets longer, and the size is shown
  const t0 = Date.now();
  assert.match(await outcome('s3', 300, { stage: 'taking' }, 200, { stage: 'sending', size: 358_400 }), /^Their game took the picture \(350 KB\), but it didn't arrive/);
  assert.ok(Date.now() - t0 >= 330, `waited longer once it was on its way (${Date.now() - t0} ms)`);
  // what the bridge reports when it gives up comes back right away, in words
  const t1 = Date.now();
  assert.match(await outcome('s4', 5000, { stage: 'taking' }, { fail: 'left' }), /left the server before/);
  assert.match(await outcome('s5', 5000, { fail: 'noAnswer' }), /`client\.lua`.*restart datrenches_bridge/);
  assert.match(await outcome('s6', 5000, { error: 'screenshot-basic is not running in their game' }), /^Their game couldn't take it: screenshot-basic is not running/);
  assert.match(await outcome('s7', 5000, { fail: 'constructor' }), /^Their game sent no image/, 'only known codes are looked up');
  assert.ok(Date.now() - t1 < 3000, 'no waiting for the timeout');
  // an older bridge on the server (3.5.0 lets screenshot-basic upload the picture): the message says to update it
  const held = pull.onPoll({ version: '3.5.0' }, null);
  assert.match(await outcome('s8', 200), /v3\.5\.0.*upload the new datrenches_bridge \(every file in it\).*`restart datrenches_bridge`/);
  pull.pullReset();
  await held;
  // a stage with nobody waiting (an anticheat screenshot) posts nothing
  await settle();
  const before = hooks.hits.length;
  await post({ requestId: 'nobody', stage: 'taking' });
  await settle();
  // (other logs can land in this window from the bots' own timers, so only screenshot posts count)
  const extra = await Promise.all(hooks.hits.slice(before).map(checkHit));
  assert.deepEqual(extra.map((h) => h.text).filter((t) => /screenshot|nobody/i.test(t)), [], 'a stage on its own posts nothing');
  if (extra.length) console.log(`  (other logs meanwhile: ${extra.map((h) => h.text.split('\n')[0]).join(' | ')})`);
});

await test('webm.js: writes the length into a MediaRecorder clip (so it can be skipped through), leaves other files alone', async () => {
  const webm = await import('../src/webm.js');
  const png = Buffer.from(TINY_PNG, 'base64');
  assert.ok(webm.isWebm(FAKE_WEBM) && !webm.isWebm(png));
  assert.equal(webm.webmDuration(FAKE_WEBM), null, 'MediaRecorder leaves the length out');
  const fixed = webm.fixWebmDuration(FAKE_WEBM, 15_250);
  assert.equal(fixed.length, FAKE_WEBM.length + 11);
  assert.equal(webm.webmDuration(fixed), 15_250);
  assert.ok(fixed.subarray(-60).equals(FAKE_WEBM.subarray(-60)), 'the video itself is untouched');
  assert.equal(webm.webmDuration(webm.fixWebmDuration(fixed, 9000)), 9000, 'a length that is already there is filled in');
  // an Info section that grows past 126 bytes gets a longer size field
  const bigInfo = ebml('1549a966', Buffer.concat([ebml('2ad7b1', Buffer.from([0x0f, 0x42, 0x40])), ebml('4d80', Buffer.alloc(110, 65))]));
  const big = webmOf(bigInfo, ebml('1f43b675', ebml('e7', Buffer.from([0]))));
  const bigFixed = webm.fixWebmDuration(big, 4000);
  assert.equal(bigFixed.length, big.length + 11 + 7);
  assert.equal(webm.webmDuration(bigFixed), 4000);
  // a seek index before Info (adding the length would move what it points at), not a WebM, cut short, no length: as they are
  const seek = webmOf(ebml('114d9b74', Buffer.alloc(8)), webmInfo);
  assert.equal(webm.fixWebmDuration(seek, 1000), seek);
  assert.equal(webm.fixWebmDuration(png, 1000), png);
  const cut = Buffer.concat([FAKE_WEBM.subarray(0, 30), Buffer.alloc(5)]);
  assert.equal(webm.fixWebmDuration(cut, 1000), cut);
  assert.equal(webm.fixWebmDuration(FAKE_WEBM, 0), FAKE_WEBM);
});

await test('screen clips (datrenches_bridge 3.6): /fivem clip brings back a video with the cheat check, and it is logged', async () => {
  const webm = await import('../src/webm.js');
  const run = (name, i) => emojis.withEmojiSet('logs', () => fivemCmds.onCommand[name](i, staffClient));
  const staffAdminUser = fakeMember(fakeUser(), { perms: [PermissionFlagsBits.Administrator], g: staffGuild }).user;
  const mk = (options) => fakeInteraction({ user: staffAdminUser, g: staffGuild, c: staffClient, options });
  await settle();
  const before = hooks.hits.length;
  const i = mk({ id: 7, seconds: 10 });
  await run('fivem.clip', i);
  assert.ok(textOf(check(i.edits[0], 'clip waiting')).includes('Recording Tester\'s screen'));
  const sent = fx.cmds.at(-1);
  assert.deepEqual([sent.action, sent.id, sent.seconds, sent.by], ['clip', 7, 10, staffAdminUser.username]);
  const clipReply = i.edits[1];
  assert.equal(clipReply.files?.length, 1, 'the clip is attached');
  assert.match(clipReply.files[0].name, /^clip-7-\d+\.webm$/);
  assert.equal(webm.webmDuration(clipReply.files[0].attachment), 10_000, 'its length is written into the file, so Discord\'s player can skip around');
  const t = textOf(check(clipReply, 'clip reply'));
  assert.ok(t.includes('Tester\'s screen') && t.includes('10 second clip'), t);
  assert.ok(t.includes('Cheat check') && t.includes('**Godmode ON**') && t.includes('**weapon ×2.5**'), 'the cheat check came with it');
  assert.ok(t.includes('60 fps') && t.includes('your server doesn\'t have:** `menu_x`'), 'what their own game said');
  assert.ok(JSON.stringify(body(clipReply)).includes(`attachment://${clipReply.files[0].name}`), 'shown in a media gallery (Discord plays it there)');
  const [clipLog] = await hitsAfter(before, 1);
  assert.ok(clipLog.text.includes('Screen Clip') && clipLog.text.includes('Requested by') && clipLog.text.includes('10 seconds'), 'clip log');
  assert.ok(clipLog.text.includes('Postal:** `9080`') && clipLog.text.includes('Godmode ON'), 'with the player block and the cheat check');
  assert.equal(clipLog.files.length, 1);
  assert.match(clipLog.files[0], /\.webm$/);
  assert.equal(clipLog.payload.username, 'Da Trenches • Screen Clips', 'clips have their own log, next to the screenshots');
  assert.ok(t.includes('also saved in 🎥》screen-clips'), 'the reply says where it was saved');
  // up to a whole minute (datrenches_bridge 3.6.5)
  const long = mk({ id: 7, seconds: 60 });
  await run('fivem.clip', long);
  assert.equal(fx.cmds.at(-1).seconds, 60, 'a whole minute is asked for');
  assert.ok(textOf(check(long.edits[0], 'long clip waiting')).includes('Recording 60 seconds'));
  assert.ok(textOf(check(long.edits.at(-1), 'long clip reply')).includes('60 second clip'));
  const option = fivemCmds.commands[0].toJSON().options.find((o) => o.name === 'clip').options.find((o) => o.name === 'seconds');
  assert.equal(option.max_value, 60, '/fivem clip seconds goes up to 60');
  await assert.rejects(run('fivem.clip', mk({ id: 999 })), /No player with that server ID/);
});

await test('screen clips: one that never comes says where it got stuck; an older bridge is told to update', async () => {
  const pull = await import('../src/pull.js');
  const run = (name, i) => emojis.withEmojiSet('logs', () => fivemCmds.onCommand[name](i, staffClient));
  const staffAdminUser = fakeMember(fakeUser(), { perms: [PermissionFlagsBits.Administrator], g: staffGuild }).user;
  const mk = (options) => fakeInteraction({ user: staffAdminUser, g: staffGuild, c: staffClient, options });
  const post = (payload) => fetch(`http://127.0.0.1:${bridgePort}/fivem/clip`, { method: 'POST', body: JSON.stringify({ secret: SECRET, ...payload }) });
  const outcome = async (id, seconds, ...steps) => { // waits for clip `id` while sending the steps (numbers = pause)
    const arrived = bridge.waitForClip(id, seconds).then(() => 'arrived', (err) => err.message);
    for (const s of steps) {
      if (typeof s === 'number') await sleep(s);
      else await post({ requestId: id, ...s });
    }
    return arrived;
  };
  const saved = { ...bridge.clipTiming };
  Object.assign(bridge.clipTiming, {
    answer: 200, start: 200, extra: 150, minSend: 300, bytesPerMs: 1e9,
  });
  try {
    pull.pullReset(); // no bridge version known
    assert.match(await outcome('c1', 0.1), /^No clip came back within \d+ seconds\. The player may have left/);
    assert.match(await outcome('c2', 0.1, { stage: 'starting' }), /the recorder didn't start/);
    assert.match(await outcome('c3', 0.1, { stage: 'starting' }, { stage: 'recording', seconds: 0.1 }), /^Their game was recording, but the clip didn't come back/);
    const t0 = Date.now();
    assert.match(await outcome('c4', 0.1, { stage: 'recording', seconds: 0.1 }, 100, { stage: 'sending', size: 3 * 1048576 }), /^Their game recorded the clip \(3\.0 MB\), but it didn't arrive/);
    assert.ok(Date.now() - t0 >= 380, `waited longer once it was on its way (${Date.now() - t0} ms)`);
    // what the bridge reports when it gives up comes back right away, in words
    const t1 = Date.now();
    assert.match(await outcome('c5', 5, { stage: 'recording' }, { fail: 'left' }), /left the server before their game sent the clip/);
    assert.match(await outcome('c6', 5, { fail: 'tooBig' }), /too big to post/);
    assert.match(await outcome('c7', 5, { fail: 'noAnswer' }), /`clip\.html` and `fxmanifest\.lua`/);
    assert.match(await outcome('c8', 5, { error: 'MediaRecorder is not supported' }), /^Their game couldn't record it: MediaRecorder is not supported/);
    assert.match(await outcome('c9', 5, { video: Buffer.from('not a video at all').toString('base64') }), /isn't a video/);
    assert.match(await outcome('c10', 5, { fail: 'constructor' }), /^Their game sent no video/, 'only known codes are looked up');
    assert.ok(Date.now() - t1 < 3000, 'no waiting for the timeout');
    // a clip that fails with nobody waiting (an automatic one) posts nothing
    await settle();
    const before = hooks.hits.length;
    await post({ requestId: 'nobody', stage: 'recording' });
    await post({ fail: 'left' });
    await settle();
    const extra = await Promise.all(hooks.hits.slice(before).map(checkHit));
    assert.deepEqual(extra.map((h) => h.text).filter((t) => /clip|nobody/i.test(t)), [], 'nothing posted');
    // the server's bridge is older than 3.6: /fivem clip says so before asking it
    const held = pull.onPoll({ version: '3.5.1' }, null);
    assert.match(await outcome('c11', 0.1), /v3\.5\.1, and clips need v3\.6\.0/);
    let i = mk({ id: 7 });
    await run('fivem.clip', i);
    assert.ok(textOf(check(i.edits[0], 'clip on an old bridge')).includes('Update the bridge first'));
    pull.pullReset();
    await held;
    // a bridge before 3.6.5 records at most 30 seconds: Clip 1 min asks it for 30 and says why
    const held362 = pull.onPoll({ version: '3.6.2' }, null);
    assert.equal(bridge.clipLength(60).seconds, 30);
    assert.match(bridge.clipLength(60).note, /v3\.6\.2, which records at most 30 seconds.*v3\.6\.5/);
    assert.deepEqual(bridge.clipLength(20), { seconds: 20, note: null }, 'up to 30 seconds works on every 3.6 bridge');
    pull.pullReset();
    await held362;
    assert.deepEqual(bridge.clipLength(60), { seconds: 60, note: null }, 'a whole minute on 3.6.5 (or when the version isn\'t known)');
    assert.deepEqual([bridge.clipLength(500).seconds, bridge.clipLength(1).seconds], [60, 5], 'never more than a minute or less than 5 seconds');
    // ...and when the version isn't known, its "Unknown action" answer becomes the same advice
    fx.oldBridge = true;
    try {
      await assert.rejects(run('fivem.clip', mk({ id: 7 })), /Upload the new datrenches_bridge \(every file in it\)/);
      await assert.rejects(run('fivem.check', mk({ id: 7 })), /Upload the new datrenches_bridge/);
    } finally {
      fx.oldBridge = false;
    }
    // their game failed to record: the staff member hears why
    fx.clipFail = { error: 'their game is already recording a clip' };
    try {
      i = mk({ id: 7 });
      await run('fivem.clip', i);
      assert.ok(textOf(check(i.edits.at(-1), 'clip failed')).includes('already recording a clip'));
    } finally {
      fx.clipFail = null;
    }
  } finally {
    Object.assign(bridge.clipTiming, saved);
  }
});

await test('cheat checks (datrenches_bridge 3.6): /fivem check, the anticheat card for a flagged player, the cheat check on screenshots', async () => {
  const run = (name, i) => emojis.withEmojiSet('logs', () => fivemCmds.onCommand[name](i, staffClient));
  const staffAdminUser = fakeMember(fakeUser(), { perms: [PermissionFlagsBits.Administrator], g: staffGuild }).user;
  const mk = (options) => fakeInteraction({ user: staffAdminUser, g: staffGuild, c: staffClient, options });
  // /fivem check: what the server sees right now, with buttons for a screenshot or clip
  let i = mk({ id: 7 });
  await run('fivem.check', i);
  const card = check(i.edits[0], '/fivem check');
  const t = textOf(card);
  assert.ok(t.includes('Cheat check: Tester') && t.includes('**Godmode ON**') && t.includes('**weapon ×2.5**'), t);
  assert.ok(t.includes('Health 100/100') && t.includes('Armour 50/100') && t.includes('Something above is off'), 'health, armour and a warning');
  assert.ok(JSON.stringify(card).includes('"custom_id":"lg:s:7:') && JSON.stringify(card).includes('Screenshot + clip') && !JSON.stringify(card).includes('"custom_id":"lg:c:7:'), 'one Screenshot + clip button under it');
  assert.equal(fx.cmds.at(-1).action, 'signs');
  await assert.rejects(run('fivem.check', mk({ id: 999 })), /No player with that server ID/);
  // a clean player: no warning
  const calm = textOf(check(ui.v2(await bridge.checkCard(staffClient, {
    name: 'Calm', p: { id: 4, name: 'Calm', identifiers: ['license:calm4'] }, signs: { godmode: false, superJump: false, visible: true, noCollision: false, weaponDamage: 1, health: 150, maxHealth: 200, armour: 0, maxArmour: 100, cameraDist: 2, speed: 0, inVehicle: false },
  })), 'clean check'));
  assert.ok(calm.includes('Godmode off') && !calm.includes('Something above is off'), calm);
  assert.equal(bridge.signsLookBad({ noCollision: true }), true);
  assert.equal(bridge.signsLookBad({ weaponDamage: 1, health: 200, maxHealth: 200 }), false);
  // the signs block: older bridges send none, so it's left out; odd things are marked
  assert.deepEqual(bridge.signLines(null, null), []);
  const lines = bridge.signLines({ superJump: true, visible: false, health: 300, maxHealth: 200, cameraDist: 140, speed: 30, inVehicle: false, staff: 'txAdmin menu' }, { stoppedInGame: ['ac_core'], spectating: true, resources: 90 }).join('\n');
  for (const bit of ['Super jump ON', 'Invisible', 'above the maximum', 'Camera 140 m', 'Moving 30 m/s on foot', 'spectating someone', 'stopped in their game:** `ac_core`', 'Staff** (txAdmin menu)']) {
    assert.ok(lines.includes(bit), `signLines: ${bit}`);
  }

  // the bridge's 15-second check found something: anticheat card, flag on their history
  await settle();
  const before = hooks.hits.length;
  const p = { id: 7, name: 'Tester', ping: 30, identifiers: ['license:abc123', 'discord:200000000000000001'] };
  const flagsBefore = staffMod.recordFor(p.identifiers)?.flags?.length ?? 0;
  await sendBridge([{
    type: 'cheatSign',
    data: {
      p, found: ['weaponDamage', 'notOnServer'], level: 'high', signs: FAKE_SIGNS, notOnServer: ['menu_x'], stoppedInGame: [], resources: 121, screenshot: true, clip: true,
    },
  }]);
  const [ac] = await hitsAfter(before, 1);
  assert.ok(ac.text.includes('Cheat Check • 2 signs') && ac.text.includes('Severity: HIGH'), ac.text);
  assert.ok(ac.text.includes('Weapon damage ×2.5') && ac.text.includes('resources your server doesn\'t have: `menu_x`'), 'what was found, in words');
  assert.ok(ac.text.includes('A screenshot and a clip of their screen are on their way to 📸》screenshots and 🎥》screen-clips'), 'evidence is on its way, and where to');
  assert.equal(ac.payload.username, 'Da Trenches • Cheat Checks', 'cheat checks have their own channel');
  assert.ok(ac.text.includes('License:** `license:abc123`'), 'with every identifier');
  const r = staffMod.recordFor(p.identifiers);
  assert.equal(r.flags.length, Math.min(20, flagsBefore + 1));
  assert.deepEqual([r.flags[0].rule, r.flags[0].severity], ['cheat_check', 'high']);
  // unknown signs are ignored, and nothing is posted for them
  await settle();
  const quiet = hooks.hits.length;
  await sendBridge([{ type: 'cheatSign', data: { p, found: ['constructor'], level: 'high' } }]);
  await settle();
  const extra = await Promise.all(hooks.hits.slice(quiet).map(checkHit));
  assert.deepEqual(extra.filter((h) => h.text.includes('Cheat Check')), []);

  // a 3.6 screenshot carries the cheat check too (shown in the reply and the log)
  await settle();
  const shotBefore = hooks.hits.length;
  const requestId = 'shot-with-signs';
  const arrived = bridge.waitForScreenshot(requestId, 5000);
  await fetch(`http://127.0.0.1:${bridgePort}/fivem/screenshot`, {
    method: 'POST',
    body: JSON.stringify({
      secret: SECRET, requestId, p, image: `data:image/png;base64,${TINY_PNG}`, signs: FAKE_SIGNS, game: FAKE_GAME,
    }),
  });
  const shot = await arrived;
  assert.deepEqual(shot.signs, FAKE_SIGNS);
  const reply = check(ui.v2(fivemCmds.screenCard('Tester', shot)), 'screenshot card with signs', { kept: [shot.name] });
  assert.ok(textOf(reply).includes('Godmode ON') && textOf(reply).includes('`menu_x`'));
  const [shotLog] = await hitsAfter(shotBefore, 1);
  assert.ok(shotLog.text.includes('Cheat check') && shotLog.text.includes('Godmode ON'), 'the screenshot log has it');
});

await test('the FiveM bridge\'s Lua files hold together (every block closed, brackets matched, strings ended)', () => {
  // Not a Lua parser: a quick check for the mistakes that stop a resource from starting at all
  const shape = (src) => {
    const problems = [];
    const blocks = []; // [keyword, line]
    const brackets = []; // [char, line]
    const PAIR = { ')': '(', ']': '[', '}': '{' };
    let line = 1;
    let i = 0;
    const longOpen = (at) => /^\[(=*)\[/.exec(src.slice(at, at + 12));
    const skipPast = (close, from, what) => { // to just after `close`, counting lines
      const end = src.indexOf(close, from);
      if (end < 0) problems.push(`${what} from line ${line} never ends`);
      const stop = end < 0 ? src.length : end + close.length;
      for (let k = from; k < stop; k += 1) if (src[k] === '\n') line += 1;
      return stop;
    };
    while (i < src.length) {
      const c = src[i];
      if (c === '\n') { line += 1; i += 1; continue; }
      if (c === '-' && src[i + 1] === '-') {
        const lb = longOpen(i + 2);
        if (lb) { i = skipPast(`]${lb[1]}]`, i + 2 + lb[0].length, 'long comment'); continue; }
        const nl = src.indexOf('\n', i);
        i = nl < 0 ? src.length : nl;
        continue;
      }
      if (c === '[' && longOpen(i)) { const lb = longOpen(i); i = skipPast(`]${lb[1]}]`, i + lb[0].length, 'long string'); continue; }
      if (c === '"' || c === '\'') {
        let k = i + 1;
        while (k < src.length && src[k] !== c) {
          if (src[k] === '\n') { problems.push(`string on line ${line} never ends`); break; }
          k += src[k] === '\\' ? 2 : 1;
        }
        i = k + 1;
        continue;
      }
      if (/[0-9]/.test(c)) { while (i < src.length && /[0-9A-Za-z_.]/.test(src[i])) i += 1; continue; }
      if (/[A-Za-z_]/.test(c)) {
        let k = i;
        while (k < src.length && /[A-Za-z0-9_]/.test(src[k])) k += 1;
        const word = src.slice(i, k);
        if (['function', 'if', 'do', 'repeat'].includes(word)) blocks.push([word, line]); // while/for open with their `do`
        else if (word === 'end' || word === 'until') {
          const open = blocks.pop();
          if (!open) problems.push(`\`${word}\` on line ${line} closes nothing`);
          else if ((word === 'until') !== (open[0] === 'repeat')) problems.push(`\`${word}\` on line ${line} doesn't fit \`${open[0]}\` from line ${open[1]}`);
        }
        i = k;
        continue;
      }
      if ('([{'.includes(c)) brackets.push([c, line]);
      else if (PAIR[c]) {
        const open = brackets.pop();
        if (!open || open[0] !== PAIR[c]) problems.push(`\`${c}\` on line ${line} doesn't match${open ? ` \`${open[0]}\` from line ${open[1]}` : ''}`);
      }
      i += 1;
    }
    for (const [word, at] of blocks) problems.push(`\`${word}\` from line ${at} is never closed with end`);
    for (const [ch, at] of brackets) problems.push(`\`${ch}\` from line ${at} is never closed`);
    return problems;
  };
  assert.deepEqual(shape('local f = function() if a then x = { [1] = "e\\"nd" } end end -- end\n--[[ end ]]'), [], 'the check itself reads strings and comments');
  assert.equal(shape('if a then\n  b()\n').length, 1, 'the check itself notices a missing end');
  for (const f of ['server.lua', 'client.lua', 'fxmanifest.lua']) {
    const problems = shape(fs.readFileSync(path.join(ROOT, 'fivem/datrenches_bridge', f), 'utf8'));
    assert.deepEqual(problems, [], `${f}: ${problems.join('; ')}`);
  }
});

await test('the FiveM bridge\'s files fit together: the clip page loads, and every event one side sends, the other side handles', () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, 'fivem/datrenches_bridge', f), 'utf8');
  const [server, client, manifest, page] = ['server.lua', 'client.lua', 'fxmanifest.lua', 'clip.html'].map(read);
  // fxmanifest.lua loads clip.html as the resource's page and sends it to players
  assert.match(manifest, /^ui_page 'clip\.html'/m);
  assert.match(manifest, /^files \{[^}]*'clip\.html'[^}]*\}/m);
  assert.match(manifest, /^client_script 'client\.lua'/m);
  const version = manifest.match(/^version\s+'([^']+)'/m)[1];
  assert.equal(server.match(/^local VERSION = '([^']+)'/m)?.[1], version, 'server.lua has the same version');
  assert.ok(client.includes(`v${version}`) && page.includes(`v${version}`), 'client.lua and clip.html say the same version');
  // the page's script is valid JavaScript (a syntax error would stop every clip)
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 1);
  assert.doesNotThrow(() => new vm.Script(scripts[0], { filename: 'clip.html' }));
  // it records, reports and sends through the NUI callbacks client.lua registers
  const posted = new Set([...page.matchAll(/send\('(\w+)'/g)].map((m) => m[1]));
  const nui = new Set([...client.matchAll(/RegisterNUICallback\('(\w+)'/g)].map((m) => m[1]));
  assert.deepEqual([...posted].sort(), ['clipChunk', 'clipStage']);
  for (const name of posted) assert.ok(nui.has(name), `client.lua handles the page's ${name}`);
  assert.ok(page.includes('\'datrenches:clip\'') && client.includes('type = \'datrenches:clip\''), 'the page listens for the message client.lua sends');
  // every event the game sends to the server is registered there, and the other way round
  const fired = (src, fn) => new Set([...src.matchAll(new RegExp(`${fn}\\('(datrenches_bridge:\\w+)'`, 'g'))].map((m) => m[1]));
  const registered = (src) => new Set([...src.matchAll(/RegisterNetEvent\('(datrenches_bridge:\w+)'/g)].map((m) => m[1]));
  const toServer = new Set([...fired(client, 'TriggerServerEvent'), ...[...client.matchAll(/TriggerLatentServerEvent\('(datrenches_bridge:\w+)'/g)].map((m) => m[1])]);
  const toClient = new Set([...server.matchAll(/TriggerClientEvent\('(datrenches_bridge:\w+)'/g)].map((m) => m[1]));
  for (const ev of ['datrenches_bridge:clipStage', 'datrenches_bridge:clipChunk', 'datrenches_bridge:gameInfo', 'datrenches_bridge:resources', 'datrenches_bridge:shotStage', 'datrenches_bridge:shot', 'datrenches_bridge:shots']) {
    assert.ok(toServer.has(ev), `client.lua sends ${ev}`);
  }
  for (const ev of toServer) assert.ok(registered(server).has(ev), `server.lua handles ${ev}`);
  for (const ev of ['datrenches_bridge:takeClip', 'datrenches_bridge:takeShot', 'datrenches_bridge:recheck']) assert.ok(toClient.has(ev), `server.lua sends ${ev}`);
  for (const ev of toClient) assert.ok(registered(client).has(ev), `client.lua handles ${ev}`);
  // the bot answers the commands server.lua offers for clips and cheat checks
  assert.ok(/^function commands\.clip\(d\)/m.test(server) && /^function commands\.signs\(d\)/m.test(server));
  // no secret in the files that get uploaded to the FiveM server
  for (const [f, src] of [['server.lua', server], ['client.lua', client], ['clip.html', page], ['sign.js', read('sign.js')]]) {
    assert.ok(!/(?:secret|token)\s*=\s*'[A-Za-z0-9_-]{16,}'/i.test(src), `${f} has no secret in it`);
  }
});

await test('relay: the bot posts its relay address (signed) in Discord, and datrenches_bridge 3.6.1 can follow it', async () => {
  const relay = await import('../src/relay.js');
  const pull = await import('../src/pull.js');
  const read = (f) => fs.readFileSync(path.join(ROOT, 'fivem/datrenches_bridge', f), 'utf8');
  const file = path.join(TMP, 'cloudflared', 'relay-url.txt'); // where run-relay.ps1 writes it (the bot runs in its folder)
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const linePattern = /datrenches-relay\|(https:\/\/[A-Za-z0-9.-]+)\|(\d+)\|([0-9a-fA-F]+)/; // server.lua's, in JavaScript
  const hmac = (text) => crypto.createHmac('sha256', SECRET).update(text).digest('hex');
  pull.pullReset();

  // one line; half-written (no line end yet), missing or junk is ignored
  assert.equal(relay.readRelayUrl(file), null, 'no file: no relay');
  fs.writeFileSync(file, 'https://first-relay-words.trycloudflare');
  assert.equal(relay.readRelayUrl(file), null, 'half-written');
  fs.writeFileSync(file, 'not a link\r\n');
  assert.equal(relay.readRelayUrl(file), null, 'junk');
  fs.writeFileSync(file, 'https://first-relay-words.trycloudflare.com\r\n');
  assert.equal(relay.readRelayUrl(file), 'https://first-relay-words.trycloudflare.com');

  // the first address: the staff bot makes a webhook in the Server Events log channel and posts it there, signed
  const serverEvents = fakeChannel(undefined, 'server-events', ChannelType.GuildText, staffGuild);
  serverEvents.createWebhook = async (opts) => {
    serverEvents.webhookOpts = opts;
    return { url: HOOK('relay') };
  };
  const saved = db.logs.fivem_server;
  const inServerEvents = async (fn) => { // the Server Events logs in that channel for a moment (the rest of the run sends them to a webhook)
    db.logs.fivem_server = { channelId: serverEvents.id };
    try {
      await fn();
    } finally {
      if (saved) db.logs.fivem_server = saved;
      else delete db.logs.fivem_server;
    }
  };
  await inServerEvents(() => relay.relayReady(staffClient, { watch: false }));
  assert.equal(db.relay.webhook, HOOK('relay'));
  assert.equal(serverEvents.webhookOpts.name, 'Da Trenches Relay');
  assert.equal(hooks.relay.at(-1).method, 'POST');
  const board = await checkHit(hooks.relay.at(-1)); // a valid Components V2 webhook message
  let line = linePattern.exec(board.text);
  assert.ok(line, 'the line the bridge looks for is on it');
  assert.equal(line[1], 'https://first-relay-words.trycloudflare.com');
  assert.equal(line[3], hmac(`${line[1]}|${line[2]}`), 'signed with BRIDGE_SECRET');
  assert.equal(String(db.relay.at), line[2]);
  assert.equal(board.payload.username, 'Da Trenches Relay');
  assert.ok(db.relay.messageId, 'the message is remembered');
  assert.equal(serverEvents.sent.length, 0, 'the first address is no news: no log card');

  // the relay started again: the same message is edited to the new address, and the log says what to do
  fs.writeFileSync(file, 'https://second-relay-words.trycloudflare.com\n');
  const firstAt = db.relay.at;
  const firstId = db.relay.messageId;
  let before = hooks.hits.length;
  await relay.relayCheck();
  const edit = hooks.relay.at(-1);
  assert.equal(edit.method, 'PATCH');
  assert.ok(edit.url.includes(`/messages/${firstId}?`) && new URL(edit.url, 'http://x').searchParams.get('with_components') === 'true');
  const edited = JSON.parse(edit.body.toString());
  assert.deepEqual(validateV2(edited, { webhook: true }).errors, []);
  assert.ok(db.relay.at > firstAt, 'a newer time, so the bridge takes it over the old one');
  line = linePattern.exec(textOf(edited));
  assert.equal(line[1], 'https://second-relay-words.trycloudflare.com');
  assert.equal(line[3], hmac(`${line[1]}|${db.relay.at}`));
  const changed = (await hitsAfter(before, 1))[0].text;
  assert.ok(changed.includes('Relay Address Changed') && changed.includes('second-relay-words'));
  assert.ok(changed.includes('set datrenches_url "https://second-relay-words.trycloudflare.com/fivem"'), 'a bridge older than 3.6.1 needs it by hand');

  // the message was deleted: the bot notices (it looks every 30 minutes) and posts it again
  hooks.plan.push({
    path: `/api/webhooks/relay/token-relay/messages/${firstId}`, method: 'GET', status: 404, json: { code: 10008, message: 'Unknown Message' },
  });
  await relay.relayCheck({ verify: true });
  assert.notEqual(db.relay.messageId, firstId);
  assert.equal(hooks.relay.at(-1).method, 'POST');
  assert.equal(db.relay.webhook, HOOK('relay'), 'the same webhook');
  // the whole webhook was deleted (with its channel, say): a new one is made
  serverEvents.createWebhook = async () => ({ url: HOOK('relay2') });
  hooks.plan.push({
    path: `/api/webhooks/relay/token-relay/messages/${db.relay.messageId}`, method: 'GET', status: 404, json: { code: 10015, message: 'Unknown Webhook' },
  });
  await inServerEvents(() => relay.relayCheck({ verify: true }));
  assert.equal(db.relay.webhook, HOOK('relay2'));
  assert.ok(hooks.relay.at(-1).method === 'POST' && hooks.relay.at(-1).url.startsWith('/api/webhooks/relay2/'));

  // the bridge learns where the message is from its polls, once: it sends back the key it has
  const key = `${db.relay.at}:${db.relay.messageId}`;
  const ask = (extra = {}) => fetch(`http://127.0.0.1:${bridgePort}/fivem/poll`, {
    method: 'POST', body: JSON.stringify({ secret: SECRET, version: '3.6.1', results: [], ...extra }),
  }).then((r) => r.json());
  const p1 = ask();
  await waitFor(() => pull.pullWaiting());
  const p2 = ask({ relayKey: key }); // a new poll answers the one that was waiting
  const a1 = await p1;
  assert.deepEqual(a1.commands, []);
  assert.deepEqual(a1.relay, {
    board: `${HOOK('relay2')}/messages/${db.relay.messageId}`, url: 'https://second-relay-words.trycloudflare.com', at: String(db.relay.at), key,
  });
  const p3 = ask({ relayKey: key });
  const a2 = await p2;
  assert.equal(a2.relay, undefined, 'the bridge knows it already: not sent again');

  // with a bridge that follows by itself on the server, the log card says so instead
  fs.writeFileSync(file, 'https://third-relay-words.trycloudflare.com\n');
  before = hooks.hits.length;
  await relay.relayCheck();
  const follows = (await hitsAfter(before, 1))[0].text;
  assert.ok(follows.includes('datrenches_bridge v3.6.1') && follows.includes('by itself') && !follows.includes('set datrenches_url'));
  pull.pullReset();
  await p3;

  // the bridge found the new address and switched: a card says so
  await settle();
  before = hooks.hits.length;
  await fetch(`http://127.0.0.1:${bridgePort}/fivem`, {
    method: 'POST',
    body: JSON.stringify({
      secret: SECRET,
      events: [{ type: 'relayFollowed', data: { from: 'https://second-relay-words.trycloudflare.com/fivem', to: 'https://third-relay-words.trycloudflare.com/fivem', after: 95 } }],
    }),
  });
  const found = (await hitsAfter(before, 1))[0].text;
  assert.ok(found.includes('Relay Address Found') && found.includes('third-relay-words') && found.includes('1m 35s'));
  // and Bridge Connected says it follows the address
  await settle();
  before = hooks.hits.length;
  await fetch(`http://127.0.0.1:${bridgePort}/fivem`, {
    method: 'POST', body: JSON.stringify({ secret: SECRET, events: [{ type: 'bridgeOnline', data: { hostname: 'Da Trenches', bridgeVersion: '3.6.1', poll: true, followRelay: true } }] }),
  });
  const connected = (await hitsAfter(before, 1))[0].text;
  assert.ok(connected.includes('Bridge Connected') && connected.includes('finds the new one by itself'));
  // as soon as it learns where the message is, the bridge reads it once: fine = no card, a problem = a card that says what
  const tried = (data) => fetch(`http://127.0.0.1:${bridgePort}/fivem`, { method: 'POST', body: JSON.stringify({ secret: SECRET, events: [{ type: 'relayBoard', data }] }) });
  await settle();
  before = hooks.hits.length;
  await tried({ status: 200, found: true, signed: true });
  await settle(300, 1000);
  assert.equal(hooks.hits.length, before, 'it can follow: nothing to report');
  await tried({
    status: 200, found: true, signed: false, signer: false,
  });
  const unsigned = (await hitsAfter(before, 1))[0].text;
  assert.ok(unsigned.includes('Relay Address Not Readable') && unsigned.includes('sign.js'));
  before = hooks.hits.length;
  await tried({
    status: 200, found: true, signed: false, signer: true,
  });
  assert.ok((await hitsAfter(before, 1))[0].text.includes('BRIDGE_SECRET'));
  before = hooks.hits.length;
  await tried({ status: 0, found: false, signed: false });
  assert.ok((await hitsAfter(before, 1))[0].text.includes('discord.com'));

  // the bridge side: sign.js (run by FXServer with Node's crypto) makes the same signature from datrenches_secret
  const exported = {};
  vm.runInNewContext(read('sign.js'), {
    require: (m) => (m === 'crypto' ? crypto : null),
    exports: (name, fn) => { exported[name] = fn; },
    GetConvar: (name, fallback) => (name === 'datrenches_secret' ? SECRET : fallback),
  });
  const signed = linePattern.exec(relay.boardLine('https://third-relay-words.trycloudflare.com', db.relay.at));
  assert.equal(exported.relaySignature(`${signed[1]}|${signed[2]}`), signed[3]);
  assert.notEqual(exported.relaySignature(`https://someone-else.example.com|${signed[2]}`), signed[3], 'another address doesn\'t match');
  // server.lua reads the line and the message link in exactly these shapes (the JavaScript versions are tested here)
  const server = read('server.lua');
  assert.ok(server.includes('text:match(\'datrenches%-relay|(https://[%w%-%.]+)|(%d+)|(%x+)\')'));
  assert.ok(server.includes('board:match(\'^https://[%w%.]*discord[%w]*%.com/api/[%w/]*webhooks/%d+/[%w_%-]+/messages/%d+$\')'));
  const boardPattern = /^https:\/\/[A-Za-z0-9.]*discord[A-Za-z0-9]*\.com\/api\/[A-Za-z0-9/]*webhooks\/\d+\/[A-Za-z0-9_-]+\/messages\/\d+$/;
  for (const real of ['https://discord.com/api/webhooks/1578000000000000000/AbC-dEf_123/messages/1579000000000000000', 'https://discord.com/api/v10/webhooks/1/x/messages/2', 'https://canary.discord.com/api/webhooks/1/x/messages/2']) {
    assert.match(real, boardPattern);
  }
  assert.doesNotMatch('https://discord.com.evil.example/api/webhooks/1/x/messages/2', boardPattern);
  // fxmanifest.lua loads sign.js before server.lua
  assert.match(read('fxmanifest.lua'), /^server_scripts \{\s*'sign\.js',[^}]*'server\.lua',?\s*\}/m);
  // 3.6.2: the address on the message is taken when it has the time this server already learned (after a restart,
  // server.cfg can still have an old address that was only fixed in the console), and still ignored when it's older
  assert.ok(server.includes('if not base or not atNum or atNum < relay.at then return end'));
  assert.ok(!server.includes('atNum <= relay.at'));
});

await test('/fivem when the FiveM server stopped checking in behind the relay: the error gives the console commands for the current address', async () => {
  const pull = await import('../src/pull.js');
  pull.pullReset();
  const saved = { url: db.relay.url, at: db.relay.at, bridgeAt: db.fivem.bridgeAt };
  const cardText = (err) => textOf({ components: [err.card.build().toJSON()] });
  try {
    const now = Date.now();
    db.relay.url = 'https://current-relay-words.trycloudflare.com';
    db.relay.at = Math.floor((now - 3_600_000) / 1000); // the relay got this address an hour ago
    db.fivem.bridgeAt = now - 5 * 3_600_000; // the server was last heard five hours ago
    let err = fivemCmds.notConnected(now);
    let text = cardText(err);
    assert.ok(text.includes('isn\'t connected to the bot') && text.includes('got a new address') && text.includes('still sending to the old one'), text);
    assert.ok(text.includes('set datrenches_url "https://current-relay-words.trycloudflare.com/fivem"\nrestart datrenches_bridge'), 'the commands, with the current address');
    assert.ok(text.includes('server.cfg') && err.message.includes('https://current-relay-words.trycloudflare.com'), 'server.cfg too; the console log line has the address');
    // last heard after the address changed: the same commands, without the "new address" part
    db.fivem.bridgeAt = now - 30 * 60_000;
    text = cardText(fivemCmds.notConnected(now));
    assert.ok(!text.includes('got a new address') && text.includes('set datrenches_url "https://current-relay-words.trycloudflare.com/fivem"'), text);
    // heard a minute ago: most likely restarting, so no commands
    db.fivem.bridgeAt = now - 60_000;
    text = cardText(fivemCmds.notConnected(now));
    assert.ok(text.includes('restarting') && !text.includes('set datrenches_url'), text);
    // no relay on this PC: the old message, no card
    db.relay.url = null;
    err = fivemCmds.notConnected(now);
    assert.ok(!err.card && /Could not reach the FiveM server/.test(err.message));
  } finally {
    db.relay.url = saved.url;
    db.relay.at = saved.at;
    db.fivem.bridgeAt = saved.bridgeAt;
  }
});

await test('/fivem through datrenches_url: the resource fetches the commands when its host blocks the bot (status panel too)', async () => {
  const pull = await import('../src/pull.js');
  const run = (name, i) => emojis.withEmojiSet('logs', () => fivemCmds.onCommand[name](i, staffClient));
  const staffAdminUser = fakeMember(fakeUser(), { perms: [PermissionFlagsBits.Administrator], g: staffGuild }).user;
  const mk = (options) => fakeInteraction({ user: staffAdminUser, g: staffGuild, c: staffClient, options });
  const post = (path, payload) => fetch(`http://127.0.0.1:${bridgePort}${path}`, { method: 'POST', body: JSON.stringify({ secret: SECRET, ...payload }) });

  // an older resource on the server: Bridge Connected says to update it
  await settle();
  let before = hooks.hits.length;
  await post('/fivem', { events: [{ type: 'bridgeOnline', data: { hostname: 'Da Trenches', bridgeVersion: '3.3.0', poll: false } }] });
  let [card] = await hitsAfter(before, 1);
  assert.ok(card.text.includes('Update datrenches_bridge') && card.text.includes('v3.3.0'), 'outdated resource warning');

  // a stand-in for datrenches_bridge v3.4: fetches commands, runs them, sends the results with its next poll
  const ran = [];
  let stop = false;
  const resource = (async () => {
    let results = [];
    while (!stop) {
      const out = await (await post('/fivem/poll', { version: '3.4.0', results })).json();
      results = (out.commands ?? []).map((c) => {
        ran.push(c);
        if (c.action === 'players') {
          return {
            pullId: c.pullId,
            result: {
              ok: true, max: 48, hostname: 'Da Trenches', server: 'FXServer-master SERVER v1.0.0.38435 win32',
              players: [{ id: 7, name: 'Tester', ping: 25, identifiers: ['license:abc', 'discord:200000000000000001'] }],
            },
          };
        }
        if (c.id === 999) return { pullId: c.pullId, result: { ok: false, error: 'No player with that server ID' } };
        return { pullId: c.pullId, result: { ok: true, name: 'Tester' } };
      });
    }
  })();
  await waitFor(() => pull.pullWaiting());
  fx.online = false; // from here on the bot can't reach the server at all
  const directBefore = fx.cmds.length;

  let i = mk({ message: 'Through the relay' });
  await run('fivem.announce', i);
  check(i.edits[0], 'announce through datrenches_url');
  i = mk({ id: 7, message: 'come to the PD' });
  await run('fivem.dm', i);
  assert.ok(textOf(check(i.edits[0], 'dm through datrenches_url')).includes('Message sent to Tester'));
  await assert.rejects(fivemCmds.bridgeCommand('kick', { id: 999 }), /No player with that server ID/);
  i = mk({});
  await run('fivem.players', i);
  assert.ok(textOf(check(i.edits[0], 'players through datrenches_url')).includes('<@200000000000000001>'));
  // the status panel gets its player list the same way, so it says Online
  await statusPoll();
  await waitFor(() => presence.at(-1)?.activities?.[0]?.name === '1/48 players');
  assert.deepEqual(ran.filter((c) => c.action !== 'players').map((c) => c.action), ['announce', 'dm', 'kick']);
  assert.equal(ran.find((c) => c.action === 'dm').id, 7, 'the player\'s server ID survives next to the command\'s own pullId');
  assert.equal(fx.cmds.length, directBefore, 'nothing was sent to the server directly');

  // the current resource: no warning, and the card says the commands come through datrenches_url
  await settle();
  before = hooks.hits.length;
  const bundled = fs.readFileSync(path.join(ROOT, 'fivem/datrenches_bridge/fxmanifest.lua'), 'utf8').match(/^version\s+'([^']+)'/m)[1];
  const inServerLua = fs.readFileSync(path.join(ROOT, 'fivem/datrenches_bridge/server.lua'), 'utf8').match(/^local VERSION = '([^']+)'/m)?.[1];
  assert.equal(inServerLua, bundled, 'server.lua says the same version as fxmanifest.lua');
  await post('/fivem', { events: [{ type: 'bridgeOnline', data: { hostname: 'Da Trenches', bridgeVersion: bundled, poll: true } }] });
  [card] = await hitsAfter(before, 1);
  assert.ok(!card.text.includes('Update datrenches_bridge') && card.text.includes('fetched through datrenches_url'), 'current resource');

  // once the resource stops fetching, commands go straight to the server again
  fx.online = true;
  await waitFor(() => pull.pullWaiting());
  stop = true;
  pull.pullReset();
  await resource;
  assert.equal(pull.pullActive(), false);
  await statusPoll();
});

await test('/fivem through datrenches_url: a command lost on the way is sent again when that\'s safe; a lost status answer keeps the server Online', async () => {
  const pull = await import('../src/pull.js');
  const post = (path, payload) => fetch(`http://127.0.0.1:${bridgePort}${path}`, { method: 'POST', body: JSON.stringify({ secret: SECRET, ...payload }) });
  const delivered = {};
  const ran = {};
  const lose = new Set(); // the next delivery of these never reaches the resource (the relay dropped it)
  let version = '3.4.1';
  let playersFail = false;
  let stop = false;
  const resource = (async () => {
    let results = [];
    while (!stop) {
      const out = await (await post('/fivem/poll', { version, results })).json();
      results = [];
      for (const c of out.commands ?? []) {
        delivered[c.action] = (delivered[c.action] ?? 0) + 1;
        if (lose.delete(c.action)) continue;
        ran[c.action] = (ran[c.action] ?? 0) + 1;
        let result = { ok: true, name: 'Tester' };
        if (c.action === 'players') {
          result = playersFail ? { ok: false, error: 'players failed' }
            : { ok: true, max: 48, hostname: 'Da Trenches', players: [{ id: 7, name: 'Tester', ping: 25, identifiers: ['license:abc'] }] };
        }
        results.push({ pullId: c.pullId, result });
      }
    }
  })();
  await waitFor(() => pull.pullWaiting());
  fx.online = false; // only the relay works

  // datrenches_bridge 3.4.1 answers a repeat from memory, so a lost command is simply sent again
  lose.add('dm');
  assert.equal((await fivemCmds.bridgeCommand('dm', { id: 7, message: 'hi', author: 'Staff' })).name, 'Tester');
  assert.deepEqual([delivered.dm, ran.dm], [2, 1], 'sent twice, ran once');

  // an older resource might run it twice, so it only gets read-only commands again
  version = '3.4.0';
  await fivemCmds.bridgeCommand('players'); // its next poll says 3.4.0
  await waitFor(() => pull.pullVersion() === '3.4.0');
  lose.add('kick');
  await assert.rejects(fivemCmds.bridgeCommand('kick', { id: 7, reason: 'afk' }, { timeoutMs: 1500 }), /may or may not have gone through/);
  assert.equal(delivered.kick, 1, 'not sent again to 3.4.0');
  const lostBefore = delivered.players - ran.players;
  lose.add('players');
  assert.equal((await fivemCmds.bridgeCommand('players', {}, { timeoutMs: 4000 })).players.length, 1, 'read-only: sent again even to 3.4.0');
  assert.equal(delivered.players - ran.players, lostBefore + 1, 'one delivery was lost and made up for');

  // the status check gets no good answer, but the bridge is checking in: still Online, no "Server Offline" card
  await statusPoll();
  assert.equal(status.liveInfo().online, true);
  await settle();
  const before = hooks.hits.length;
  playersFail = true;
  await statusPoll();
  assert.equal(status.liveInfo().online, true, 'still Online');
  assert.equal(presence.at(-1).status, 'online');
  await settle();
  const after = await Promise.all(hooks.hits.slice(before).map(checkHit));
  assert.ok(!after.some((h) => h.text.includes('Server Offline')), 'no false Server Offline card');

  playersFail = false;
  fx.online = true;
  await waitFor(() => pull.pullWaiting());
  stop = true;
  pull.pullReset();
  await resource;
  await statusPoll();
});

await test('status: with no bridge and no answer from the server, FiveM\'s server list says whether the city is up (if it checked in after the bridge went quiet)', async () => {
  const pull = await import('../src/pull.js');
  const netBefore = globalThis.fetch;
  let listed = null; // what the server list answers for the join code (null: 404)
  const asked = [];
  globalThis.fetch = (url, opts) => {
    const u = String(url);
    if (!/^https:\/\/(frontend\.cfx-services\.net|servers-frontend\.fivem\.net)\//.test(u)) return netBefore(url, opts);
    asked.push(u);
    // the old address answers 404 for every server
    const found = u.startsWith('https://frontend.cfx-services.net/') && listed;
    return Promise.resolve(new Response(JSON.stringify(found ? { Data: listed } : { error: '404 Not Found' }), { status: found ? 200 : 404, headers: { 'content-type': 'application/json' } }));
  };
  const savedBridgeAt = db.fivem.bridgeAt;
  const seen = (msAgo) => new Date(Date.now() - msAgo).toISOString().replace('Z', '739313Z'); // FiveM sends nanoseconds
  try {
    pull.pullReset();
    fx.online = false; // the bot can't reach the server itself, like on the live VPS
    db.fivem.bridgeAt = Date.now() - 9 * 3_600_000; // the bridge went quiet hours ago (its relay address changed)
    await statusPoll();
    assert.equal(status.liveInfo().online, false, 'not on the list either: offline');
    assert.ok(asked[0]?.startsWith('https://frontend.cfx-services.net/api/servers/single/abc123'), 'the server list\'s current address');
    assert.ok(asked.some((u) => u.startsWith('https://servers-frontend.fivem.net/')), 'then the old one');

    listed = { lastSeen: seen(60_000), clients: 5, sv_maxclients: 48, hostname: '^1Da Trenches', players: [], vars: {} };
    await statusPoll();
    assert.deepEqual([status.liveInfo().online, status.liveInfo().players, status.liveInfo().max], [true, 5, 48], 'Online, counted by the server list');
    const card = textOf(check(ui.v2(status.statusCard()), 'status card from the server list'));
    assert.ok(card.includes('🟣 Online         5/48'), card);
    const pl = fakeInteraction({ user: chatter().user });
    await status.onComponent.status(pl, client, ['players']);
    assert.ok(textOf(check(pl.replies[0], 'players counted by the server list')).includes('5 people are in the city right now'));

    // a check-in 4 minutes ago is normal (every 3 minutes, shown a minute later); none for 20 minutes: offline
    listed.lastSeen = seen(4 * 60_000);
    await statusPoll();
    assert.equal(status.liveInfo().online, true);
    listed.lastSeen = seen(20 * 60_000);
    await statusPoll();
    assert.equal(status.liveInfo().online, false);

    // the bridge went quiet a moment ago and the list last saw the city before that: it went down (the list lags behind)
    db.fivem.bridgeAt = Date.now() - 30_000;
    listed.lastSeen = seen(40_000);
    await statusPoll();
    assert.equal(status.liveInfo().online, false, 'a bridge that stopped with its server wins over the list');
    // it checked in with FiveM well after the bridge went quiet: it's up, only the bridge is missing
    db.fivem.bridgeAt = Date.now() - 3 * 60_000;
    listed.lastSeen = seen(10_000);
    await statusPoll();
    assert.equal(status.liveInfo().online, true);
  } finally {
    globalThis.fetch = netBefore;
    db.fivem.bridgeAt = savedBridgeAt;
    fx.online = true;
    await statusPoll();
  }
});

// ── 11. Tickets ───────────────────────────────────────────────
let ticketStaffRole;
let ticketMember;
let ticketChannel;
const ticketChannels = (prefix) => [...channels.values()].filter((c) => c.name.startsWith(`${prefix}-`));

await test('tickets: /setup tickets posts the "Select a category" panel with a custom emoji per category', async () => {
  const panelCh = fakeChannel(undefined, 'support');
  ticketStaffRole = fakeRole(snow(), 'Staff', [], 5);
  const i = fakeInteraction({ user: admin().user, options: { channel: panelCh, staff_role: ticketStaffRole } });
  await tickets.onCommand['setup.tickets'](i, client);
  assert.ok(textOf(check(i.edits[0], 'setup reply')).includes('Tebex is connected'));
  const b = check(panelCh.sent[0], 'ticket panel');
  const menu = b.components[0].components.find((c) => c.type === 1).components[0];
  assert.equal(menu.placeholder, 'Select a category');
  assert.deepEqual(menu.options.map((o) => o.label), ['General Support', 'Player Report', 'Female Verification', 'Donation Ticket', 'Ban Appeal Ticket']);
  assert.deepEqual(menu.options.map((o) => o.emoji.name), ['p_ticket', 'p_report', 'p_flower', 'p_coins', 'p_stop'], 'custom emoji on every option');
  assert.ok(menu.options.every((o) => /^Click on this option to/.test(o.description)));
  const verifyRole = fakeInteraction({ user: admin().user, options: { channel: panelCh, staff_role: { id: db.verify.roleId } } });
  await tickets.onCommand['setup.tickets'](verifyRole, client);
  assert.ok(textOf(body(verifyRole.replies[0])).includes('Pick a staff role'), 'the Verified role is refused as staff role');
});

await test('tickets: a category opens a form, submitting creates a private ticket that pings the member + staff', async () => {
  ticketMember = chatter();
  const pick = fakeInteraction({ user: ticketMember.user, values: ['report'] });
  await tickets.onComponent.ticket(pick, client, ['open']);
  const modal = pick.modals[0].toJSON();
  assert.equal(modal.title, 'Player Report');
  assert.deepEqual(modal.components.map((c) => c.type), [18, 18, 18], 'one labelled input per question');
  assert.ok(modal.components.every((c) => c.label.length <= 45));
  const submit = fakeInteraction({ user: ticketMember.user, fields: { who: 'Killer [8]', what: 'He RDMd me at the bank', evidence: 'https://medal.tv/clip/123' } });
  await settle();
  const before = hooks.hits.length;
  await tickets.onComponent.ticketform(submit, client, ['report', '']);
  ticketChannel = ticketChannels('report')[0];
  assert.ok(ticketChannel, 'ticket channel created');
  assert.ok(ticketChannel.createdWith.some((o) => o.id === GUILD && o.deny?.length), 'hidden from @everyone');
  assert.ok(ticketChannel.createdWith.some((o) => o.id === ticketMember.id), 'the member can see it');
  assert.ok(ticketChannel.createdWith.some((o) => o.id === ticketStaffRole.id), 'staff can see it');
  const card = check(ticketChannel.sent[0], 'ticket card');
  assert.ok(textOf(card).includes('He RDMd me at the bank') && textOf(card).includes('Player Report • #'));
  assert.deepEqual(card.allowed_mentions, { users: [ticketMember.id], roles: [ticketStaffRole.id] });
  assert.ok(textOf(check(submit.edits[0], 'opened reply')).includes(`<#${ticketChannel.id}>`));
  const [log] = await hitsAfter(before, 1);
  assert.ok(log.text.includes('Opened • Player Report'));
  const again = fakeInteraction({ user: ticketMember.user, values: ['report'] });
  await tickets.onComponent.ticket(again, client, ['open']);
  assert.ok(textOf(body(again.replies[0])).includes('already have one open'), 'one ticket per category');
});

await test('tickets: only staff can claim; closing saves a transcript, DMs the member and deletes the channel', async () => {
  const ch = ticketChannel;
  const nope = fakeInteraction({ user: ticketMember.user, channel: ch });
  await tickets.onComponent.ticket(nope, client, ['claim']);
  assert.ok(textOf(body(nope.replies[0])).includes('Staff only'));
  const staffMember = chatter({ roles: [ticketStaffRole] });
  const c = fakeInteraction({ user: staffMember.user, channel: ch });
  await tickets.onComponent.ticket(c, client, ['claim']);
  assert.ok(textOf(check(c.updates[0], 'claimed card')).includes(`Claimed by** <@${staffMember.id}>`));

  const t = fakeInteraction({ user: staffMember.user, channel: ch });
  await tickets.onComponent.ticket(t, client, ['transcript']);
  check(t.edits[0], 'transcript reply');

  fakeMessage({ author: ticketMember.user, member: ticketMember, channel: ch, content: 'thanks for the help!' });
  const ask = fakeInteraction({ user: ticketMember.user, channel: ch });
  await tickets.onComponent.ticket(ask, client, ['close']);
  assert.ok(textOf(check(ask.replies[0], 'close confirm')).includes('Close this ticket?'));
  await settle();
  const before = hooks.hits.length;
  const dmsBefore = dms.length;
  const yes = fakeInteraction({ user: ticketMember.user, channel: ch, kind: 'button' });
  await tickets.onComponent.ticket(yes, client, ['closeyes']);
  const [closed] = await hitsAfter(before, 1);
  const file = `transcript-report-${String(db.tickets.counter).padStart(4, '0')}.txt`;
  assert.ok(closed.text.includes('Closed • Player Report'));
  assert.deepEqual(closed.files, [file]);
  assert.ok(closed.fileText[file].includes('thanks for the help!'), 'transcript has the conversation');
  assert.equal(dms.length, dmsBefore + 2, 'member gets the transcript, then the rating buttons, by DM');
  check(dms.at(-2).payload, 'close DM');
  const prompt = check(dms.at(-1).payload, 'feedback prompt');
  assert.ok(textOf(prompt).includes('How did we do?'));
  assert.equal(JSON.stringify(prompt).match(/tfb:rate:\d+:[1-5]/g)?.length, 5, 'five star buttons');
  assert.equal(db.tickets.open[ch.id], undefined);
  await waitFor(() => ch.deleted, 8000);
  assert.ok(ch.deleted, 'channel deleted a few seconds later');
});

await test('ticket feedback: the owner rates 1–5 stars with a comment; it goes to the feedback channel + the staff log', async () => {
  const p = Object.values(db.feedback.pending).at(-1);
  assert.ok(p, 'the closed ticket is waiting for a rating');
  assert.ok(p.staffId, 'the staff member who claimed it gets the credit');
  const fbCh = fakeChannel(undefined, 'ticket-feedback');
  const s = fakeInteraction({ user: admin().user, options: { channel: fbCh } });
  await feedbackMod.onCommand['setup.feedback'](s, client);
  assert.ok(textOf(check(s.replies[0], 'setup feedback')).includes('Ticket feedback on'));

  const other = fakeInteraction({ user: chatter().user, kind: 'button' });
  await feedbackMod.onComponent.tfb(other, client, ['rate', p.key, '5']);
  assert.ok(textOf(body(other.replies[0])).includes('Not your ticket'), 'only the ticket owner can rate it');

  const owner = await client.users.fetch(p.userId);
  const rate = fakeInteraction({ user: owner, kind: 'button' });
  await feedbackMod.onComponent.tfb(rate, client, ['rate', p.key, '4']);
  assert.equal(rate.modals[0].toJSON().custom_id, `tfb:send:${p.key}:4`, 'a star opens the comment form');

  await settle();
  const before = hooks.hits.length;
  const send = fakeInteraction({ user: owner, fields: { comment: 'Fast and friendly, thanks!' } });
  send.isFromMessage = () => true;
  await feedbackMod.onComponent.tfb(send, client, ['send', p.key, '4']);
  const thanks = textOf(check(send.updates[0], 'thank-you'));
  assert.ok(thanks.includes('Thanks for your feedback!') && thanks.includes('4/5'), 'the DM turns into a thank-you (no more buttons)');
  assert.equal(fbCh.sent.length, 1);
  const card = textOf(check(fbCh.sent[0], 'feedback card'));
  assert.ok(card.includes(feedbackMod.stars(4)) && card.includes('Fast and friendly, thanks!'));
  assert.ok(card.includes(`**Handled by:** <@${p.staffId}>`) && card.includes('average from 1 rating'));
  const [log] = await hitsAfter(before, 1);
  assert.ok(log.text.includes('Ticket Feedback • 4/5') && log.text.includes('Fast and friendly'));

  assert.ok(!db.feedback.pending[p.key]);
  const again = fakeInteraction({ user: owner, kind: 'button' });
  await feedbackMod.onComponent.tfb(again, client, ['rate', p.key, '5']);
  assert.ok(textOf(body(again.updates[0])).includes('Rating closed'), 'a ticket can only be rated once');
  assert.deepEqual(feedbackMod.staffAverage(p.staffId), { count: 1, avg: 4 });
});

await test('tickets: each type opens in its own category, which is deleted again when its last ticket closes', async () => {
  const category = (name) => [...channels.values()].find((c) => c.type === ChannelType.GuildCategory && c.name === name);
  await waitFor(() => !category('「🚨」Player Reports'));
  assert.equal(category('「🚨」Player Reports'), undefined, 'the report category went away when its only ticket closed');
  const open = async (type, fields) => {
    await tickets.onComponent.ticketform(fakeInteraction({ user: chatter().user, fields }), client, [type, '']);
    return ticketChannels(tickets.TICKET_TYPES[type].prefix).at(-1);
  };
  const s1 = await open('support', { issue: 'Lost my car' });
  const s2 = await open('support', { issue: 'Stuck under the map' });
  const r1 = await open('report', { who: 'Killer [8]', what: 'VDM', evidence: '' });
  const supportCat = category('「🎫」General Support');
  const reportCat = category('「🚨」Player Reports');
  assert.ok(supportCat && reportCat, 'one category per type');
  assert.equal(s1.parentId, supportCat.id);
  assert.equal(s2.parentId, supportCat.id, 'tickets of the same type share their category');
  assert.equal(r1.parentId, reportCat.id);
  assert.ok(supportCat.createdWith.some((o) => o.id === GUILD && o.deny?.length), 'categories are hidden from @everyone');
  assert.ok(supportCat.createdWith.some((o) => o.id === ticketStaffRole.id), 'and open to staff');

  await s1.delete();
  await sleep(50);
  assert.ok(category('「🎫」General Support'), 'kept while one of its tickets is still open');
  await s2.delete();
  await waitFor(() => !category('「🎫」General Support') && !db.tickets.typeCategories.support.length);
  assert.equal(category('「🎫」General Support'), undefined, 'deleted with its last ticket');
  assert.deepEqual(db.tickets.typeCategories.support, [], 'and forgotten');
  await r1.delete(); // deleted by hand counts too
  await waitFor(() => !category('「🚨」Player Reports'));
  assert.equal(category('「🚨」Player Reports'), undefined);

  // the one shared category older versions made is removed on startup once it's empty
  const legacy = await guild.channels.create({ name: 'Da Trenches Tickets', type: ChannelType.GuildCategory });
  db.tickets.categoryId = legacy.id;
  await tickets.ready(client);
  assert.ok(legacy.deleted, 'old empty ticket category removed');
  assert.equal(db.tickets.categoryId, null);
});

await test('tickets: donation tickets find the member\'s Tebex purchases so they can pick the product', async () => {
  // Discord 200000000000000001 played as "Tester" (bridge test) — Tebex has a VIP Gold purchase by "Tester"
  const buyer = fakeMember(fakeUser('200000000000000001'));
  const pick = fakeInteraction({ user: buyer.user, values: ['donation'] });
  await tickets.onComponent.ticket(pick, client, ['open']);
  const picker = check(pick.edits[0], 'purchase picker');
  const menu = picker.components[0].components.find((c) => c.type === 1).components[0];
  assert.equal(menu.custom_id, 'ticket:product');
  assert.ok(menu.options.some((o) => o.label === 'VIP Gold' && o.value === 'tbx-111|77' && o.description.includes('25.00 USD')));
  assert.ok(!menu.options.some((o) => o.label === 'Car Pack'), 'other people\'s purchases are not shown');
  assert.ok(menu.options.some((o) => o.value === 'other'), '"Something else" option');

  const sel = fakeInteraction({ user: buyer.user, values: ['tbx-111|77'] });
  await tickets.onComponent.ticket(sel, client, ['product']);
  assert.equal(sel.modals[0].toJSON().custom_id, 'ticketform:donation:tbx-111|77');
  const submit = fakeInteraction({ user: buyer.user, fields: { issue: 'My VIP never arrived in game' } });
  await tickets.onComponent.ticketform(submit, client, ['donation', 'tbx-111|77']);
  const ch = ticketChannels('donation').at(-1);
  const text = textOf(check(ch.sent[0], 'donation ticket'));
  assert.ok(text.includes('**VIP Gold**') && text.includes('Verified on Tebex') && text.includes('tbx-111'), 'purchase verified on Tebex');
  assert.ok(text.includes('In-game:') && text.includes('Tester') && text.includes('Punishments:'), 'FiveM history of the member');

  // nothing found: they can type a transaction ID, and an unknown one is flagged for staff
  const nobody = chatter();
  const p2 = fakeInteraction({ user: nobody.user, values: ['donation'] });
  await tickets.onComponent.ticket(p2, client, ['open']);
  assert.ok(JSON.stringify(check(p2.edits[0], 'nothing found')).includes('ticket:txn'));
  const typed = fakeInteraction({ user: nobody.user, values: [] });
  await tickets.onComponent.ticket(typed, client, ['txn']);
  assert.ok(JSON.stringify(typed.modals[0].toJSON()).includes('"custom_id":"txn"'), 'form asks for the transaction ID');
  const s2 = fakeInteraction({ user: nobody.user, fields: { txn: 'tbx-999', issue: 'Paid but got nothing' } });
  await tickets.onComponent.ticketform(s2, client, ['donation', '']);
  assert.ok(textOf(body(ticketChannels('donation').at(-1).sent[0])).includes('Not found on Tebex'));
});

await test('tickets: ban appeals need the ban ID, and it is looked up in the logged txAdmin bans', async () => {
  // Discord 200000000000000001 played as "Tester" (bridge test); txAdmin banned them with a real-looking ban ID
  const tester = staffMod.recordFor(['license:abc123']);
  const actionsBefore = [...tester.actions];
  staffMod.trackAction(['license:abc123'], { type: 'ban', reason: 'Cheating with a mod menu', by: 'Admin', ref: 'BQ3K-7TLM', duration: 'permanent' });
  try {
    await appealCases();
  } finally {
    tester.actions = actionsBefore; // leave Tester's history as the other tests expect it
  }
});

async function appealCases() {
  const appellant = fakeMember(fakeUser('200000000000000001'));
  const pick = fakeInteraction({ user: appellant.user, values: ['appeal'] });
  await tickets.onComponent.ticket(pick, client, ['open']);
  const modal = pick.modals[0].toJSON();
  assert.equal(modal.title, 'Ban Appeal Ticket');
  assert.deepEqual(modal.components.map((c) => c.label), ['Your ban ID', 'Your in-game name', 'Why were you banned?', 'Why should we unban you?']);
  const banInput = modal.components[0].component;
  assert.equal(banInput.custom_id, 'banId');
  assert.equal(banInput.required, true, 'the ban ID must be filled in');
  assert.ok(banInput.min_length === 4 && banInput.placeholder && modal.components[0].description, 'with an example and where to find it');

  await settle();
  const before = hooks.hits.length;
  const submit = fakeInteraction({ user: appellant.user, fields: { banId: ' bq3k-7tlm ', ign: 'Tester', reason: 'mod menu', why: 'I learned my lesson' } });
  await tickets.onComponent.ticketform(submit, client, ['appeal', '']);
  const text = textOf(check(ticketChannels('appeal').at(-1).sent[0], 'appeal ticket'));
  assert.ok(text.includes('**Your ban ID**\n> BQ3K-7TLM'), 'ban ID tidied up (capitals, no spaces)');
  assert.ok(text.includes('`BQ3K-7TLM`') && text.includes('found in the ban logs'));
  assert.ok(text.includes('Cheating with a mod menu') && text.includes('Banned by** Admin') && text.includes('permanent') && text.includes('`Tester`'));
  assert.ok(!text.includes('different Discord account'), 'the ban belongs to the person appealing');
  const [log] = await hitsAfter(before, 1);
  assert.ok(log.text.includes('Opened • Ban Appeal Ticket') && log.text.includes('found in the ban logs'), 'the ticket log shows the ban too');

  // someone else appealing a ban that txAdmin already revoked (B1, from the bridge test)
  const other = chatter();
  const s2 = fakeInteraction({ user: other.user, fields: { banId: 'B1', ign: 'Tester', reason: 'idk', why: 'please' } });
  await tickets.onComponent.ticketform(s2, client, ['appeal', '']);
  const t2 = textOf(body(ticketChannels('appeal').at(-1).sent[0]));
  assert.ok(t2.includes('Already revoked** by Owner'), 'revoked bans are flagged');
  assert.ok(t2.includes('different Discord account (<@200000000000000001>)'), 'a ban linked to another Discord account is flagged');

  // a ban ID the logs never saw
  const third = chatter();
  const s3 = fakeInteraction({ user: third.user, fields: { banId: 'BZZZ-0000', ign: 'Nobody', reason: '?', why: '?' } });
  await tickets.onComponent.ticketform(s3, client, ['appeal', '']);
  assert.ok(textOf(body(ticketChannels('appeal').at(-1).sent[0])).includes('Not in the ban logs'));
}

await test('bans keep the screenshots and clips from before them, and the ban appeal ticket shows them with the reason', async () => {
  const evidence = await import('../src/evidence.js');
  const ids = ['license:evid42', 'discord:200000000000000042'];
  const p = { id: 42, name: 'Cheater', ping: 40, identifiers: ids };
  const post = (route, payload) => fetch(`http://127.0.0.1:${bridgePort}/fivem${route}`, { method: 'POST', body: JSON.stringify({ secret: SECRET, ...payload }) });
  const tx = (event, data) => ({ type: 'tx', data: { event, data } });
  await sendBridge([{ type: 'playerJoined', data: { p, playerCount: 3 } }]); // their history (the ban is saved in it)
  await waitFor(() => staffMod.recordFor(ids));
  // a day and a half ago: too old for the ban
  evidence.keepEvidence(ids, { kind: 'reaper', url: 'https://cdn.reaperac.com/shots/long-ago.jpg' }, Date.now() - 36 * 3_600_000);
  // today: a screenshot and a clip of their screen (an anticheat flag, say) and a Reaper detection with its links
  await post('/screenshot', { image: `data:image/png;base64,${TINY_PNG}`, p, reason: 'Anticheat: godmode' });
  await post('/clip', {
    video: FAKE_WEBM.toString('base64'), mime: 'video/webm', ms: 15_000, frames: 450, p, reason: 'Anticheat: godmode',
  });
  await sendBridge([{
    type: 'reaper',
    data: {
      kind: 'detection', name: 'Cheater', reason: 'Godmode detected', p, online: true, screenshot: 'https://cdn.reaperac.com/shots/cheater.jpg', clip: 'https://cdn.reaperac.com/clips/cheater.mp4',
    },
  }]);
  await waitFor(() => (db.evidence.players[staffMod.recordKeyOf(ids)] ?? []).length >= 4);
  await settle();

  // txAdmin bans them: the ban keeps what's from the 24 hours before it, and its card says so
  let before = hooks.hits.length;
  await sendBridge([tx('playerBanned', {
    author: 'Admin', reason: 'Godmode cheats', actionId: 'BEV1-0042', expiration: false, durationTranslated: 'permanent', targetNetId: 42, targetIds: ids, targetName: 'Cheater', _player: p,
  })]);
  const banCard = (await hitsAfter(before, 1))[0].text;
  assert.ok(banCard.includes('Player Banned') && banCard.includes('Kept with the ban for their appeal:** a screenshot, a clip, a Reaper screenshot and a Reaper screen recording'), banCard);
  let kept = evidence.banEvidence('bev1-0042');
  assert.deepEqual(kept.map((x) => x.kind).sort(), ['clip', 'reaper', 'screenshot'], 'not the one from a day and a half ago');
  assert.ok(kept.filter((x) => x.kind !== 'reaper').every((x) => evidence.evidenceFile(x)), 'our own screenshot and clip are saved as files');
  // Reaper's screenshot as the ban went through (datrenches_bridge 3.6.2) joins them
  await settle();
  before = hooks.hits.length;
  await sendBridge([{ type: 'reaper', data: { kind: 'evidence', banId: 'BEV1-0042', p, screenshot: 'https://cdn.reaperac.com/shots/at-ban.jpg' } }]);
  assert.ok((await hitsAfter(before, 1))[0].text.includes('Taken as they were banned in txAdmin'));
  kept = evidence.banEvidence('BEV1-0042');
  assert.ok(kept.length === 4 && kept[0].atBan && kept[0].url.endsWith('at-ban.jpg'));
  // a ban with nothing before it says how to get something next time
  await settle();
  before = hooks.hits.length;
  await sendBridge([tx('playerBanned', {
    author: 'Admin', reason: 'Spam', actionId: 'BEV2-0000', expiration: false, durationTranslated: 'permanent', targetIds: ['license:nothing-kept'], targetName: 'Clean',
  })]);
  assert.ok((await hitsAfter(before, 1))[0].text.includes('No screenshot or clip of them from the 24 hours before the ban'));

  // they appeal: their ticket shows why they were banned, with the screenshots and clips
  await settle();
  before = hooks.hits.length;
  const banned = fakeMember(fakeUser('200000000000000042'));
  await tickets.onComponent.ticketform(fakeInteraction({ user: banned.user, fields: { banId: 'bev1-0042', ign: 'Cheater', reason: '?', why: 'I was not cheating' } }), client, ['appeal', '']);
  const ticket = ticketChannels('appeal').at(-1);
  assert.equal(ticket.sent.length, 2, 'the ticket card, then the screenshots');
  const shown = check(ticket.sent[1], 'ban evidence in the appeal');
  const shownText = textOf(shown);
  assert.ok(shownText.includes('Why you were banned') && shownText.includes('Ban ID BEV1-0042') && shownText.includes('Godmode cheats'), shownText);
  const shownJson = JSON.stringify(shown);
  assert.ok(shownJson.includes('https://cdn.reaperac.com/shots/at-ban.jpg') && shownJson.includes('https://cdn.reaperac.com/shots/cheater.jpg'), 'Reaper\'s screenshots');
  assert.ok(shownJson.includes('https://cdn.reaperac.com/clips/cheater.mp4') && shownJson.includes('Screen recording'), 'Reaper\'s recording on a button');
  assert.deepEqual(ticket.sent[1].files.map((f) => f.name).sort(), ['clip-1.webm', 'screenshot-2.png'].sort(), 'our clip and screenshot are uploaded with it');
  assert.ok(shownJson.includes('attachment://clip-1.webm') && shownJson.includes('attachment://screenshot-2.png'));
  assert.ok(!shownJson.includes('long-ago.jpg'));
  const [log] = await hitsAfter(before, 1);
  assert.ok(log.text.includes('Shown in the ticket'), 'the ticket log says what the player saw');

  // someone else appealing that ban: it's not their screen, so nothing is shown in their ticket
  await settle();
  before = hooks.hits.length;
  const stranger = chatter();
  await tickets.onComponent.ticketform(fakeInteraction({ user: stranger.user, fields: { banId: 'BEV1-0042', ign: 'Cheater', reason: '?', why: '?' } }), client, ['appeal', '']);
  assert.equal(ticketChannels('appeal').at(-1).sent.length, 1, 'only the ticket card');
  const [log2] = await hitsAfter(before, 1);
  assert.ok(log2.text.includes('not shown in the ticket'), log2.text);

  // old evidence goes: a player's after 2 days, but the ban keeps its own for 180 days
  const files = kept.filter((x) => x.file).map((x) => evidence.evidenceFile(x));
  evidence.pruneEvidence(Date.now() + 3 * 86_400_000);
  assert.equal(db.evidence.players[staffMod.recordKeyOf(ids)], undefined);
  assert.ok(files.every((f) => fs.existsSync(f)), 'the ban still has its files');
  evidence.pruneEvidence(Date.now() + 181 * 86_400_000);
  assert.deepEqual(evidence.banEvidence('BEV1-0042'), []);
  assert.ok(files.every((f) => !fs.existsSync(f)), 'and then they go');
});

await test('tickets: /ticket add and remove people', async () => {
  const ch = ticketChannels('donation').at(-1);
  const staffMember = chatter({ roles: [ticketStaffRole], perms: [PermissionFlagsBits.ManageMessages] });
  const friend = fakeUser();
  const add = fakeInteraction({ user: staffMember.user, channel: ch, options: { user: friend } });
  await tickets.onCommand['ticket.add'](add, client);
  assert.ok(ch.permissionOverwrites.edits.some(([target, perms]) => target === friend.id && perms.ViewChannel));
  check(add.replies[0], 'added');
  const rm = fakeInteraction({ user: staffMember.user, channel: ch, options: { user: friend } });
  await tickets.onCommand['ticket.remove'](rm, client);
  assert.ok(ch.permissionOverwrites.deleted.includes(friend.id));
  const outside = fakeInteraction({ user: staffMember.user, channel: general_, options: { user: friend } });
  await tickets.onCommand['ticket.add'](outside, client);
  assert.ok(textOf(body(outside.replies[0])).includes('Not a ticket'));
});

// Dev tickets: the community server has a Development category and developer roles like the live one
const dev = {};
const devCategory = (name) => [...channels.values()].find((c) => c.type === ChannelType.GuildCategory && c.name === name);
const DEV_LABELS = ['Clothing', 'Cars', 'Guns', 'Mapping', 'Discord Bots', 'Server & Scripts', 'Something Else'];

await test('dev tickets: the first start posts their panel in a new 🎫・dev-tickets channel in the Development category, once', async () => {
  assert.equal(db.tickets.dev.autoPosted, false);
  assert.equal(db.tickets.dev.channelId, null);
  await tickets.ready(client);
  assert.equal(db.tickets.dev.autoPosted, false, 'no Development category yet: nothing made, tried again next start');
  assert.ok(![...channels.values()].some((c) => c.name.endsWith('dev-tickets')));

  dev.cat = fakeChannel(undefined, '🪁  |  Development', ChannelType.GuildCategory);
  dev.member = fakeRole(snow(), 'Trench Baby', [], 2);
  dev.cat.permissionOverwrites.cache.set(GUILD, { id: GUILD, type: 0, allow: new PermissionsBitField(), deny: new PermissionsBitField([PermissionFlagsBits.ViewChannel]) });
  dev.cat.permissionOverwrites.cache.set(dev.member.id, {
    id: dev.member.id, type: 0, allow: new PermissionsBitField([PermissionFlagsBits.ViewChannel]), deny: new PermissionsBitField([PermissionFlagsBits.SendMessages]),
  });
  dev.team = fakeRole(snow(), 'Development team', [], 8);
  dev.clothing = fakeRole(snow(), 'Clothing Developer', [], 7);
  dev.discord = fakeRole(snow(), 'Discord Dev', [], 7);
  dev.pings = fakeRole(snow(), 'clothing changes', [], 3); // a changelog ping role: never a developer role
  await tickets.ready(client);

  const made = [...channels.values()].filter((c) => c.name === '🎫・dev-tickets');
  assert.equal(made.length, 1);
  [dev.panel] = made;
  assert.equal(dev.panel.parentId, dev.cat.id, 'in the Development category');
  assert.deepEqual(dev.panel.createdWith.map((o) => o.id), [GUILD, dev.member.id], 'with the category\'s permissions (members can use it, not type in it)');
  assert.ok(dev.panel.createdWith[1].deny.has(PermissionFlagsBits.SendMessages));
  const panel = check(dev.panel.sent[0], 'dev ticket panel');
  const menu = panel.components[0].components.find((c) => c.type === 1).components[0];
  assert.equal(menu.custom_id, 'ticket:open');
  assert.deepEqual(menu.options.map((o) => o.label), DEV_LABELS);
  assert.deepEqual(menu.options.map((o) => o.emoji.name), ['p_shirt', 'p_car', 'p_gun', 'p_map', 'p_robot', 'p_server', 'p_sparkle'], 'custom emoji on every option');
  assert.ok(textOf(panel).includes('Da Trenches Development') && textOf(panel).includes(`<#${db.tickets.channelId}>`), 'points to the normal ticket panel for everything else');
  assert.equal(db.tickets.dev.roleId, dev.team.id, 'the role called "Development team" is the dev team');
  assert.equal(db.tickets.dev.channelId, dev.panel.id);

  await tickets.ready(client); // a restart: the panel is redrawn, nothing new is made
  assert.equal([...channels.values()].filter((c) => c.name === '🎫・dev-tickets').length, 1);
  assert.equal(dev.panel.sent.length, 1);
  assert.equal(dev.panel.edits.length, 1, 'redrawn in place');
});

await test('dev tickets: a clothing ticket goes to the dev team + Clothing Developer (not the ticket staff) and is logged in Dev Tickets', async () => {
  dev.opener = chatter({ roles: [dev.member] });
  const pick = fakeInteraction({ user: dev.opener.user, values: ['clothing'] });
  await tickets.onComponent.ticket(pick, client, ['open']);
  const modal = pick.modals[0].toJSON();
  assert.equal(modal.title, 'Dev Ticket: Clothing');
  assert.deepEqual(modal.components.map((c) => c.component.custom_id), ['what', 'item', 'details', 'links']);
  assert.ok(modal.components.every((c) => c.label.length <= 45));
  for (const t of Object.values(tickets.DEV_TICKET_TYPES)) {
    assert.ok(t.questions.length <= 5 && t.questions.every((q) => q.label.length <= 45 && (q.placeholder ?? '').length <= 100), `${t.label} form fits`);
  }

  await settle();
  const before = hooks.hits.length;
  const ticketsBefore = db.tickets.counter;
  const submit = fakeInteraction({ user: dev.opener.user, fields: { what: 'Missing item', item: 'Trench hoodie', details: 'The hoodie is invisible on female peds', links: 'https://medal.tv/clip/9' } });
  await tickets.onComponent.ticketform(submit, client, ['clothing', '']);
  dev.ticket = ticketChannels('clothing').at(-1);
  assert.equal(dev.ticket.name, 'clothing-0001', 'dev tickets are numbered on their own');
  assert.equal(db.tickets.counter, ticketsBefore, 'the other tickets\' numbers are untouched');
  assert.equal(devCategory('「🛠️」Dev Tickets')?.id, dev.ticket.parentId, 'in 「🛠️」Dev Tickets');
  const who = dev.ticket.createdWith.map((o) => o.id);
  assert.ok(who.includes(dev.opener.id) && who.includes(dev.team.id) && who.includes(dev.clothing.id), 'the member, the dev team and the clothing developers see it');
  assert.ok(!who.includes(ticketStaffRole.id), 'the ticket staff role does not');
  assert.ok(!who.includes(dev.discord.id) && !who.includes(dev.pings.id), 'nor other developers or the "clothing changes" ping role');
  const card = check(dev.ticket.sent[0], 'dev ticket card');
  assert.ok(textOf(card).includes('Dev Ticket • Clothing #0001') && textOf(card).includes('invisible on female peds') && textOf(card).includes('Waiting for a developer'));
  assert.deepEqual(card.allowed_mentions.roles.sort(), [dev.team.id, dev.clothing.id].sort(), 'pings the dev team and the clothing developers');
  assert.ok(textOf(check(submit.edits[0], 'opened reply')).includes(`<#${dev.ticket.id}>`));
  const [log] = await hitsAfter(before, 1);
  assert.equal(log.payload.username, 'Da Trenches • Dev Tickets', 'logged in 🛠️》dev-tickets');
  assert.ok(log.text.includes('Dev Ticket #0001 Opened • Clothing') && log.text.includes('Clothing Developer') && log.text.includes('Trench hoodie'));
});

await test('dev tickets: only the developers claim them; closing logs the transcript in Dev Tickets, with no rating DM', async () => {
  const ch = dev.ticket;
  const staffOnly = chatter({ roles: [ticketStaffRole], perms: [PermissionFlagsBits.ManageMessages] });
  const nope = fakeInteraction({ user: staffOnly.user, channel: ch });
  await tickets.onComponent.ticket(nope, client, ['claim']);
  assert.ok(textOf(body(nope.replies[0])).includes('Developers only'), 'the ticket staff can\'t claim dev tickets');
  const wrongDev = chatter({ roles: [dev.discord] });
  const nope2 = fakeInteraction({ user: wrongDev.user, channel: ch });
  await tickets.onComponent.ticket(nope2, client, ['claim']);
  assert.ok(textOf(body(nope2.replies[0])).includes('Developers only'), 'nor a developer of another kind');
  dev.dev = chatter({ roles: [dev.clothing] });
  const c = fakeInteraction({ user: dev.dev.user, channel: ch });
  await tickets.onComponent.ticket(c, client, ['claim']);
  assert.ok(textOf(check(c.updates[0], 'claimed dev ticket')).includes(`Claimed by** <@${dev.dev.id}>`));
  const t = fakeInteraction({ user: dev.dev.user, channel: ch });
  await tickets.onComponent.ticket(t, client, ['transcript']);
  check(t.edits[0], 'dev transcript reply');

  fakeMessage({ author: dev.opener.user, member: dev.opener, channel: ch, content: 'it is fixed now, thanks' });
  await settle();
  const before = hooks.hits.length;
  const dmsBefore = dms.length;
  const waiting = Object.keys(db.feedback.pending).length;
  const yes = fakeInteraction({ user: dev.dev.user, channel: ch, kind: 'button' });
  await tickets.onComponent.ticket(yes, client, ['closeyes']);
  const [closed] = await hitsAfter(before, 1);
  assert.equal(closed.payload.username, 'Da Trenches • Dev Tickets');
  assert.ok(closed.text.includes('Dev Ticket #0001 Closed • Clothing'));
  assert.deepEqual(closed.files, ['transcript-clothing-0001.txt']);
  assert.ok(closed.fileText['transcript-clothing-0001.txt'].includes('Dev Ticket: Clothing #0001') && closed.fileText['transcript-clothing-0001.txt'].includes('it is fixed now'));
  assert.equal(dms.length, dmsBefore + 1, 'the member gets the transcript by DM');
  assert.equal(Object.keys(db.feedback.pending).length, waiting, 'but no star rating (that is for the staff team)');
  await waitFor(() => ch.deleted, 8000);
  await waitFor(() => !devCategory('「🛠️」Dev Tickets'));
  assert.equal(devCategory('「🛠️」Dev Tickets'), undefined, 'the category goes with its last dev ticket');
});

await test('dev tickets: each type reaches its own developers; roles anyone can give themselves never do', async () => {
  // "Bot Developer" is handed out by a reaction-role panel here, so it must not let anyone read bot tickets
  dev.selfServe = fakeRole(snow(), 'Bot Developer', [], 2);
  db.reactionRoles.devtest = { guildId: GUILD, channelId: general_.id, roles: [{ roleId: dev.selfServe.id }] };
  try {
    const open = async (type, fields) => {
      await tickets.onComponent.ticketform(fakeInteraction({ user: chatter().user, fields }), client, [type, '']);
      return ticketChannels(tickets.DEV_TICKET_TYPES[type].prefix).at(-1);
    };
    const bots = await open('bots', { bot: 'the ticket panel', details: 'It does not open', links: '' });
    assert.equal(bots.name, 'bots-0002');
    const botWho = bots.createdWith.map((o) => o.id);
    assert.ok(botWho.includes(dev.discord.id) && botWho.includes(dev.team.id), 'Discord Dev + the dev team');
    assert.ok(!botWho.includes(dev.selfServe.id), 'not a reaction role, even with a developer name');
    const server = await open('server', { what: 'garage', details: 'Cars vanish', when: '', links: '' });
    assert.equal(server.parentId, bots.parentId, 'every dev ticket shares 「🛠️」Dev Tickets');
    assert.deepEqual(check(server.sent[0], 'server dev ticket').allowed_mentions.roles, [dev.team.id], 'server tickets: the dev team');
    dev.left = [bots, server];
  } finally {
    delete db.reactionRoles.devtest;
    guild.roles.cache.delete(dev.selfServe.id);
  }
});

await test('dev tickets: /setup devtickets moves the panel, refuses roles everyone has, and shows where each type goes', async () => {
  const moved = fakeChannel(undefined, 'dev-help');
  const everyone = fakeInteraction({ user: admin().user, options: { channel: moved, dev_role: { id: db.verify.roleId } } });
  await tickets.onCommand['setup.devtickets'](everyone, client);
  assert.ok(textOf(body(everyone.replies[0])).includes('Pick your dev team role'), 'the Verified role is refused');
  const oldMessage = db.tickets.dev.messageId;
  const i = fakeInteraction({ user: admin().user, options: { channel: moved, dev_role: dev.team } });
  await tickets.onCommand['setup.devtickets'](i, client);
  const text = textOf(check(i.edits[0], 'setup devtickets reply'));
  assert.ok(text.includes(`**Clothing** → <@&${dev.clothing.id}> + <@&${dev.team.id}>`), text);
  assert.ok(text.includes(`**Discord Bots** → <@&${dev.discord.id}> + <@&${dev.team.id}>`));
  assert.ok(text.includes(`**Server & Scripts** → <@&${dev.team.id}>`));
  assert.ok(!dev.panel.messages.cache.has(oldMessage), 'the old panel is removed');
  assert.deepEqual(check(moved.sent[0], 'moved dev panel').components[0].components.find((c) => c.type === 1).components[0].options.map((o) => o.label), DEV_LABELS);
  assert.equal(db.tickets.dev.channelId, moved.id);

  // tidy up: the later Development channel tests make their own category and roles
  await settle();
  for (const ch of [...dev.left, dev.panel, moved, dev.cat]) await ch.delete();
  await waitFor(() => !devCategory('「🛠️」Dev Tickets'));
  assert.equal(db.tickets.dev.channelId, null, 'its channel was deleted: forgotten');
  for (const r of [dev.member, dev.team, dev.clothing, dev.discord, dev.pings]) guild.roles.cache.delete(r.id);
});

// ── 12. Misc ──────────────────────────────────────────────────
await test('/help shows each person only what they can use (with a category menu); /setup emojis renders', async () => {
  // a member: only the commands for everyone
  const u = chatter();
  const h = fakeInteraction({ user: u.user });
  await general.onCommand.help(h, client);
  const member = textOf(check(h.replies[0], 'help for a member'));
  assert.ok(member.includes('For everyone') && member.includes('`/rules`') && member.includes('`/status`') && member.includes('`/invites`'));
  assert.ok(!member.includes('Moderation') && !member.includes('/ban') && !member.includes('/setup'), 'no staff commands for members');
  // staff: every category, and the menu opens one with every (sub)command and what it does
  const a = admin();
  const sh = fakeInteraction({ user: a.user });
  await general.onCommand.help(sh, client);
  const staffText = textOf(check(sh.replies[0], 'help for an admin'));
  for (const part of ['Moderation', 'Community', 'FiveM server', 'Setup', '`/ban`', '`/server`', 'right-click → **Moderate**']) assert.ok(staffText.includes(part), part);
  assert.ok(!staffText.includes('Other'), 'every command is in a category');
  const pick = fakeInteraction({ user: a.user, values: ['moderation'] });
  await general.onComponent.help(pick, client, ['pick']);
  const mod = textOf(check(pick.updates[0], 'help: moderation'));
  assert.ok(mod.includes('`/channel lock` — Stop members from talking in a channel') && mod.includes('Right-click a member → Apps → Moderate'));
  const setupPage = fakeInteraction({ user: a.user, values: ['setup'] });
  await general.onComponent.help(setupPage, client, ['pick']);
  const setupText = textOf(check(setupPage.updates[0], 'help: setup'));
  assert.ok(setupText.includes('`/setup branding`') && setupText.includes('`/automod words add`'), 'grouped subcommands are listed too');

  const em = fakeInteraction({ user: a.user });
  await general.onCommand['setup.emojis'](em, client);
  assert.equal(new Set(textOf(check(em.replies[0], 'emojis')).match(/<:p_\w+:\d+>/g)).size, EMOJI_COUNT, 'every custom emoji is shown');
});

await test('/honeypot: refuses a channel people already chat in, stats, disable (administrators only)', async () => {
  const cmd = honeypot.commands[0].toJSON();
  assert.equal(cmd.name, 'honeypot');
  assert.deepEqual(cmd.options.map((o) => o.name), ['setup', 'disable', 'stats']);
  assert.equal(cmd.default_member_permissions, String(PermissionFlagsBits.Administrator), 'only administrators see it');

  const before = { channelId: db.honeypot.channelId, messageId: db.honeypot.messageId };
  const i = fakeInteraction({ user: admin().user, options: { channel: general_ } });
  await honeypot.onCommand['honeypot.setup'](i, client);
  assert.ok(textOf(check(i.edits[0], 'refusal')).includes('Pick an empty channel'));
  assert.equal(db.honeypot.channelId, before.channelId, 'honeypot channel unchanged');
  const stats = fakeInteraction({ user: admin().user });
  await honeypot.onCommand['honeypot.stats'](stats, client);
  const statsText = textOf(check(stats.replies[0], 'honeypot stats'));
  assert.ok(statsText.includes(`Caught:** ${db.honeypot.caught} account`), statsText);
  assert.ok(statsText.includes(`<#${before.channelId}>`), statsText);
  const off = fakeInteraction({ user: admin().user });
  await honeypot.onCommand['honeypot.disable'](off, client);
  assert.ok(textOf(check(off.replies[0], 'honeypot disabled')).includes('Honeypot disabled'));
  assert.equal(db.honeypot.channelId, null);
  Object.assign(db.honeypot, before); // the honeypot stays on for the rest of the tests
});

await test('verification: the posted panel is refreshed on startup (new brand name shows up)', async () => {
  const ch = channels.get(db.verify.channelId);
  const editsBefore = ch.edits.length;
  await verification.ready(client);
  assert.equal(ch.edits.length, editsBefore + 1);
  assert.ok(textOf(check(ch.edits.at(-1), 'refreshed verify panel')).includes('Welcome to Da Trenches'));
});

// ── 13. Community features ────────────────────────────────────
await test('branding: logo from the server icon, auto invite link, brand line under every message, /setup branding', async () => {
  // only the last card of a message gets the brand line
  const two = textOf(check(ui.v2([ui.notice('ok', 'First', 'a'), ui.notice('ok', 'Second', 'b')]), 'two cards'));
  assert.equal(two.match(/\*\*Da Trenches\*\*/g)?.length, 1);

  // startup: the server icon becomes the logo emoji (for both bots), and a permanent invite is made
  const realIconURL = guild.iconURL;
  guild.icon = 'iconhash1';
  guild.iconURL = () => `http://127.0.0.1:${fxPort}/icon.png`;
  try {
    await branding.ready(client);
    assert.match(emojis.e('logo'), /^<:p_logo:8\d+>$/, 'logo uploaded for the main bot');
    assert.match(emojis.withEmojiSet('logs', () => emojis.e('logo')), /^<:p_logo:7\d+>$/, 'and for the staff bot');
    assert.equal(db.branding.autoInvite, 'dtrzbrand');
    const line = ui.brandLine();
    assert.ok(line.startsWith(emojis.e('logo')) && line.includes('**Da Trenches**') && line.includes('https://discord.gg/dtrzbrand'));
    // Discord shows a masked link as raw markdown when its text looks like a web address
    assert.ok(!/\[[^\]]*\.[a-z]{2,}[^\]]*\]\(/i.test(line), 'no [discord.gg/…](…) links (Discord refuses those)');
    const card = check(ui.v2(ui.notice('info', 'Hello', 'there')), 'branded card');
    assert.ok(textOf(card).endsWith(`-# ${line}`), 'every message ends with the brand line');

    // logs carry the logo + which log it is (no brand line or invite link: they're for staff)
    const before = hooks.hits.length;
    await logs.sendLog(client, 'server', logs.logCard('server', 'Branded log', 'sliders').text('x'));
    const [hit] = await hitsAfter(before, 1);
    assert.match(hit.text, /-# <:p_logo:7\d+> Server Settings • <t:\d+:f>$/, 'the footer: logo, log type, time');
    assert.ok(!hit.text.includes('discord.gg/dtrzbrand') && !hit.text.includes('**Da Trenches**'));

    // /setup branding: name, tagline, website and your own invite; another server's invite is refused
    const a = admin();
    const b1 = fakeInteraction({ user: a.user, options: { name: 'DTRZ', tagline: 'Serious RP', website: 'datrenches.com', invite: 'https://discord.gg/ourserver' } });
    await branding.onCommand['setup.branding'](b1, client);
    assert.ok(textOf(check(b1.edits[0], '/setup branding')).includes('Saved: name, tagline, invite link, website'));
    const custom = ui.brandLine();
    assert.ok(custom.includes('**DTRZ**') && custom.includes('Serious RP') && custom.includes('https://discord.gg/ourserver') && custom.includes('https://datrenches.com'));
    assert.ok(!custom.includes(']('), 'links are written out in full');
    const b2 = fakeInteraction({ user: a.user, options: { invite: 'discord.gg/elsewhere' } });
    await branding.onCommand['setup.branding'](b2, client);
    assert.ok(textOf(body(b2.edits[0])).includes('different server'));
    const b3 = fakeInteraction({ user: a.user, options: { show: false } });
    await branding.onCommand['setup.branding'](b3, client);
    assert.equal(ui.brandLine(), null);
    assert.ok(!textOf(check(ui.v2(ui.notice('ok', 'x', 'y')))).includes('DTRZ'), 'brand line off');
  } finally {
    Object.assign(db.branding, { name: null, tagline: null, website: null, invite: null, footer: true });
    guild.iconURL = realIconURL;
  }
});

await test('invites: who invited who, fake/left counting, used-up invites, /invites user + leaderboard, staff buttons to add or reset invites', async () => {
  const inviter = chatter();
  guild.invites.list = new Collection([
    ['inv1', { code: 'inv1', uses: 0, inviterId: inviter.id, maxUses: 0 }],
    ['once', { code: 'once', uses: 0, inviterId: inviter.id, maxUses: 1 }],
  ]);
  await invites.ready(client);
  const join = async (code, extra = {}) => {
    if (code === 'once') guild.invites.list.delete('once'); // Discord deletes an invite when its last use is taken
    else guild.invites.list.get(code).uses += 1;
    const m = fakeMember(fakeUser(undefined, extra));
    await emit(Events.GuildMemberAdd, m);
    await invites.joinInfo(m);
    return m;
  };
  const m1 = await join('inv1');
  const m2 = await join('inv1');
  await join('inv1', { createdTimestamp: Date.now() - 2 * 864e5 }); // 2-day-old account = fake
  const m4 = await join('once');
  await emit(Events.GuildMemberRemove, m2);
  assert.deepEqual(invites.countFor(inviter.id), { joined: 2, left: 1, fake: 1, bonus: 0, total: 2 });
  assert.equal(db.invites.joins[m4.id].code, 'once', 'a used-up one-time invite is still recognised');

  const u = fakeInteraction({ user: m1.user, options: { user: inviter.user } });
  await invites.onCommand['invites.user'](u, client);
  const t = textOf(check(u.replies[0], '/invites user'));
  assert.ok(t.includes('# 2') && t.includes('1 left') && t.includes('1 fake') && t.includes('`inv1` (3 uses)'));
  const mine = fakeInteraction({ user: m1.user });
  await invites.onCommand['invites.user'](mine, client);
  assert.ok(textOf(body(mine.replies[0])).includes(`**Invited by:** <@${inviter.id}> with \`inv1\``));

  // staff tools are buttons on the card (members don't see bonus/reset in their command list any more)
  assert.ok(!JSON.stringify(body(u.replies[0])).includes('inv:bonus'), 'no staff buttons for members');
  const nope = fakeInteraction({ user: m1.user });
  await invites.onComponent.inv(nope, client, ['bonus', inviter.id]);
  assert.ok(textOf(body(nope.replies[0])).includes('Staff only'));
  const a = admin();
  const staffView = fakeInteraction({ user: a.user, options: { user: inviter.user } });
  await invites.onCommand['invites.user'](staffView, client);
  assert.ok(JSON.stringify(body(staffView.replies[0])).includes(`inv:bonus:${inviter.id}`), 'staff get Add/remove + Reset buttons');
  const open = fakeInteraction({ user: a.user });
  await invites.onComponent.inv(open, client, ['bonus', inviter.id]);
  assert.equal(open.modals[0].toJSON().custom_id, `inv:bonusset:${inviter.id}`);
  const bad = fakeInteraction({ user: a.user, fields: { amount: 'lots' } });
  await invites.onComponent.inv(bad, client, ['bonusset', inviter.id]);
  assert.ok(textOf(body(bad.replies[0])).includes('Check the number'));
  await invites.onComponent.inv(fakeInteraction({ user: a.user, fields: { amount: '3' } }), client, ['bonusset', inviter.id]);
  assert.equal(invites.countFor(inviter.id).total, 5);
  const lb = fakeInteraction({ user: m1.user });
  await invites.onCommand['invites.leaderboard'](lb, client);
  assert.ok(textOf(check(lb.replies[0], 'leaderboard')).includes(`<@${inviter.id}> — **5 invites**`));
  const ask = fakeInteraction({ user: a.user });
  await invites.onComponent.inv(ask, client, ['reset', inviter.id]);
  assert.ok(JSON.stringify(check(ask.replies[0], 'reset confirm')).includes(`inv:resetyes:${inviter.id}`), 'reset asks first');
  assert.equal(invites.countFor(inviter.id).total, 5);
  const yes = fakeInteraction({ user: a.user });
  await invites.onComponent.inv(yes, client, ['resetyes', inviter.id]);
  check(yes.updates[0], 'reset done');
  assert.equal(invites.countFor(inviter.id).total, 0);
  assert.equal(db.invites.joins[m1.id].inviterId, inviter.id, '"invited by" is kept after a reset');
});

await test('welcome: greets new members, sends them to the rules (button + DM), says who invited them', async () => {
  const welcomeCh = fakeChannel(undefined, 'welcome');
  const a = admin();
  const s = fakeInteraction({ user: a.user, options: { channel: welcomeCh } });
  await welcome.onCommand['setup.welcome'](s, client);
  const st = textOf(check(s.replies[0], 'setup welcome'));
  assert.ok(st.includes('Welcome messages on') && st.includes('Read the rules'));

  const inviter = chatter();
  guild.invites.list = new Collection([['wel', { code: 'wel', uses: 0, inviterId: inviter.id }]]);
  await invites.ready(client);
  guild.invites.list.get('wel').uses = 1;
  const newbie = fakeMember(fakeUser());
  const dmsBefore = dms.length;
  await emit(Events.GuildMemberAdd, newbie);
  await waitFor(() => welcomeCh.sent.length === 1);
  const card = check(welcomeCh.sent[0], 'welcome card');
  const t = textOf(card);
  assert.ok(t.includes(`<@${newbie.id}>`) && t.includes('Welcome to Da Trenches!') && t.includes(`read the rules in <#${db.rules.channelId}>`));
  assert.ok(t.includes(`Invited by <@${inviter.id}>`));
  assert.ok(JSON.stringify(card).includes(`"url":"${rules.RULES_PAGE}"`), '"Read the rules" button opens the rules page');
  assert.deepEqual(card.allowed_mentions, { users: [newbie.id] }, 'only the new member is pinged');
  await waitFor(() => dms.length > dmsBefore);
  assert.equal(dms.at(-1).to, newbie.id);
  assert.ok(textOf(check(dms.at(-1).payload, 'welcome DM')).includes('Start with the rules'));

  const custom = fakeInteraction({ user: a.user, options: { channel: welcomeCh, dm: false, message: 'Yo {user}, read {rules}! You are #{count} in {server}.' } });
  await welcome.onCommand['setup.welcome'](custom, client);
  const second = fakeMember(fakeUser());
  const dmsNow = dms.length;
  await emit(Events.GuildMemberAdd, second);
  await waitFor(() => welcomeCh.sent.length === 2);
  assert.ok(textOf(body(welcomeCh.sent[1])).includes(`Yo <@${second.id}>, read <#${db.rules.channelId}>! You are #321 in Da Trenches.`));
  assert.equal(dms.length, dmsNow, 'no DM when dm is off');

  await welcome.onCommand['setup.welcome'](fakeInteraction({ user: a.user, options: { channel: welcomeCh, enabled: false } }), client);
  await emit(Events.GuildMemberAdd, fakeMember(fakeUser()));
  await sleep(100);
  assert.equal(welcomeCh.sent.length, 2, 'nothing is posted while it is off');
});

await test('giveaways: start, enter (with requirements), leave, end with winners, reroll, timer, cancel', async () => {
  const gwCh = fakeChannel(undefined, 'giveaways');
  const host = admin();
  const lastId = () => [...gwCh.messages.cache.keys()].at(-1);
  const start = fakeInteraction({ user: host.user, channel: gwCh, options: { prize: 'VIP Gold (30 days)', duration: '1h', winners: 2, description: 'Bragging rights included', ping: guild.roles.everyone } });
  await giveaways.onCommand['giveaway.start'](start, client);
  assert.ok(textOf(check(start.edits[0], 'start reply')).includes('Giveaway started'));
  const posted = check(gwCh.sent[0], 'giveaway card');
  assert.deepEqual(posted.allowed_mentions, { parse: ['everyone'] }, '@everyone pinged when asked');
  assert.ok(textOf(posted).includes('VIP Gold (30 days)') && textOf(posted).includes('**Winners:** 2') && JSON.stringify(posted).includes('"custom_id":"gw:enter"'));
  const id = lastId();
  const g = db.giveaways[id];

  const people = [chatter(), chatter(), chatter()];
  for (const p of people) {
    const i = fakeInteraction({ user: p.user, messageId: id });
    await giveaways.onComponent.gw(i, client, ['enter']);
    assert.ok(textOf(check(i.replies[0], 'entered')).includes('You\'re in!'));
  }
  const again = fakeInteraction({ user: people[0].user, messageId: id });
  await giveaways.onComponent.gw(again, client, ['enter']);
  assert.ok(textOf(check(again.replies[0], 'already in')).includes('already in'));
  await giveaways.onComponent.gw(fakeInteraction({ user: people[2].user, messageId: 'eph' }), client, ['leave', id]);
  assert.deepEqual(g.entries, [people[0].id, people[1].id]);

  // requirements: a role and 3 invites
  const vip = fakeRole(snow(), 'VIP', [], 2);
  await giveaways.onCommand['giveaway.start'](fakeInteraction({ user: host.user, channel: gwCh, options: { prize: 'Sultan RS', duration: '2d', required_role: vip, min_invites: 3 } }), client);
  const reqId = lastId();
  const noRole = fakeInteraction({ user: people[0].user, messageId: reqId });
  await giveaways.onComponent.gw(noRole, client, ['enter']);
  assert.ok(textOf(body(noRole.replies[0])).includes(`<@&${vip.id}>`));
  const vipMember = fakeMember(fakeUser(), { roles: [vip] });
  const noInvites = fakeInteraction({ user: vipMember.user, messageId: reqId });
  await giveaways.onComponent.gw(noInvites, client, ['enter']);
  assert.ok(textOf(body(noInvites.replies[0])).includes('invited **3**'));

  const ac = { guildId: GUILD, options: { getSubcommand: () => 'end', getFocused: (full) => (full ? { name: 'giveaway', value: 'vip' } : 'vip') }, respond: async (list) => { ac.list = list; } };
  await giveaways.onAutocomplete.giveaway(ac);
  assert.equal(ac.list.length, 1);
  assert.equal(ac.list[0].value, id);
  assert.match(ac.list[0].name, /^VIP Gold \(30 days\) — ends in /);

  // end early: both entrants win, announced (reply pinging only them), DMed and logged
  await settle(); // the "Giveaway Started" logs are delivered first
  const dmsBefore = dms.length;
  const hitsBefore = hooks.hits.length;
  const end = fakeInteraction({ user: host.user, options: { giveaway: id } });
  await giveaways.onCommand['giveaway.end'](end, client);
  assert.deepEqual([...g.winnerIds].sort(), [people[0].id, people[1].id].sort());
  const ann = check(gwCh.sent.at(-1), 'winner announcement');
  assert.ok(textOf(ann).includes('Congratulations!') && textOf(ann).includes('Open a ticket'));
  assert.deepEqual([...ann.allowed_mentions.users].sort(), [...g.winnerIds].sort());
  assert.equal(ann.message_reference?.message_id, id, 'announced as a reply to the giveaway');
  assert.ok(textOf(check(gwCh.edits.at(-1), 'ended card', { kept: ['banner.webp'] })).includes('GIVEAWAY ENDED'));
  assert.ok(gwCh.edits.every((p) => !p.files), 'giveaway edits never upload the banner again');
  assert.equal(dms.length - dmsBefore, 2, 'both winners DMed');
  await waitFor(() => hooks.hits.length > hitsBefore);
  assert.ok(joined(await hitsAfter(hitsBefore, 1)).includes('Giveaway Ended'));

  const rr = fakeInteraction({ user: host.user, options: { giveaway: id } });
  await giveaways.onCommand['giveaway.reroll'](rr, client);
  assert.ok(textOf(body(rr.edits[0])).includes('already won'), 'reroll never picks a previous winner');

  // time's up: the timer ends it by itself
  const g2 = db.giveaways[reqId];
  g2.entries.push(vipMember.id);
  g2.endsAt = Date.now() - 1;
  await giveaways.tick();
  assert.ok(g2.ended);
  assert.deepEqual(g2.winnerIds, [vipMember.id]);

  await giveaways.onCommand['giveaway.start'](fakeInteraction({ user: host.user, channel: gwCh, options: { prize: 'Hat', duration: '10m' } }), client);
  const hatId = lastId();
  await giveaways.onCommand['giveaway.cancel'](fakeInteraction({ user: host.user, options: { giveaway: hatId } }), client);
  assert.ok(db.giveaways[hatId].cancelled);
  assert.ok(textOf(body(gwCh.edits.at(-1))).includes('GIVEAWAY CANCELLED'));

  const bad = fakeInteraction({ user: host.user, channel: gwCh, options: { prize: 'x', duration: 'soon' } });
  await giveaways.onCommand['giveaway.start'](bad, client);
  assert.ok(textOf(body(bad.replies[0])).includes('Check the duration'));
});

await test('sticky messages: set with a form, moved back to the bottom after people talk, removed', async () => {
  const ch = fakeChannel(undefined, 'car-market');
  const mod = admin();
  const set = fakeInteraction({ user: mod.user, channel: ch });
  await sticky.onCommand['sticky.set'](set, client);
  assert.equal(set.modals[0].toJSON().custom_id, `sticky:save:${ch.id}`);
  const submit = fakeInteraction({ user: mod.user, channel: ch, fields: { title: 'Read me', text: '**No** real-money sales.\nPost cars with a price.' } });
  await sticky.onComponent.sticky(submit, client, ['save', ch.id]);
  assert.ok(textOf(body(submit.replies[0])).includes('Sticky message set'));
  const first = textOf(check(ch.sent[0], 'sticky card'));
  assert.ok(first.includes('Read me') && first.includes('**No** real-money sales.'));
  const firstId = db.sticky[ch.id].messageId;

  const p = chatter();
  await say(p, 'selling sultan', { channel: ch });
  await say(p, '50k obo', { channel: ch });
  await waitFor(() => ch.sent.length === 2, 9000);
  assert.equal(ch.sent.length, 2, 'reposted once for the whole burst');
  assert.ok(!ch.messages.cache.has(firstId), 'the old copy is deleted');
  assert.equal(ch.lastMessageId, db.sticky[ch.id].messageId, 'the sticky is the last message again');
  // the bot's own repost arriving from Discord doesn't start another one
  await emit(Events.MessageCreate, { id: db.sticky[ch.id].messageId, guildId: GUILD, channelId: ch.id, author: client.user });
  await sleep(4500);
  assert.equal(ch.sent.length, 2);

  const rm = fakeInteraction({ user: mod.user, channel: ch, options: {} });
  await sticky.onCommand['sticky.remove'](rm, client);
  assert.ok(!db.sticky[ch.id]);
  assert.equal([...ch.messages.cache.values()].filter((m) => m.author?.id === client.user.id).length, 0, 'the sticky copy is gone');
});

await test('whitelist: /vouch @name in the vouch channel whitelists instantly, only for the picked roles', async () => {
  const a = admin();
  const vouchCh = fakeChannel(undefined, 'vouch');
  const reviewCh = fakeChannel(undefined, 'whitelist-applications');
  const whitelisted = fakeRole(snow(), 'Whitelisted', [], 2);
  const influencer = fakeRole(snow(), 'Influencer', [], 3);
  const staffy = fakeRole(snow(), 'Fake Admin', [PermissionFlagsBits.ManageGuild], 2);

  // /vouch user: — everyone in the server has the command; the bot checks who may use it
  const cmd = vouch.commands[0].toJSON();
  assert.equal(cmd.name, 'vouch');
  assert.deepEqual(cmd.options.map((o) => [o.name, o.required]), [['user', true]]);
  assert.equal(cmd.default_member_permissions ?? null, null);

  // /setup vouch: the first time it needs the channel and the role, and refuses a role with staff permissions
  const empty = fakeInteraction({ user: a.user, options: {} });
  await vouch.onCommand['setup.vouch'](empty, client);
  assert.ok(textOf(body(empty.replies[0])).includes('Pick a channel and a role'));
  const refused = fakeInteraction({ user: a.user, options: { channel: vouchCh, whitelist_role: staffy } });
  await vouch.onCommand['setup.vouch'](refused, client);
  assert.ok(textOf(body(refused.replies[0])).includes('staff permissions'));
  // a store link without a real domain name is refused ("123/com" used to be saved as https://0.0.0.123/com)
  const badStore = fakeInteraction({ user: a.user, options: { channel: vouchCh, whitelist_role: whitelisted, store: '123/com' } });
  await vouch.onCommand['setup.vouch'](badStore, client);
  assert.ok(textOf(body(badStore.replies[0])).includes('Check the store link'));
  assert.ok(!util.isWebLink('https://0.0.0.123/com') && util.isWebLink('https://datrenches.tebex.io') && !util.isWebLink('javascript:alert(1)'));
  // posts the panel; the reply has the settings: who can vouch, where applications go, the wait, the questions
  const s = fakeInteraction({ user: a.user, options: { channel: vouchCh, whitelist_role: whitelisted, review_channel: reviewCh, store: 'datrenches.tebex.io' } });
  await vouch.onCommand['setup.vouch'](s, client);
  const setup = check(s.edits[0], 'setup vouch reply');
  for (const id of ['vouch:channel', 'vouch:roles', 'vouch:review', 'vouch:wait', 'vouch:questions', 'vouch:preview']) assert.ok(JSON.stringify(setup).includes(id), id);
  assert.ok(textOf(setup).includes('Now pick **who can vouch** below'));
  const panelPayload = check(vouchCh.sent[0], 'whitelist panel');
  const panel = textOf(panelPayload);
  for (const part of ['Get vouched: instant whitelist', 'use `/vouch` in this channel', '> `/vouch` @username', 'No vouch? Apply', 'answer 5 quick questions',
    'Female Verification', 'datrenches.tebex.io']) {
    assert.ok(panel.includes(part), part);
  }
  assert.ok(!panel.includes('one vouch per message'), 'no typed vouches any more');
  const buttons = JSON.stringify(panelPayload);
  assert.ok(buttons.includes('vouch:apply') && buttons.includes('ticket:new:female') && buttons.includes('https://datrenches.tebex.io/'), 'Apply, Female Verification and Buy whitelist buttons');
  const pick = fakeInteraction({ user: a.user, values: [influencer.id] });
  await vouch.onComponent.vouch(pick, client, ['roles']);
  assert.deepEqual(db.vouch.voucherRoleIds, [influencer.id]);
  check(pick.updates[0], 'roles saved');
  assert.ok(textOf(check(vouchCh.edits.at(-1), 'panel with roles', { kept: ['banner.webp'] })).includes(`<@&${influencer.id}>`), 'the panel lists who can vouch');
  const notAdmin = fakeInteraction({ user: chatter().user, values: [] });
  await vouch.onComponent.vouch(notAdmin, client, ['roles']);
  assert.ok(textOf(body(notAdmin.replies[0])).includes('Manage Server'));
  assert.deepEqual(db.vouch.voucherRoleIds, [influencer.id], 'only Manage Server changes who can vouch');

  // ManageMessages keeps the test vouchers out of AutoMod's spam filter (they post a lot, fast)
  const voucher = chatter({ roles: [influencer], perms: [PermissionFlagsBits.ManageMessages] });
  const target = chatter();
  const nobody = chatter();
  const use = async (who, whom, channel = vouchCh) => {
    const i = fakeInteraction({ user: who.user, member: who, channel, options: { user: whom.user ?? whom } });
    // a public reply is a real message in the channel (the bot deletes it a minute later)
    i.editReply = async (p) => {
      i.edits.push(p);
      i.replied = true;
      i.replyMessage = fakeMessage({ author: client.user, channel, content: '' });
      return i.replyMessage;
    };
    await vouch.onCommand.vouch(i, client);
    return i;
  };
  const said = (i) => textOf(body(i.replies[0] ?? i.edits.at(-1)));
  const MINUTE_LATER = () => Date.now() + 61_000;

  // only the picked roles can use it: anyone else gets a private note with the other ways in and the Apply button
  let i = await use(nobody, target);
  assert.ok(said(i).includes('Only') && said(i).includes(`<@&${influencer.id}>`), 'only the picked roles can vouch');
  assert.ok(said(i).includes('Apply for whitelist') && JSON.stringify(i.replies[0]).includes('vouch:apply'), '…they get the Apply button instead');
  assert.ok(i.replies[0].flags & MessageFlags.Ephemeral, 'only they see it');
  assert.ok(!target.roles.cache.has(whitelisted.id));
  // only in the vouch channel
  i = await use(voucher, target, fakeChannel(undefined, 'general-chat'));
  assert.ok(said(i).includes(`<#${vouchCh.id}>`) && !target.roles.cache.has(whitelisted.id), '/vouch only works in the vouch channel');

  // the vouch: whitelisted on the spot, a card everyone in the channel sees, a DM with the Connect button, a log for staff
  const before = hooks.hits.length;
  i = await use(voucher, target);
  assert.ok(target.roles.cache.has(whitelisted.id), 'they get the whitelist role straight away');
  assert.ok(i.deferred && !(Number(i.deferOptions?.flags ?? 0) & MessageFlags.Ephemeral), 'everyone in the channel sees the vouch');
  const vc = textOf(check(i.edits.at(-1), 'vouch card'));
  assert.ok(vc.includes(`<@${target.id}> is whitelisted`) && vc.includes(`Vouched by <@${voucher.id}>`) && vc.includes('got a DM') && vc.includes('disappears <t:'));
  assert.equal(dms.at(-1).to, target.id);
  const dm = textOf(check(dms.at(-1).payload, 'whitelisted DM'));
  assert.ok(dm.includes('You\'re whitelisted') && dm.includes(`<@${voucher.id}> vouched for you`));
  assert.ok(JSON.stringify(dms.at(-1).payload).includes('https://cfx.re/join/abc123'), 'with the Connect button');
  const [log] = await hitsAfter(before, 1);
  assert.ok(log.text.includes(`Vouch #${db.vouch.counter} • Whitelisted`) && log.text.includes(`<@${voucher.id}>`) && log.text.includes('1 vouch so far'));
  assert.equal(log.payload.username, 'Da Trenches • Whitelist', 'in the staff bot\'s whitelist log');
  // a minute later the card is gone, so the channel only keeps the panel (the staff log keeps the vouch)
  const vouchCard = i.replyMessage;
  assert.equal(await vouch.sweep(Date.now() + 30_000), 0, 'still showing before the minute is up');
  assert.ok(vouchCh.messages.cache.has(vouchCard.id));
  assert.equal(await vouch.sweep(MINUTE_LATER()), 1);
  assert.ok(!vouchCh.messages.cache.has(vouchCard.id), 'the card is gone after a minute');
  assert.ok(vouchCh.messages.cache.has(db.vouch.messageId), 'the panel stays');

  // already whitelisted, yourself, bots, people who aren't in the server: a private note, nothing happens
  i = await use(voucher, target);
  assert.ok(said(i).includes('already whitelisted') && !i.deferred);
  i = await use(voucher, voucher);
  assert.ok(said(i).includes('yourself'));
  i = await use(voucher, fakeUser(undefined, { bot: true }));
  assert.ok(said(i).includes('Bots don\'t need'));
  i = await use(voucher, fakeUser());
  assert.ok(said(i).includes('isn\'t in the server'));
  // staff can always vouch
  const target2 = chatter();
  await use(a, target2);
  assert.ok(target2.roles.cache.has(whitelisted.id), 'staff can always vouch');
  // closed DMs: the Connect button goes on the card instead
  const target3 = chatter();
  target3.user.send = async () => { throw new Error('Cannot send messages to this user'); };
  i = await use(voucher, target3);
  assert.ok(said(i).includes('DMs are closed') && JSON.stringify(i.edits.at(-1)).includes('https://cfx.re/join/abc123'), 'Connect button on the card');
  // the role can't be given (my role is too low): a note for staff
  const target4 = chatter();
  target4.roles.add = async () => { throw new Error('Missing Permissions'); };
  i = await use(voucher, target4);
  assert.ok(said(i).includes('move my role above') && !target4.roles.cache.has(whitelisted.id));
  assert.equal(await vouch.sweep(MINUTE_LATER()), 3, 'those cards go after a minute too (the failed one as well)');

  // a vouch typed as a message doesn't count: the bot points to /vouch (people who can't vouch also get the Apply button)
  const post = async (who, content) => {
    const m = fakeMessage({ author: who.user, member: who, channel: vouchCh, content });
    await emit(Events.MessageCreate, m);
    return m;
  };
  const target5 = chatter();
  let sent = vouchCh.sent.length;
  const typed = await post(voucher, `Vouch <@${target5.id}>`);
  assert.ok(!target5.roles.cache.has(whitelisted.id), 'typed vouches don\'t whitelist anyone');
  assert.equal(vouchCh.sent.length, sent + 1);
  assert.ok(textOf(body(vouchCh.sent.at(-1))).includes('`/vouch`'), 'they\'re shown /vouch');
  const tip = [...vouchCh.messages.cache.values()].find((x) => x.payload === vouchCh.sent.at(-1));
  await post(nobody, `can someone vouch me <@${voucher.id}>`);
  assert.ok(JSON.stringify(vouchCh.sent.at(-1)).includes('vouch:apply'), 'people who can\'t vouch get the Apply button');
  sent = vouchCh.sent.length;
  const chat = await post(voucher, 'good luck everyone');
  await post(nobody, 'who can vouch for me?');
  assert.equal(vouchCh.sent.length, sent, 'normal chat is left alone');
  // a minute later the typed vouches and the tips are gone too; normal chat stays
  assert.equal(await vouch.sweep(MINUTE_LATER()), 4, 'two typed vouches and two tips');
  assert.ok(!vouchCh.messages.cache.has(typed.id) && !vouchCh.messages.cache.has(tip.id));
  assert.ok(vouchCh.messages.cache.has(chat.id) && vouchCh.messages.cache.has(db.vouch.messageId), 'normal chat and the panel stay');
  // a restart doesn't leave anything behind: what was still showing is removed when the bot starts
  const leftover = fakeMessage({ author: client.user, channel: vouchCh, content: '' });
  db.vouch.expiring.push({ channelId: vouchCh.id, messageId: leftover.id, at: Date.now() - 1000 });
  await vouch.ready(client);
  assert.ok(!vouchCh.messages.cache.has(leftover.id) && db.vouch.expiring.length === 0, 'cleaned up on startup');

  // /help lists /vouch only for the people who can use it
  const helpFor = async (who) => {
    const h = fakeInteraction({ user: who.user, member: who });
    await general.onCommand.help(h, client);
    return textOf(body(h.replies[0]));
  };
  assert.ok((await helpFor(voucher)).includes('`/vouch`'), 'vouchers see /vouch in /help');
  assert.ok(!(await helpFor(nobody)).includes('`/vouch`'), 'everyone else doesn\'t');

  // the panel's Female Verification button opens that ticket's form
  const fem = fakeInteraction({ user: chatter().user });
  await tickets.onComponent.ticket(fem, client, ['new', 'female']);
  assert.equal(fem.modals[0].toJSON().custom_id, 'ticketform:female:');

  // the vouch channel can be changed in the settings: the panel moves there, and /vouch with it
  const newCh = fakeChannel(undefined, 'vouches');
  const oldPanel = db.vouch.messageId;
  const move = fakeInteraction({ user: a.user, values: [newCh.id] });
  await vouch.onComponent.vouch(move, client, ['channel']);
  assert.equal(db.vouch.channelId, newCh.id);
  assert.ok(textOf(check(newCh.sent[0], 'panel in the new channel')).includes('Get vouched'));
  assert.ok(!vouchCh.messages.cache.has(oldPanel), 'the old panel is removed');
  assert.ok(textOf(check(move.edits[0], 'vouch channel saved')).includes(`now in <#${newCh.id}>`));
  i = await use(voucher, chatter());
  assert.ok(said(i).includes(`<#${newCh.id}>`), '/vouch moved with it');
  const notAdmin2 = fakeInteraction({ user: chatter().user, values: [vouchCh.id] });
  await vouch.onComponent.vouch(notAdmin2, client, ['channel']);
  assert.equal(db.vouch.channelId, newCh.id, 'only Manage Server moves it');
  await vouch.onComponent.vouch(fakeInteraction({ user: a.user, values: [vouchCh.id] }), client, ['channel']);
  assert.equal(db.vouch.channelId, vouchCh.id);
  assert.equal(newCh.messages.cache.size, 0, 'moved back: the panel left the other channel');

  // turned off: /vouch says so, typed vouches are ignored and the Apply button is gone
  await vouch.onCommand['setup.vouch'](fakeInteraction({ user: a.user, options: { enabled: false } }), client);
  i = await use(voucher, chatter());
  assert.ok(said(i).includes('Vouching is off'));
  sent = vouchCh.sent.length;
  await post(voucher, `vouch <@${chatter().id}>`);
  assert.equal(vouchCh.sent.length, sent, 'typed vouches are ignored while it\'s off');
  assert.ok(!JSON.stringify(vouchCh.edits.at(-1)).includes('vouch:apply'), 'no Apply button while it\'s off');
  const closed = fakeInteraction({ user: chatter().user });
  await vouch.onComponent.vouch(closed, client, ['apply']);
  assert.ok(textOf(body(closed.replies[0])).includes('closed'));
  // /setup vouch with no options turns it back on and updates the panel where it is
  const sentBefore = vouchCh.sent.length;
  const reopen = fakeInteraction({ user: a.user, options: {} });
  await vouch.onCommand['setup.vouch'](reopen, client);
  assert.equal(db.vouch.enabled, true);
  assert.equal(vouchCh.sent.length, sentBefore, 'no second panel');
  assert.ok(textOf(check(reopen.edits[0], 'settings')).includes('Saved. The panel'));
  assert.ok(JSON.stringify(vouchCh.edits.at(-1)).includes('vouch:apply'));
});

await test('whitelist applications: Apply, staff approve or reject, a wait after a rejection, a vouch closes it', async () => {
  const a = admin();
  const vouchCh = channels.get(db.vouch.channelId);
  const reviewCh = channels.get(db.vouch.reviewChannelId);
  const roleId = db.vouch.roleId;
  const applicant = chatter();

  // the form: the 5 standard questions
  const open = fakeInteraction({ user: applicant.user });
  await vouch.onComponent.vouch(open, client, ['apply']);
  const form = open.modals[0].toJSON();
  assert.equal(form.custom_id, 'vouch:applysend');
  assert.equal(form.components.length, 5);
  assert.ok(JSON.stringify(form).includes('How old are you?') && JSON.stringify(form).includes('What do RDM, VDM and metagaming mean?'));

  // sent: a card for staff with the answers, their account, FiveM history, Approve / Reject
  const answers = {
    q0: '19', q1: 'TikTok', q2: 'Two years on serious RP servers', q3: 'Marcus Bell, a mechanic from Grove Street',
    q4: 'RDM is killing without RP, VDM is using a car as a weapon, metagaming is using outside info in game',
  };
  const before = hooks.hits.length;
  const send = fakeInteraction({ user: applicant.user, fields: answers });
  await vouch.onComponent.vouch(send, client, ['applysend']);
  assert.ok(textOf(check(send.edits[0], 'application sent')).includes('Application sent'));
  const id = db.vouch.appCounter;
  const card = check(reviewCh.sent.at(-1), 'application card');
  const ct = textOf(card);
  assert.ok(ct.includes(`Whitelist Application #${id}`) && ct.includes(`<@${applicant.id}>`) && ct.includes('**How old are you?**') && ct.includes('Marcus Bell'));
  assert.ok(ct.includes('Never seen on the FiveM server') && ct.includes('First application'));
  assert.ok(JSON.stringify(card).includes(`vouch:approve:${id}`) && JSON.stringify(card).includes(`vouch:reject:${id}`));
  const [sentLog] = await hitsAfter(before, 1);
  assert.ok(sentLog.text.includes(`Application #${id} • Sent`) && sentLog.text.includes('Marcus Bell'));

  // one open application at a time
  const again = fakeInteraction({ user: applicant.user });
  await vouch.onComponent.vouch(again, client, ['apply']);
  assert.equal(again.modals.length, 0);
  assert.ok(textOf(body(again.replies[0])).includes('in review'));

  // only staff can answer it
  const sneaky = fakeInteraction({ user: chatter().user });
  await vouch.onComponent.vouch(sneaky, client, ['approve', String(id)]);
  assert.ok(textOf(body(sneaky.replies[0])).includes('Staff only'));
  assert.ok(!applicant.roles.cache.has(roleId));

  // approved: the role, a DM with the Connect button, the card says who
  const approve = fakeInteraction({ user: a.user });
  await vouch.onComponent.vouch(approve, client, ['approve', String(id)]);
  assert.ok(applicant.roles.cache.has(roleId), 'approved: the whitelist role');
  const done = check(approve.edits[0], 'approved card');
  assert.ok(textOf(done).includes(`Approved** by <@${a.id}>`) && !JSON.stringify(done).includes('vouch:approve'), 'no buttons once it\'s answered');
  assert.equal(dms.at(-1).to, applicant.id);
  assert.ok(textOf(check(dms.at(-1).payload, 'approved DM')).includes('application was approved'));
  assert.ok(JSON.stringify(dms.at(-1).payload).includes('https://cfx.re/join/abc123'));
  const already = fakeInteraction({ user: applicant.user });
  await vouch.onComponent.vouch(already, client, ['apply']);
  assert.ok(textOf(body(already.replies[0])).includes('already whitelisted'));

  // rejected with a reason: no role, a DM with the reason and when they can apply again; until then, "not yet"
  const second = chatter();
  await vouch.onComponent.vouch(fakeInteraction({ user: second.user, fields: answers }), client, ['applysend']);
  const id2 = db.vouch.appCounter;
  const rej = fakeInteraction({ user: a.user });
  await vouch.onComponent.vouch(rej, client, ['reject', String(id2)]);
  assert.equal(rej.modals[0].toJSON().custom_id, `vouch:rejectsave:${id2}`, 'Reject asks for a reason');
  const rejSave = fakeInteraction({ user: a.user, fields: { reason: 'Answers too short' } });
  await vouch.onComponent.vouch(rejSave, client, ['rejectsave', String(id2)]);
  assert.equal(db.vouch.apps[id2].status, 'rejected');
  assert.ok(!second.roles.cache.has(roleId));
  assert.ok(textOf(check(rejSave.edits[0], 'rejected card')).includes('Answers too short'));
  assert.equal(dms.at(-1).to, second.id);
  const rejDm = textOf(check(dms.at(-1).payload, 'rejected DM'));
  for (const part of ['wasn\'t approved', 'Answers too short', 'apply again <t:', 'vouch from one of the approved roles', 'Female Verification', 'datrenches.tebex.io']) {
    assert.ok(rejDm.includes(part), part);
  }
  const tooSoon = fakeInteraction({ user: second.user });
  await vouch.onComponent.vouch(tooSoon, client, ['apply']);
  assert.equal(tooSoon.modals.length, 0);
  assert.ok(textOf(body(tooSoon.replies[0])).includes('apply again <t:'));
  const pressedAgain = fakeInteraction({ user: a.user });
  await vouch.onComponent.vouch(pressedAgain, client, ['approve', String(id2)]);
  assert.ok(!second.roles.cache.has(roleId), 'an answered application can\'t be pressed again');

  // with "No wait" picked they can apply again right away, and staff see it's their second try
  const wait = fakeInteraction({ user: a.user, values: ['0'] });
  await vouch.onComponent.vouch(wait, client, ['wait']);
  assert.equal(db.vouch.cooldownHours, 0);
  assert.ok(textOf(check(wait.updates[0], 'wait saved')).includes('right away'));
  const retry = fakeInteraction({ user: second.user });
  await vouch.onComponent.vouch(retry, client, ['apply']);
  assert.equal(retry.modals.length, 1);
  await vouch.onComponent.vouch(fakeInteraction({ user: second.user, fields: answers }), client, ['applysend']);
  const id3 = db.vouch.appCounter;
  const reviewMsgId = db.vouch.apps[id3].reviewMessageId;
  assert.ok(textOf(body(reviewCh.sent.at(-1))).includes('Applied 1 time before (1 rejected)'));

  // a vouch for someone who applied: whitelisted, and their application is closed
  const voucher = chatter({ roles: [guild.roles.cache.get(db.vouch.voucherRoleIds[0])] });
  const vi = fakeInteraction({ user: voucher.user, member: voucher, channel: vouchCh, options: { user: second.user } });
  await vouch.onCommand.vouch(vi, client);
  assert.ok(second.roles.cache.has(roleId) && textOf(body(vi.edits.at(-1))).includes('is whitelisted'));
  assert.equal(db.vouch.apps[id3].status, 'approved');
  const closedPayload = reviewCh.messages.cache.get(reviewMsgId).payload;
  const closedCard = textOf(check(closedPayload, 'application closed by the vouch'));
  assert.ok(closedCard.includes('Whitelisted by a vouch') && closedCard.includes(`<@${voucher.id}>`) && !JSON.stringify(closedPayload).includes('vouch:approve'));

  // staff change the questions: the form and the panel follow
  const q = fakeInteraction({ user: a.user });
  await vouch.onComponent.vouch(q, client, ['questions']);
  const qf = q.modals[0].toJSON();
  assert.equal(qf.custom_id, 'vouch:qsave');
  assert.ok(JSON.stringify(qf).includes('How did you find our server?'), 'filled in with the questions you have now');
  const qs = fakeInteraction({ user: a.user, fields: { q0: 'How old are you?', q1: 'Your Steam name', q2: '', q3: 'Why do you want to join?', q4: '' } });
  await vouch.onComponent.vouch(qs, client, ['qsave']);
  assert.deepEqual(db.vouch.questions.map((x) => x.label), ['How old are you?', 'Your Steam name', 'Why do you want to join?']);
  assert.equal(db.vouch.questions[0].short, true, 'an unchanged question keeps its settings');
  check(qs.updates[0], 'questions saved');
  assert.ok(textOf(body(vouchCh.edits.at(-1))).includes('answer 3 quick questions'), 'the panel says how many');
  const pv = fakeInteraction({ user: a.user });
  await vouch.onComponent.vouch(pv, client, ['preview']);
  const pf = pv.modals[0].toJSON();
  assert.equal(pf.custom_id, 'vouch:previewsend');
  assert.equal(pf.components.length, 3);
  const sentCount = reviewCh.sent.length;
  const pvs = fakeInteraction({ user: a.user, fields: { q0: '22', q1: 'steamguy', q2: 'My friends play here' } });
  await vouch.onComponent.vouch(pvs, client, ['previewsend']);
  const preview = textOf(check(pvs.replies[0], 'preview'));
  assert.ok(preview.includes('Nothing was sent') && preview.includes('**Your Steam name**') && preview.includes('steamguy'));
  assert.equal(reviewCh.sent.length, sentCount, 'a preview doesn\'t go to staff');

  // the applications channel can be changed (with a warning when everyone can read it) or cleared
  const other = fakeChannel(undefined, 'apps');
  const rc = fakeInteraction({ user: a.user, values: [other.id] });
  await vouch.onComponent.vouch(rc, client, ['review']);
  assert.equal(db.vouch.reviewChannelId, other.id);
  assert.ok(textOf(body(rc.updates[0])).includes('Everyone can see'));
  const off = fakeInteraction({ user: a.user, values: [] });
  await vouch.onComponent.vouch(off, client, ['review']);
  assert.equal(db.vouch.reviewChannelId, null);
  assert.ok(!JSON.stringify(vouchCh.edits.at(-1)).includes('vouch:apply'), 'no applications: no Apply button');
  Object.assign(db.vouch, { reviewChannelId: reviewCh.id, cooldownHours: 24, questions: null });
});

await test('reaction roles: panel, react to get a role, unreact to drop it, unique mode, refuses staff roles', async () => {
  const ch = fakeChannel(undefined, 'roles');
  const a = admin();
  await reactionRoles.onCommand['reactionroles.create'](fakeInteraction({ user: a.user, channel: ch, options: { title: 'Pick your roles', description: 'Get pinged for what you care about' } }), client);
  const panelId = [...ch.messages.cache.keys()].at(-1);
  const gamer = fakeRole(snow(), 'Gamer', [], 3);
  const cars = fakeRole(snow(), 'Cars', [], 3);
  const add1 = fakeInteraction({ user: a.user, channel: ch, options: { role: gamer, emoji: '🎮', label: 'Game nights' } });
  await reactionRoles.onCommand['reactionroles.add'](add1, client);
  assert.ok(textOf(check(add1.edits[0], 'add reply')).includes('Reaction role added'));
  await reactionRoles.onCommand['reactionroles.add'](fakeInteraction({ user: a.user, channel: ch, options: { role: cars, emoji: '🚗' } }), client);
  const panel = ch.messages.cache.get(panelId);
  assert.deepEqual(panel.reacted, ['🎮', '🚗'], 'the bot adds the reactions');
  const pt = textOf(check(panel.payload, 'panel'));
  assert.ok(pt.includes('## ') && pt.includes('Pick your roles') && pt.includes('Get pinged for what you care about'));
  assert.ok(pt.includes(`### 🎮 <@&${gamer.id}>\n-# Game nights`) && pt.includes(`### 🚗 <@&${cars.id}>`), 'each role on its own big line, its note underneath');
  assert.ok(pt.includes('Click it again to remove it'));

  // /reactionroles edit: new title + mode, the roles stay; a panel without a title gets a good default
  const edit = fakeInteraction({ user: a.user, channel: ch, options: { title: 'Notification Roles', mode: 'add' } });
  await reactionRoles.onCommand['reactionroles.edit'](edit, client);
  assert.ok(textOf(check(edit.edits[0], 'edit reply')).includes('Panel updated'));
  const edited = textOf(body(panel.payload));
  assert.ok(edited.includes('Notification Roles') && edited.includes('You keep it even if you remove your reaction') && edited.includes(`<@&${gamer.id}>`));
  db.reactionRoles[panelId].mode = 'normal';
  const plain = textOf(check(ui.v2(reactionRoles.panelCard({ title: null, roles: [] })), 'empty panel'));
  assert.ok(plain.includes('Pick Your Roles') && plain.includes('No roles yet'));

  const m = chatter();
  const reaction = (msg, name) => ({ message: { id: msg.id, guild, reactions: msg.reactions }, emoji: { id: null, name }, users: { remove: async () => {} } });
  await emit(Events.MessageReactionAdd, reaction(panel, '🎮'), m.user);
  assert.ok(m.roles.cache.has(gamer.id), 'react = get the role');
  await emit(Events.MessageReactionRemove, reaction(panel, '🎮'), m.user);
  assert.ok(!m.roles.cache.has(gamer.id), 'unreact = lose it');
  await emit(Events.MessageReactionAdd, reaction(panel, '🎮'), { ...m.user, bot: true });
  assert.ok(!m.roles.cache.has(gamer.id), 'bots are ignored');

  const staffRole = fakeRole(snow(), 'Mods', [PermissionFlagsBits.BanMembers], 3);
  const bad = fakeInteraction({ user: a.user, channel: ch, options: { role: staffRole, emoji: '🛡️' } });
  await reactionRoles.onCommand['reactionroles.add'](bad, client);
  assert.ok(textOf(body(bad.replies[0])).includes('staff permissions'));
  const high = fakeRole(snow(), 'Owner Friends', [], 60);
  const tooHigh = fakeInteraction({ user: a.user, channel: ch, options: { role: high, emoji: '⭐' } });
  await reactionRoles.onCommand['reactionroles.add'](tooHigh, client);
  assert.ok(textOf(body(tooHigh.replies[0])).includes('below your own highest role'));
  const dup = fakeInteraction({ user: a.user, channel: ch, options: { role: fakeRole(snow(), 'Other', [], 3), emoji: '🎮' } });
  await reactionRoles.onCommand['reactionroles.add'](dup, client);
  assert.ok(textOf(body(dup.edits[0])).includes('already used'));
  const notEmoji = fakeInteraction({ user: a.user, channel: ch, options: { role: gamer, emoji: 'hello' } });
  await reactionRoles.onCommand['reactionroles.add'](notEmoji, client);
  assert.ok(textOf(body(notEmoji.replies[0])).includes('isn\'t one emoji'));

  // any message (by link) in "only one at a time" mode
  const teams = fakeMessage({ author: a.user, channel: ch, content: 'Pick ONE team' });
  const red = fakeRole(snow(), 'Red', [], 2);
  const blue = fakeRole(snow(), 'Blue', [], 2);
  for (const [role, emoji] of [[red, '🔴'], [blue, '🔵']]) {
    await reactionRoles.onCommand['reactionroles.add'](fakeInteraction({ user: a.user, channel: ch, options: { role, emoji, message: teams.url } }), client);
  }
  assert.deepEqual(teams.reacted, ['🔴', '🔵']);
  db.reactionRoles[teams.id].mode = 'unique';
  await emit(Events.MessageReactionAdd, reaction(teams, '🔴'), m.user);
  await emit(Events.MessageReactionAdd, reaction(teams, '🔵'), m.user);
  assert.ok(m.roles.cache.has(blue.id) && !m.roles.cache.has(red.id), 'unique: only one of the roles');

  const rm = fakeInteraction({ user: a.user, channel: ch, options: { role: cars } });
  await reactionRoles.onCommand['reactionroles.remove'](rm, client);
  assert.ok(textOf(body(rm.edits[0])).includes('Reaction role removed'));
  assert.ok(!db.reactionRoles[panelId].roles.some((r) => r.roleId === cars.id));
  const list = fakeInteraction({ user: a.user, channel: ch });
  await reactionRoles.onCommand['reactionroles.list'](list, client);
  assert.ok(textOf(check(list.replies[0], 'list')).includes('Notification Roles'));
  const editsBefore = ch.edits.length;
  await reactionRoles.ready(client); // restart: posted panels are redrawn in the current layout
  assert.equal(ch.edits.length, editsBefore + 1);
  await emit(Events.MessageDelete, { id: teams.id, channelId: ch.id });
  assert.ok(!db.reactionRoles[teams.id], 'a deleted message is forgotten');
});

await test('banner: the Da Trenches banner tops the tickets, rules, verify, reaction roles, welcome, giveaway, Server Live and status cards', async () => {
  const firstGallery = (payload) => {
    const b = body(payload);
    const top = b.components[0].components[0];
    return top.type === 12 ? top.items[0].media.url : null;
  };
  const live = await import('../src/live.js');
  const cards = {
    tickets: ui.v2(tickets.ticketPanel()),
    rules: ui.v2(rules.rulesCards()[0]),
    verify: ui.v2(verification.panel()),
    'reaction roles': ui.v2(reactionRoles.panelCard({ title: 'Roles', roles: [] })),
    welcome: ui.v2(welcome.welcomeCard(chatter())),
    'welcome DM': ui.v2(welcome.welcomeDm(chatter())),
    giveaway: ui.v2(giveaways.giveawayCard({ prize: 'Car', winners: 1, endsAt: Date.now() + 60_000, hostId: '1', entries: [], winnerIds: [] })),
    'Server Live': ui.v2(live.liveCard()),
  };
  for (const [name, payload] of Object.entries(cards)) {
    check(payload, `${name} card`);
    assert.equal(firstGallery(payload), 'attachment://banner.webp', `${name}: banner at the top`);
    assert.deepEqual(payload.files.map((f) => f.name), ['banner.webp'], `${name}: the banner file is sent with it`);
  }
  // the status panel shows it at the bottom (txAdmin style)
  const st = check(ui.v2(status.statusCard()), 'status card');
  assert.ok(JSON.stringify(st).includes('attachment://banner.webp'));
  // a panel can go without
  const plain = ui.v2(reactionRoles.panelCard({ title: 'Roles', roles: [], banner: false }));
  assert.equal(firstGallery(plain), null);
  assert.equal(plain.files, undefined);
  // the processed banner: transparent background, small enough to send with every welcome
  const file = fs.readFileSync(path.join(TMP, 'assets', 'banner.webp'));
  assert.equal(file.subarray(8, 12).toString('latin1'), 'WEBP');
  assert.ok(file.length < 400 * 1024, `banner is ${file.length} bytes`);
});

await test('restarts: every warning posts a fresh countdown (the one before removed) → restarting now → back up; /server restart counts down the same way', async () => {
  db.restarts.current = null; // (the bridge test's txAdmin events started one)
  const ch = fakeChannel(undefined, 'restarts');
  const pings = fakeRole(snow(), 'Restart Pings', [], 1);
  const a = admin();
  const s = fakeInteraction({ user: a.user, options: { channel: ch, ping_role: pings } });
  await restart.onCommand['setup.restarts'](s, client);
  assert.ok(textOf(check(s.replies[0], 'setup restarts')).includes('fresh countdown'));
  const sendEvents = async (events) => {
    await fetch(`http://127.0.0.1:${bridgePort}/fivem`, { method: 'POST', body: JSON.stringify({ secret: SECRET, events }) });
    await sleep(150);
    await restart.settled();
  };
  const tx = (event, data) => ({ type: 'tx', data: { event, data } });
  const goDownAndUp = async () => {
    fx.online = false;
    await statusPoll();
    fx.online = true;
    await statusPoll();
    await restart.settled();
  };
  const latest = (label) => check(ch.sent.at(-1), label);
  const showing = () => [...ch.messages.cache.keys()];

  // txAdmin's warnings: a new countdown at every warning, the one before removed; the role is pinged once
  await sendEvents([tx('scheduledRestart', { secondsRemaining: 600 })]);
  assert.equal(ch.sent.length, 1);
  const first = latest('restart countdown');
  assert.ok(textOf(first).includes('Server Restart') && textOf(first).includes(`<@&${pings.id}>`));
  assert.deepEqual(first.allowed_mentions, { roles: [pings.id] });
  await sendEvents([tx('scheduledRestart', { secondsRemaining: 300 })]);
  assert.equal(ch.sent.length, 2, 'the next warning is a new message');
  const second = latest('next warning');
  assert.ok(textOf(second).includes('Server Restart') && !textOf(second).includes(`<@&${pings.id}>`), 'pinged only once');
  assert.deepEqual(second.allowed_mentions, { roles: [] });
  assert.deepEqual(showing(), [ch.lastMessageId], 'the countdown before it is removed');
  await sendEvents([tx('serverShuttingDown', { author: 'txAdmin', delay: 5000, message: 'Scheduled restart' })]);
  assert.ok(textOf(latest('restarting now')).includes('Restarting now'));
  assert.deepEqual(showing(), [ch.lastMessageId]);
  await goDownAndUp();
  const done = latest('back up');
  assert.ok(textOf(done).includes('The city is back up!') && JSON.stringify(done).includes('https://cfx.re/join/abc123'));
  assert.equal(db.restarts.current, null);
  assert.deepEqual(showing(), [ch.lastMessageId], 'only "back up" is left');
  const backUp = ch.lastMessageId;

  // /server restart: the FiveM server gets the countdown, Discord gets a new one and the last restart's card goes
  const cmdsBefore = fx.cmds.length;
  const r = fakeInteraction({ user: a.user, options: { minutes: 2, reason: 'New cars' } });
  await restart.onCommand['server.restart'](r, client);
  await restart.settled();
  const cmd = fx.cmds.slice(cmdsBefore).find((x) => x.action === 'restart');
  assert.ok(cmd && cmd.seconds === 120 && cmd.reason === 'New cars' && cmd.secret === SECRET);
  assert.ok(textOf(check(r.edits[0], '/server restart reply')).includes('Restart on its way'));
  const own = latest('/server restart countdown');
  assert.ok(textOf(own).includes('New cars') && textOf(own).includes('Restart requested by'));
  assert.ok(!ch.messages.cache.has(backUp), 'the last restart\'s card is removed when the next one starts');
  assert.deepEqual(showing(), [ch.lastMessageId]);
  // the resource warns in-game at whole minutes without telling the bot, so the bot counts down at the same marks
  // (picked up again after a bot restart)
  const sentBefore = ch.sent.length;
  db.restarts.current.at = Date.now() + 61_500;
  await restart.ready(client);
  await waitFor(() => ch.sent.length > sentBefore, 4000);
  await restart.settled();
  assert.equal(ch.sent.length, sentBefore + 1, 'the 1-minute mark posts a fresh countdown');
  assert.ok(textOf(latest('1-minute mark')).includes('Server Restart'));
  assert.deepEqual(showing(), [ch.lastMessageId]);
  // the resource says "restarting" at 0, then the server comes back
  await sendEvents([{ type: 'restarting', data: { by: 'Admin', reason: 'New cars', players: 3 } }]);
  assert.ok(textOf(latest('restarting (/server restart)')).includes('Restarting now'));
  await goDownAndUp();
  assert.ok(textOf(latest('back up (/server restart)')).includes('back up'));
  assert.deepEqual(showing(), [ch.lastMessageId]);

  // /server cancel-restart
  await restart.onCommand['server.restart'](fakeInteraction({ user: a.user, options: { minutes: 10 } }), client);
  const c = fakeInteraction({ user: a.user });
  await restart.onCommand['server.cancel-restart'](c, client);
  await restart.settled();
  assert.ok(fx.cmds.some((x) => x.action === 'restartCancel'));
  assert.ok(textOf(body(c.edits[0])).includes('Restart cancelled'));
  assert.ok(textOf(latest('cancelled')).includes('Restart cancelled'));
  assert.deepEqual(showing(), [ch.lastMessageId]);
});

await test('restarts: if the restart channel was deleted, restarts are announced in the status panel\'s channel instead', async () => {
  const statusCh = channels.get(db.status.channelId);
  assert.ok(statusCh, 'the status panel\'s channel (from the status test)');
  const keep = db.restarts.channelId;
  const tx = (event, data) => ({ type: 'tx', data: { event, data } });
  const sendEvents = async (events) => {
    await fetch(`http://127.0.0.1:${bridgePort}/fivem`, { method: 'POST', body: JSON.stringify({ secret: SECRET, events }) });
    await sleep(150);
    await restart.settled();
  };
  // deleted while the bot was off: noticed when it starts
  db.restarts.channelId = snow();
  await restart.ready(client);
  assert.equal(db.restarts.channelId, null, 'the deleted channel is forgotten');
  // deleted later: the next announcement notices, and goes to the status panel's channel
  db.restarts.current = null;
  db.restarts.channelId = snow();
  const sentBefore = statusCh.sent.length;
  await sendEvents([tx('scheduledRestart', { secondsRemaining: 600 })]);
  assert.equal(db.restarts.channelId, null);
  assert.ok(statusCh.sent.slice(sentBefore).some((m) => textOf(body(m)).includes('Server Restart')), 'announced in the status channel');
  assert.equal(db.restarts.current.channelId, statusCh.id, 'the rest of this restart is posted there too');
  await sendEvents([tx('scheduledRestartSkipped', { secondsRemaining: 600, author: 'Admin' })]);
  assert.equal(db.restarts.current, null);
  db.restarts.channelId = keep;
});

// ── 12. Staff bot ─────────────────────────────────────────────
const asStaff = (fn) => emojis.withEmojiSet('logs', fn); // how the real router runs staff-bot interactions
let staffAdmin;

await test('staff bot /logs setup: create every channel, staff role, pick a channel, turn one off', async () => {
  staffAdmin = fakeMember(fakeUser(), { perms: [PermissionFlagsBits.Administrator], g: staffGuild });
  const si = (opts) => fakeInteraction({ user: staffAdmin.user, g: staffGuild, c: staffClient, ...opts });
  for (const key of Object.keys(db.logs)) delete db.logs[key]; // start clean: everything goes through the staff bot now

  const open = si();
  await asStaff(() => logs.onCommand['logs.setup'](open, staffClient));
  const panelBody = check(open.replies[0], 'setup panel');
  assert.ok(open.replies[0].flags & MessageFlags.Ephemeral);
  assert.ok(!JSON.stringify(panelBody).includes('<:p_sliders:8'), 'staff panel uses the staff bot\'s emojis');
  assert.ok(textOf(panelBody).includes(`0/${LOG_COUNT} log types connected`));

  const create = si();
  await asStaff(() => logs.onComponent.logsetup(create, staffClient, ['create']));
  const after = check(create.edits[0], 'panel after create');
  assert.ok(textOf(after).includes(`Created **${LOG_COUNT}** log channels`));
  assert.equal(Object.keys(logs.LOG_TYPES).filter((k) => staffChannels.has(db.logs[k]?.channelId)).length, LOG_COUNT);
  assert.equal(Object.keys(db.logSetup.categories).length, 17, 'Member, Message, Voice, Moderation, Discord Server, Ticket, Community, Faction, Player, Economy, Combat, Weapon, Anticheat, FiveM Server, txAdmin, Luxu Admin and Reaper AC Logs');
  const gangLog = staffChannels.get(db.logs.faction_gangs.channelId);
  assert.equal(gangLog.name, '🏴》gangs');
  assert.equal(staffChannels.get(gangLog.parentId).name, '「🔒」Faction Logs', 'the faction bot\'s logs have their own category');
  assert.equal(Object.values(logs.LOG_TYPES).filter((t) => t.group === 'faction').length, 9);
  const parentName = (key) => staffChannels.get(staffChannels.get(db.logs[key].channelId).parentId).name;
  const inCategory = (keys, name) => assert.deepEqual(keys.map(parentName), Array(keys.length).fill(name), name);
  inCategory(['members', 'member_leaves', 'member_roles', 'member_names', 'boosts', 'verification'], '「🔒」Member Logs');
  inCategory(['messages', 'message_edits', 'message_bulk', 'ghost_pings'], '「🔒」Message Logs');
  inCategory(['voice', 'voice_moves', 'voice_mod', 'voice_streams'], '「🔒」Voice Logs');
  inCategory(['mod_bans', 'mod_kicks', 'mod_timeouts', 'mod_warns', 'moderation', 'automod', 'honeypot'], '「🔒」Moderation Logs');
  inCategory(['server', 'server_channels', 'server_roles', 'server_invites', 'server_emojis', 'server_threads', 'server_webhooks', 'bot_settings'], '「🔒」Discord Server Logs');
  inCategory(['tickets', 'dev_tickets', 'feedback'], '「🔒」Ticket Logs');
  inCategory(['vouches', 'giveaways', 'changelogs'], '「🔒」Community Logs');
  inCategory(['fivem_reports', 'fivem_connecting', 'fivem_joins', 'fivem_first_joins', 'fivem_leaves', 'fivem_chat', 'fivem_commands', 'fivem_vehicles'], '「🔒」Player Logs');
  inCategory(['fivem_economy', 'fivem_items', 'fivem_characters', 'fivem_jobs'], '「🔒」Economy Logs');
  inCategory(['fivem_kills', 'fivem_deaths', 'fivem_damage', 'fivem_explosions'], '「🔒」Combat Logs');
  inCategory(['fivem_shooting', 'fivem_weapons_drawn', 'fivem_guns'], '「🔒」Weapon Logs');
  inCategory(['fivem_anticheat', 'fivem_cheat_checks', 'fivem_flags', 'fivem_money_flags', 'fivem_combat_logging', 'fivem_ban_evasion', 'fivem_screenshots', 'fivem_clips'], '「🔒」Anticheat Logs');
  inCategory(['fivem_server', 'fivem_resources', 'fivem_staff', 'fivem_custom'], '「🔒」FiveM Server Logs');
  assert.equal(staffChannels.get(db.logs.fivem_flags.channelId).name, '🚩》unusual-activity', 'unusual-activity flags have their own channel');
  assert.equal(staffChannels.get(db.logs.fivem_clips.channelId).name, '🎥》screen-clips', 'clips have their own channel');
  assert.equal(staffChannels.get(db.logs.ghost_pings.channelId).name, '👻》ghost-pings');
  for (const id of Object.values(db.logSetup.categories)) {
    assert.ok([...staffChannels.values()].filter((c) => c.parentId === id).length <= 50, 'Discord allows 50 channels in a category');
  }
  const reaperDet = staffChannels.get(db.logs.reaper_detections.channelId);
  assert.equal(reaperDet.name, '🚨》reaper-detections');
  assert.equal(staffChannels.get(reaperDet.parentId).name, '「🔒」Reaper AC Logs', 'Reaper has its own category');
  assert.equal(Object.values(logs.LOG_TYPES).filter((t) => t.group === 'reaper').length, 6);
  const luxuBans = staffChannels.get(db.logs.luxu_bans.channelId);
  assert.equal(luxuBans.name, '🔨》luxu-bans');
  assert.equal(staffChannels.get(luxuBans.parentId).name, '「🔒」Luxu Admin Logs', 'Luxu Admin has its own category');
  assert.equal(Object.values(logs.LOG_TYPES).filter((t) => t.group === 'luxu').length, 7);
  const fivemChannel = staffChannels.get(db.logs.fivem_deaths.channelId);
  assert.equal(fivemChannel.name, '💀》deaths');
  assert.equal(staffChannels.get(db.logs.fivem_damage.channelId).name, '🩸》damage', 'JD-style channels: one per kind of event');
  assert.equal(staffChannels.get(fivemChannel.parentId).name, '「🔒」Combat Logs');
  const txBans = staffChannels.get(db.logs.tx_bans.channelId);
  assert.equal(txBans.name, '🔨》tx-bans');
  assert.equal(staffChannels.get(txBans.parentId).name, '「🔒」txAdmin Logs', 'every txAdmin log has its own category');
  assert.equal(Object.values(logs.LOG_TYPES).filter((t) => t.group === 'txadmin').length, 15);
  const panelAfter = JSON.stringify(after);
  assert.ok(panelAfter.includes('"custom_id":"logsetup:group"') && !panelAfter.includes('logsetup:type:'), 'one menu with every category; its log types once one is picked');
  assert.ok(textOf(after).includes('**「🔒」txAdmin Logs**: all 15 log types'), 'the panel sums up each category');
  assert.ok(['**「🔒」Player Logs**: all 8 log types', '**「🔒」Combat Logs**: all 4 log types', '**「🔒」FiveM Server Logs**: all 4 log types', '**「🔒」Anticheat Logs**: all 8 log types']
    .every((line) => textOf(after).includes(line)), 'the FiveM section lists its categories');
  assert.ok(fivemChannel.createdWith.some((o) => o.id === STAFF_GUILD && o.deny?.length), 'hidden from @everyone');
  await waitFor(() => Object.keys(logs.LOG_TYPES).every((k) => staffChannels.get(db.logs[k].channelId).sent.length >= 1));
  for (const key of Object.keys(logs.LOG_TYPES)) check(staffChannels.get(db.logs[key].channelId).sent[0], `welcome log ${key}`);

  const staffRole = { id: snow(), name: 'Staff', toString: () => '<@&role>' };
  staffGuild.roles.cache.set(staffRole.id, staffRole);
  const role = si({ values: [staffRole.id] });
  await asStaff(() => logs.onComponent.logsetup(role, staffClient, ['role']));
  assert.equal(db.logSetup.staffRoleId, staffRole.id);
  assert.ok(fivemChannel.permissionOverwrites.edits.some(([target, perms]) => target === staffRole.id && perms.ViewChannel), 'staff role can see logs');

  // the verification role is refused (every verified member would see the logs)
  const verifyRole = si({ values: [db.verify.roleId] });
  await asStaff(() => logs.onComponent.logsetup(verifyRole, staffClient, ['role']));
  assert.ok(textOf(check(verifyRole.updates[0], 'verify role refused')).includes('regular members get from verification'));
  assert.equal(db.logSetup.staffRoleId, staffRole.id, 'staff role unchanged');

  // switching staff roles removes the old role's access
  const newStaff = { id: snow(), name: 'Head Staff', toString: () => '<@&role2>' };
  staffGuild.roles.cache.set(newStaff.id, newStaff);
  const swap = si({ values: [newStaff.id] });
  await asStaff(() => logs.onComponent.logsetup(swap, staffClient, ['role']));
  assert.equal(db.logSetup.staffRoleId, newStaff.id);
  assert.ok(fivemChannel.permissionOverwrites.deleted.includes(staffRole.id), 'previous staff role lost access');
  assert.ok(textOf(check(swap.edits[0], 'role swapped')).includes('no longer can'));

  // pick a category, then a log type in it, then its channel
  const groupPick = si({ values: ['combat'] });
  await asStaff(() => logs.onComponent.logsetup(groupPick, staffClient, ['group']));
  const groupPanel = JSON.stringify(check(groupPick.updates[0], 'category picked'));
  assert.ok(groupPanel.includes('logsetup:type:combat') && groupPanel.includes('"value":"fivem_kills"') && !groupPanel.includes('"value":"fivem_joins"'), 'picking a category lists its log types');
  const type = si({ values: ['fivem_deaths'] });
  await asStaff(() => logs.onComponent.logsetup(type, staffClient, ['type', 'combat']));
  assert.ok(JSON.stringify(check(type.updates[0], 'type picked')).includes('logsetup:channel:fivem_deaths'));
  const other = fakeChannel(undefined, 'custom-kills', ChannelType.GuildText, staffGuild);
  const pick = si({ values: [other.id] });
  await asStaff(() => logs.onComponent.logsetup(pick, staffClient, ['channel', 'fivem_deaths']));
  assert.equal(db.logs.fivem_deaths.channelId, other.id);
  const off = si();
  await asStaff(() => logs.onComponent.logsetup(off, staffClient, ['off', 'fivem_deaths']));
  assert.deepEqual(db.logs.fivem_deaths, { off: true });
  assert.equal(logs.logTarget('fivem_deaths'), null, 'a log type that is off goes nowhere');
  // a log type split off another one: off means off, it doesn't post in the other one's channel instead
  const checksChannel = db.logs.fivem_cheat_checks;
  const offChecks = si();
  await asStaff(() => logs.onComponent.logsetup(offChecks, staffClient, ['off', 'fivem_cheat_checks']));
  assert.ok(logs.logTarget('fivem_anticheat') && logs.logTarget('fivem_cheat_checks') === null);
  assert.ok(textOf(check(offChecks.updates[0], 'cheat checks off')).includes('**Cheat Checks** → *off*'));
  // while a split-off type has no channel yet, it posts in the one it came from (and the panel says so)
  delete db.logs.fivem_cheat_checks;
  assert.equal(logs.logTarget('fivem_cheat_checks'), db.logs.fivem_anticheat);
  const borrowed = si();
  await asStaff(() => logs.onComponent.logsetup(borrowed, staffClient, ['refresh']));
  assert.ok(textOf(check(borrowed.updates[0], 'borrowed channel')).includes('(with Anticheat until it has its own channel)'));
  db.logs.fivem_cheat_checks = checksChannel; // back in its own channel, for the tests below

  const nope = fakeInteraction({ user: fakeMember(fakeUser(), { g: staffGuild }).user, g: staffGuild, c: staffClient });
  await asStaff(() => logs.onComponent.logsetup(nope, staffClient, ['create']));
  assert.ok(textOf(body(nope.replies[0])).includes('Manage Server'), 'only staff with Manage Server can change it');
});

await test('staff bot posts every log itself, using its own copy of the emojis', async () => {
  const modCh = staffChannels.get(db.logs.mod_warns.channelId); // warnings have their own channel: ⚠️》discord-warnings
  const before = modCh.sent.length;
  const mod = admin();
  const target = chatter();
  const w = fakeInteraction({ user: mod.user, options: { user: target.user, reason: 'testing logs' } });
  await moderation.onCommand.warn(w, client); // a main-bot action...
  await waitFor(() => modCh.sent.length > before);
  const json = JSON.stringify(check(modCh.sent.at(-1), 'warning log in staff channel')); // ...logged by the staff bot
  assert.ok(json.includes('testing logs'));
  assert.ok(/<:p_\w+:7\d+>/.test(json) && !/<:p_\w+:8\d+>/.test(json), 'only the staff bot\'s emoji IDs are used');
});

await test('staff bot /lookup: name history, playtime, identifiers and txAdmin history', async () => {
  const i = fakeInteraction({ user: staffAdmin.user, g: staffGuild, c: staffClient, options: { player: 'tester' } });
  await asStaff(() => staffMod.onCommand.lookup(i, staffClient));
  const t = textOf(check(i.replies[0], 'lookup'));
  assert.ok(t.includes('Tester') && t.includes('1h 2m') && t.includes('License: `abc123`') && t.includes('steamcommunity.com/profiles/'));
  assert.ok(t.includes('Punishment history') && t.includes('1 ban') && t.includes('Cheating'));
  const byDiscord = fakeInteraction({ user: staffAdmin.user, g: staffGuild, c: staffClient, options: { player: '<@200000000000000001>' } });
  await asStaff(() => staffMod.onCommand.lookup(byDiscord, staffClient));
  assert.ok(textOf(body(byDiscord.replies[0])).includes('Tester'), 'search by Discord mention works');
  const none = fakeInteraction({ user: staffAdmin.user, g: staffGuild, c: staffClient, options: { player: 'nobody-here' } });
  await asStaff(() => staffMod.onCommand.lookup(none, staffClient));
  assert.ok(textOf(body(none.replies[0])).includes('No player found'));
  // the player box suggests players while you type; picking one finds them
  const ac = { options: { getFocused: () => 'test' }, respond: async (list) => { ac.list = list; } };
  await staffMod.onAutocomplete.lookup(ac);
  assert.ok(ac.list.length >= 1 && /^Tester — /.test(ac.list[0].name), 'Tester is suggested');
  const picked = fakeInteraction({ user: staffAdmin.user, g: staffGuild, c: staffClient, options: { player: ac.list[0].value } });
  await asStaff(() => staffMod.onCommand.lookup(picked, staffClient));
  assert.ok(textOf(body(picked.replies[0])).includes('License: `abc123`'), 'the suggestion leads to the right player');

  const help = fakeInteraction({ user: staffAdmin.user, g: staffGuild, c: staffClient });
  await asStaff(() => staffMod.onCommand.help(help, staffClient));
  const helpText = textOf(check(help.replies[0], 'staff help'));
  assert.ok(helpText.includes('FiveM server') && helpText.includes('`/fivem`') && helpText.includes('`/lookup`') && helpText.includes('`/logs`'));
  const page = fakeInteraction({ user: staffAdmin.user, g: staffGuild, c: staffClient, values: ['fivem'] });
  await asStaff(() => staffMod.onComponent.help(page, staffClient, ['pick']));
  const fivemPage = textOf(check(page.updates[0], 'staff help: fivem'));
  assert.ok(fivemPage.includes('`/fivem kick` — Kick a player from the game') && fivemPage.includes('start typing a player'));
  assert.ok(helpText.includes('Verification') && helpText.includes('`/setup`') && !helpText.includes('Other'), 'staff verification has its own help category');
  const verifyPage = fakeInteraction({ user: staffAdmin.user, g: staffGuild, c: staffClient, values: ['setup'] });
  await asStaff(() => staffMod.onComponent.help(verifyPage, staffClient, ['pick']));
  assert.ok(textOf(check(verifyPage.updates[0], 'staff help: verification')).includes('`/setup verify`'));
});

await test('staff bot: buttons under the logs — player history, screenshot and clip (Manage Server, same player only), user info; /logs flags', async () => {
  const si = (opts) => fakeInteraction({ user: staffAdmin.user, g: staffGuild, c: staffClient, ...opts });
  const lg = (i, args) => asStaff(() => logActions.onComponent.lg(i, staffClient, args));
  // a FiveM log posted by the staff bot in its channel keeps its buttons (only webhook posts lose them)
  const discordMember = chatter();
  discordMember.joinedTimestamp = Date.now() - 5 * 864e5;
  const bob = { id: 33, name: 'Bob', ping: 50, identifiers: ['license:bob33', `discord:${discordMember.id}`] };
  const joinsCh = staffChannels.get(db.logs.fivem_first_joins.channelId); // Bob is new: ✨》new-players
  const sentBefore = joinsCh.sent.length;
  // GUILD_ID is left empty on the live bots: the main bot's own server is used, so they're still found in the Discord
  const savedGuildId = config.guildId;
  config.guildId = null;
  try {
    assert.equal(mainGuild(client), guild, 'no GUILD_ID: the main bot\'s server');
    await sendBridge([{ type: 'playerJoined', data: { p: bob, playerCount: 2 } }]);
    await waitFor(() => joinsCh.sent.length > sentBefore);
  } finally {
    config.guildId = savedGuildId;
  }
  const joinLog = JSON.stringify(check(joinsCh.sent.at(-1), 'join log with buttons'));
  assert.ok(joinLog.includes('in the Discord since') && !joinLog.includes('not in the Discord'), 'join log: in the Discord since (without GUILD_ID)');
  const key = staffMod.recordKeyOf(bob.identifiers);
  assert.ok(joinLog.includes(`"custom_id":"lg:p:${key}"`) && joinLog.includes(`"custom_id":"lg:s:33:${key}"`) && joinLog.includes('Screenshot + clip'), 'Player history + Screenshot + clip buttons');
  assert.ok(!joinLog.includes(`"custom_id":"lg:c:33:${key}"`), 'no separate 15-second Clip button: Screenshot + clip does both');
  assert.ok(joinLog.includes(`"custom_id":"lg:m:33:${key}"`) && joinLog.includes('Clip 1 min'), 'and a Clip 1 min button');

  // Player history: their /lookup card, only for whoever pressed
  let i = si();
  await lg(i, ['p', key]);
  assert.ok(textOf(check(i.replies[0], 'player history')).includes('Bob') && i.replies[0].flags & MessageFlags.Ephemeral);
  i = si();
  await lg(i, ['p', 'license:nobody']);
  assert.ok(textOf(body(i.replies[0])).includes('No history saved'));

  // Screenshot + clip: needs Manage Server, and the server ID must still be the same player
  const nobody = fakeInteraction({ user: fakeMember(fakeUser(), { g: staffGuild }).user, g: staffGuild, c: staffClient });
  await lg(nobody, ['s', '7', '']);
  assert.ok(textOf(body(nobody.replies[0])).includes('Manage Server'));
  const savedPlayers = fx.players;
  fx.players = [{ id: 7, name: 'Tester', ping: 30 }]; // the mock server says ID 7 has license:abc
  i = si();
  await lg(i, ['s', '7', key]); // a button from Bob's log, but ID 7 is someone else now
  assert.ok(textOf(check(i.edits[0], 'screenshot + clip refused')).includes('belongs to **Tester** now, so nothing was taken'));
  i = si();
  await lg(i, ['s', '9', '']);
  assert.ok(textOf(body(i.edits[0])).includes('Nobody has server ID `9`'));
  // one press: Reaper's screenshot and a 15-second clip, asked for together and shown together
  const evidenceBefore = hooks.hits.length;
  i = si();
  const pressed = lg(i, ['s', '7', staffMod.recordKeyOf(['license:abc'])]);
  await waitFor(() => i.edits.length >= 1);
  const asking = textOf(check(i.edits[0], 'screenshot + clip: on their way'));
  assert.ok(asking.includes('**Reaper:** taking a screenshot') && asking.includes('**Clip:** recording 15 seconds'), asking);
  await pressed;
  const both = check(i.edits.at(-1), 'screenshot + clip');
  const bothText = textOf(both);
  assert.ok(bothText.includes('Tester\'s screen') && bothText.includes('Reaper screenshot + 15 second clip'), bothText);
  assert.ok(bothText.includes('**Reaper:** its screenshot, and its latest screen recording') && bothText.includes('**Clip:** 15 seconds of their screen'), bothText);
  assert.ok(bothText.includes('Cheat check'), 'the cheat check that came with the clip');
  const bothJson = JSON.stringify(both);
  assert.ok(bothJson.includes('https://cdn.reaperac.com/shots/tester.jpg') && bothJson.includes('attachment://'), 'Reaper\'s picture and the clip side by side');
  assert.ok(bothJson.includes('https://cdn.reaperac.com/clips/tester.mp4'), 'Reaper\'s own recording on a button');
  assert.equal(i.edits.at(-1).files?.length, 1, 'the clip is uploaded once, with the last answer');
  assert.match(i.edits.at(-1).files[0].name, /\.webm$/);
  assert.ok(i.edits.slice(0, -1).every((x) => !x.files?.length), 'earlier answers have no upload');
  assert.deepEqual(fx.cmds.slice(-2).map((x) => x.action).sort(), ['clip', 'reaper'], 'both asked for at once');
  assert.ok(fx.cmds.slice(-2).every((x) => x.id === 7 && x.by), 'for the same player, by whoever pressed');
  await settle();
  // the reaper-evidence log (posted by the staff bot in its channel here, or through a webhook)
  const evidenceChannel = staffChannels.get(db.logs.reaper_evidence?.channelId);
  const logged = [
    ...(evidenceChannel?.sent ?? []).map((m) => textOf(check(m, 'reaper evidence log'))),
    ...(await Promise.all(hooks.hits.slice(evidenceBefore).map(checkHit))).map((h) => h.text),
  ];
  assert.ok(logged.some((t) => t.includes('Evidence • Tester') && t.includes('with the **Screenshot + clip** button')), 'the reaper-evidence log says how it was asked for');
  // Reaper not running on the server: a normal screenshot (screenshot-basic) instead, next to the clip
  fx.noReaper = true;
  try {
    i = si();
    await lg(i, ['s', '7', staffMod.recordKeyOf(['license:abc'])]);
    const first = textOf(check(i.edits[0], 'screenshot + clip without Reaper: on their way'));
    assert.ok(first.includes('**Screenshot:** Reaper isn\'t running on the server, so taking a normal one') && first.includes('**Clip:** recording'), first);
    const last = check(i.edits.at(-1), 'screenshot + clip without Reaper');
    const lastText = textOf(last);
    assert.ok(lastText.includes('**Screenshot:** a normal one, because Reaper isn\'t running on the server') && lastText.includes('**Clip:** 15 seconds'), lastText);
    assert.ok(lastText.includes('Screenshot + 15 second clip') && !lastText.includes('Reaper screenshot +'), 'the title says which screenshot it is');
    assert.ok(lastText.includes('also saved in 📸》screenshots, 🎥》screen-clips') && !lastText.includes('reaper-evidence'), 'only the screenshots and clips logs have them');
    assert.deepEqual(i.edits.at(-1).files.map((f) => f.name.split('.').at(-1)).sort(), ['png', 'webm'], 'the screenshot and the clip both go with the last answer');
    assert.equal((JSON.stringify(last).match(/attachment:\/\//g) ?? []).length, 2, 'side by side in the gallery');
    assert.equal(fx.cmds.at(-1).action, 'screenshot', 'asked for once Reaper said no');
    assert.ok(fx.cmds.at(-1).id === 7 && fx.cmds.at(-1).by, 'of the same player, by whoever pressed');
  } finally {
    delete fx.noReaper;
  }
  // Reaper answers without a screenshot: a normal one, and Reaper's recording stays on its button
  fx.reaperNoShot = true;
  try {
    i = si();
    await lg(i, ['s', '7', staffMod.recordKeyOf(['license:abc'])]);
    const last = check(i.edits.at(-1), 'screenshot + clip, Reaper without a screenshot');
    const lastText = textOf(last);
    assert.ok(lastText.includes('a normal one, because Reaper didn\'t send a screenshot (only its latest screen recording, on the button below)'), lastText);
    assert.ok(JSON.stringify(last).includes('https://cdn.reaperac.com/clips/tester.mp4'), 'Reaper\'s recording on a button');
    assert.deepEqual(i.edits.at(-1).files.map((f) => f.name.split('.').at(-1)).sort(), ['png', 'webm']);
    assert.ok(lastText.includes('also saved in 📸》reaper-evidence, 📸》screenshots, 🎥》screen-clips'), 'Reaper answered, so its log has it too');
  } finally {
    delete fx.reaperNoShot;
  }
  await settle();

  // Clip: the same checks, then 15 seconds of their screen
  const nobody2 = fakeInteraction({ user: fakeMember(fakeUser(), { g: staffGuild }).user, g: staffGuild, c: staffClient });
  await lg(nobody2, ['c', '7', '']);
  assert.ok(textOf(body(nobody2.replies[0])).includes('Manage Server'));
  i = si();
  await lg(i, ['c', '7', key]);
  assert.ok(textOf(check(i.edits[0], 'clip refused')).includes('belongs to **Tester** now'));
  i = si();
  await lg(i, ['c', '7', staffMod.recordKeyOf(['license:abc'])]);
  await waitFor(() => i.edits.length >= 2);
  assert.ok(textOf(check(i.edits[0], 'clip waiting')).includes('Recording Tester\'s screen'));
  const clipped = check(i.edits.at(-1), 'clip');
  assert.ok(textOf(clipped).includes('Tester\'s screen') && textOf(clipped).includes('15 second clip'));
  assert.match(i.edits.at(-1).files?.[0]?.name ?? '', /\.webm$/);
  assert.equal(fx.cmds.at(-1).seconds, 15);

  // Clip 1 min: the same checks, then a whole minute of their screen
  const nobody3 = fakeInteraction({ user: fakeMember(fakeUser(), { g: staffGuild }).user, g: staffGuild, c: staffClient });
  await lg(nobody3, ['m', '7', '']);
  assert.ok(textOf(body(nobody3.replies[0])).includes('Manage Server'));
  i = si();
  await lg(i, ['m', '7', key]);
  assert.ok(textOf(check(i.edits[0], 'minute clip refused')).includes('belongs to **Tester** now'));
  i = si();
  await lg(i, ['m', '7', staffMod.recordKeyOf(['license:abc'])]);
  await waitFor(() => i.edits.length >= 2);
  assert.ok(textOf(check(i.edits[0], 'minute clip waiting')).includes('Recording 60 seconds'));
  const minute = check(i.edits.at(-1), 'minute clip');
  assert.ok(textOf(minute).includes('60 second clip') && textOf(minute).includes('also saved in 🎥》screen-clips'), textOf(minute));
  assert.equal(fx.cmds.at(-1).seconds, 60, 'a whole minute is asked for');
  fx.players = savedPlayers;

  // User info (from the community server, through the main bot)
  logs.logsBotReady(staffClient, { main: client });
  try {
    (db.warnings ??= {})[discordMember.id] = [{ at: Date.now() - 864e5, reason: 'spamming', modId: '1' }];
    (db.members ??= {})[discordMember.id] = { joins: 2, leaves: 1, firstJoin: Date.now() - 9 * 864e5, lastJoin: Date.now() - 5 * 864e5, lastLeave: Date.now() - 6 * 864e5 };
    i = si();
    await lg(i, ['u', discordMember.id]);
    const info = textOf(check(i.replies[0], 'user info'));
    assert.ok(info.includes('Account made') && info.includes('In the server since'), 'account + membership');
    assert.ok(info.includes('Joined 2 times**, left 1 time'), 'joins and leaves');
    assert.ok(info.includes('1 warning') && info.includes('FiveM accounts linked to this Discord (1)') && info.includes('`Bob`'), 'warnings + linked FiveM account');
    const gone = fakeUser();
    i = si();
    await lg(i, ['u', gone.id]);
    assert.ok(textOf(body(i.replies[0])).includes('Not in the server right now'));
    // GUILD_ID left empty (as on the live bots): it used to say "Not in the server right now" for everyone
    config.guildId = null;
    i = si();
    await lg(i, ['u', discordMember.id]);
    const blank = textOf(check(i.replies[0], 'user info without GUILD_ID'));
    assert.ok(blank.includes('In the server since') && !blank.includes('Not in the server right now'), 'user info finds them without GUILD_ID');
  } finally {
    config.guildId = savedGuildId;
    delete db.warnings[discordMember.id];
    logs.logsBotReady(staffClient);
  }

  // /logs flags: change what counts as unusual, pick who is pinged on HIGH flags
  const alerts = staffRoleNamed('Flag Alerts');
  i = si({ options: { new_player_hours: 8, big_money: 75_000, kill_streak: 0, alert_role: alerts } });
  await asStaff(() => logs.onCommand['logs.flags'](i, staffClient));
  const ft = textOf(check(i.replies[0], '/logs flags'));
  assert.ok(ft.includes('Unusual-Activity Flags') && ft.includes('under **8h** played') && ft.includes('**$75,000+**'), 'new values shown');
  assert.ok(ft.includes('~~') && ft.includes('*(off)*'), 'kill streaks switched off (0)');
  assert.ok(ft.includes(`<@&${alerts.id}>`) && i.replies[0].flags & MessageFlags.Ephemeral);
  assert.deepEqual([db.flags.newPlayerHours, db.flags.bigMoney, db.flags.killStreak, db.flags.alertRoleId], [8, 75_000, 0, alerts.id]);
  i = si({ options: { alert_role: staffGuild.roles.everyone } });
  await asStaff(() => logs.onCommand['logs.flags'](i, staffClient));
  assert.ok(textOf(body(i.replies[0])).includes('@everyone can\'t be the alert role'));

  // a HIGH flag in the staff channel pings that role (and only that role); ban evasion has its own channel
  const evasionCh = staffChannels.get(db.logs.fivem_ban_evasion.channelId);
  const evasionBefore = evasionCh.sent.length;
  staffMod.trackJoin({ id: 90, name: 'Banned Bob', identifiers: ['license:bannedbob', `discord:${discordMember.id}`] });
  staffMod.trackAction(['license:bannedbob'], { type: 'ban', by: 'Admin', reason: 'Duping', ref: 'BB90' });
  await sendBridge([{ type: 'playerJoined', data: { p: { id: 91, name: 'Fresh Bob', identifiers: ['license:freshbob', `discord:${discordMember.id}`] }, playerCount: 3 } }]);
  await waitFor(() => evasionCh.sent.length > evasionBefore);
  const flagPost = evasionCh.sent.at(-1);
  assert.deepEqual(flagPost.allowedMentions, { roles: [alerts.id] });
  assert.ok(textOf(check(flagPost, 'ban evasion flag')).includes('Possible Ban Evasion'));
  const flagsCh = staffChannels.get(db.logs.fivem_flags.channelId); // 🚩》unusual-activity: the other flags

  // a new player handed a gun: the flag says who gave it (new too), with a button for the giver's history
  const runner = { id: 92, name: 'Gun Runner', identifiers: ['license:gunrunner92'] };
  const kid = { id: 93, name: 'Kid', identifiers: ['license:kid93'] };
  staffMod.trackJoin(runner);
  staffMod.trackJoin(kid);
  const gunBefore = flagsCh.sent.length;
  await sendBridge([{ type: 'itemGot', data: { p: kid, item: 'WEAPON_PISTOL', label: 'Pistol', count: 1, how: 'given', from: runner } }]);
  await waitFor(() => flagsCh.sent.slice(gunBefore).some((m) => textOf(body(m)).includes('New Player With a Gun')));
  const gunPost = flagsCh.sent.slice(gunBefore).find((m) => textOf(body(m)).includes('New Player With a Gun'));
  const gunFlag = check(gunPost, 'gun flag with the giver');
  assert.ok(textOf(gunFlag).includes('**Where they got it:** given by **Gun Runner** `[92]` *(new player, '), 'who gave it, and that they are new too');
  assert.ok(JSON.stringify(gunFlag).includes(`"custom_id":"lg:p:${staffMod.recordKeyOf(runner.identifiers)}"`), 'a button for the giver\'s history');

  i = si({ options: { no_alert: true } });
  await asStaff(() => logs.onCommand['logs.flags'](i, staffClient));
  assert.equal(db.flags.alertRoleId, null);
  Object.assign(db.flags, activity.FLAG_DEFAULTS);
});

/** A role in the staff Discord */
function staffRoleNamed(name, position = 5) {
  const r = { id: snow(), name, position, guild: staffGuild, managed: false, editable: true };
  r.toString = () => `<@&${r.id}>`;
  staffGuild.roles.cache.set(r.id, r);
  return r;
}

await test('staff bot /setup verify: pass the check → a join request management (or higher) accepts or denies → the role called "staff"', async () => {
  for (const r of staffGuild.roles.cache.values()) if (r.name === 'Staff') r.name = 'Staff (old test role)'; // the /logs test's role
  const staffRole = staffRoleNamed('staff', 3);
  const moderator = staffRoleNamed('moderator', 6);
  const management = staffRoleNamed('management', 10);
  const owner = staffRoleNamed('owner', 11);
  const verifyCh = fakeChannel(undefined, '✅》verify', ChannelType.GuildText, staffGuild);
  const requestsCh = fakeChannel(undefined, '📥》staff-requests', ChannelType.GuildText, staffGuild);
  const asAdmin = (options) => fakeInteraction({ user: staffAdmin.user, g: staffGuild, c: staffClient, options });
  const run = (i, args) => asStaff(() => staffVerify.onComponent.sverify(i, staffClient, args));
  const as = (m, opts) => fakeInteraction({ user: m.user, g: staffGuild, c: staffClient, ...opts });

  // the requests need a channel; an approver role at or below the role it gives is refused (they could let each other in)
  const noRequests = asAdmin({ channel: verifyCh });
  await asStaff(() => staffVerify.onCommand['setup.verify'](noRequests, staffClient));
  assert.ok(textOf(body(noRequests.replies[0])).includes('requests_channel'));
  const tooLow = asAdmin({ channel: verifyCh, requests_channel: requestsCh, approver_role: staffRoleNamed('helper', 2) });
  await asStaff(() => staffVerify.onCommand['setup.verify'](tooLow, staffClient));
  assert.ok(textOf(body(tooLow.replies[0])).includes('Pick a higher role'));
  assert.equal(verifyCh.sent.length, 0, 'nothing posted yet');

  const setup = asAdmin({ channel: verifyCh, requests_channel: requestsCh }); // no role / approver_role: "staff" and "management"
  await asStaff(() => staffVerify.onCommand['setup.verify'](setup, staffClient));
  assert.equal(db.staffVerify.roleId, staffRole.id, 'gives the role called "staff" by default');
  assert.equal(db.staffVerify.approverRoleId, management.id, 'management accepts by default');
  assert.equal(db.staffVerify.requestsChannelId, requestsCh.id);
  assert.notEqual(db.verify.roleId, staffRole.id, 'the main bot\'s verify settings are untouched');
  const panelBody = check(verifyCh.sent[0], 'staff verify panel');
  assert.ok(textOf(panelBody).includes('Staff verification') && textOf(panelBody).includes(`<@&${management.id}> or higher accepts your request, and you get <@&${staffRole.id}>`));
  assert.ok(JSON.stringify(panelBody).includes('"custom_id":"sverify:start"'), 'its own button (not the main bot\'s verify:start)');
  assert.ok(!/<:p_\w+:8\d+>/.test(JSON.stringify(panelBody)), 'the staff bot\'s own emojis');
  const setupText = textOf(check(setup.edits[0], 'staff verify setup reply'));
  assert.ok(setupText.includes(`gives <@&${staffRole.id}>`) && setupText.includes(`<@&${management.id}> or higher accept each join request in <#${requestsCh.id}>`));
  assert.ok(setupText.includes('Everyone can see'), 'a requests channel @everyone can see gets a warning');

  const verifyLog = staffChannels.get(db.logs.verification.channelId);
  const logsBefore = verifyLog.sent.length;
  async function passCheck(m) {
    const s = as(m);
    await run(s, ['start']);
    const { idx, ids } = solve(check(s.replies[0], 'staff challenge'));
    const right = as(m, { ephemeralMessage: true });
    await run(right, pickArgs(ids[idx]));
    return right;
  }

  // a newcomer gets one wrong, then passes: the request goes to management, no role yet
  const newcomer = fakeMember(fakeUser(), { g: staffGuild });
  const start = as(newcomer);
  await run(start, ['start']);
  assert.ok(start.replies[0].flags & MessageFlags.Ephemeral, 'the check is only visible to them');
  const first = solve(check(start.replies[0], 'staff challenge'));
  assert.ok(first.idx >= 0 && first.ids.every((id) => id.startsWith('sverify:pick:')));
  const wrong = as(newcomer, { ephemeralMessage: true });
  await run(wrong, pickArgs(first.ids[(first.idx + 1) % first.ids.length]));
  assert.ok(textOf(check(wrong.updates[0], 'staff wrong answer')).includes('Not quite'));
  const sent = await passCheck(newcomer);
  assert.equal(newcomer.roles.cache.has(staffRole.id), false, 'no role before someone accepts');
  assert.ok(textOf(check(sent.edits[0], 'request sent')).includes('Request sent'));
  const request = check(requestsCh.sent[0], 'join request');
  assert.ok(textOf(request).includes('Join request #1') && textOf(request).includes(`${newcomer.user}`));
  assert.ok(JSON.stringify(request).includes(`"custom_id":"sverify:accept:${newcomer.id}"`) && JSON.stringify(request).includes(`"custom_id":"sverify:deny:${newcomer.id}"`));
  assert.deepEqual(request.allowed_mentions, { roles: [management.id] }, 'management is pinged');
  const waiting = as(newcomer);
  await run(waiting, ['start']);
  assert.ok(textOf(body(waiting.replies[0])).includes('Waiting for an answer'), 'pressing Verify again: still waiting');

  // a moderator can't accept; management can
  const mod = fakeMember(fakeUser(), { g: staffGuild, roles: [moderator], position: 6 });
  const modClick = as(mod);
  await run(modClick, ['accept', newcomer.id]);
  assert.ok(textOf(body(modClick.replies[0])).includes(`Only <@&${management.id}> or higher`));
  assert.equal(newcomer.roles.cache.has(staffRole.id), false);
  const boss = fakeMember(fakeUser(), { g: staffGuild, roles: [management], position: 10 });
  const dmsBefore = dms.length;
  const accept = as(boss);
  await run(accept, ['accept', newcomer.id]);
  assert.ok(newcomer.roles.cache.has(staffRole.id), 'accepted: the staff role is given');
  const accepted = check(accept.edits[0], 'accepted request');
  assert.ok(textOf(accepted).includes(`**Accepted** by ${boss.user}`));
  assert.ok(!JSON.stringify(accepted).includes('sverify:accept'), 'no buttons any more');
  assert.equal(db.staffVerify.verified, 1);
  assert.equal(db.staffVerify.requests[newcomer.id], undefined);
  const dm = dms.slice(dmsBefore).find((d) => d.to === newcomer.id);
  assert.ok(dm && textOf(check(dm.payload, 'accepted DM')).includes('accepted by'), 'they get a DM');
  const twice = as(boss);
  await run(twice, ['accept', newcomer.id]);
  assert.ok(textOf(body(twice.replies[0])).includes('Already answered'), 'a second click does nothing');
  const done = as(newcomer);
  await run(done, ['start']);
  assert.ok(textOf(body(done.replies[0])).includes('Already verified'));

  // the owner (above management) denies the next one: no role, a DM, and a day's wait before asking again
  const stranger = fakeMember(fakeUser(), { g: staffGuild });
  await passCheck(stranger);
  assert.ok(textOf(check(requestsCh.sent[1], 'second request')).includes('Join request #2'));
  const ownerMember = fakeMember(fakeUser(), { g: staffGuild, roles: [owner], position: 11 });
  const deny = as(ownerMember);
  await run(deny, ['deny', stranger.id]);
  assert.equal(stranger.roles.cache.has(staffRole.id), false);
  assert.ok(textOf(check(deny.edits[0], 'denied request')).includes(`**Denied** by ${ownerMember.user}`));
  assert.ok(dms.some((d) => d.to === stranger.id && textOf(check(d.payload, 'denied DM')).includes('turned down')));
  const retry = as(stranger);
  await run(retry, ['start']);
  assert.ok(textOf(body(retry.replies[0])).includes('You can ask again'));

  // management or higher get in right after the check: no request
  const newBoss = fakeMember(fakeUser(), { g: staffGuild, roles: [management], position: 10 });
  const requestsBefore = requestsCh.sent.length;
  const bossIn = await passCheck(newBoss);
  assert.ok(newBoss.roles.cache.has(staffRole.id) && textOf(check(bossIn.edits[0], 'approver verified')).includes('staff team'));
  assert.equal(requestsCh.sent.length, requestsBefore);

  // a request whose message was deleted doesn't leave anyone stuck: they can ask again
  const third = fakeMember(fakeUser(), { g: staffGuild });
  await passCheck(third);
  await requestsCh.messages.delete(db.staffVerify.requests[third.id].messageId);
  const askAgain = as(third);
  await run(askAgain, ['start']);
  assert.ok(textOf(check(askAgain.replies[0], 'new check')).includes('Click the'), 'a new check instead of "waiting"');

  await waitFor(() => verifyLog.sent.length >= logsBefore + 6);
  const logText = verifyLog.sent.slice(logsBefore).map((p) => textOf(check(p, 'staff verify log'))).join('\n');
  for (const title of ['Staff Verification Failed', 'Staff Join Request', 'Staff Join Request Accepted', 'Staff Join Request Denied', 'Staff Member Verified']) {
    assert.ok(logText.includes(title), `logged: ${title}`);
  }

  // someone deleted the panel: the staff bot posts it again when it starts (and only edits it after that)
  await verifyCh.messages.delete(db.staffVerify.messageId);
  const panels = verifyCh.sent.length;
  await asStaff(() => staffVerify.ready(staffClient));
  assert.equal(verifyCh.sent.length, panels + 1, 'posted again');
  check(verifyCh.sent.at(-1), 'staff verify panel, posted again');
  assert.equal(db.staffVerify.messageId, verifyCh.lastMessageId);
  await asStaff(() => staffVerify.ready(staffClient));
  assert.equal(verifyCh.sent.length, panels + 1, 'still there: only edited');
  // the main bot never posts its panel again by itself
  const mainSent = channels.get(db.verify.channelId)?.sent.length;
  await verification.ready(client);
  assert.equal(channels.get(db.verify.channelId)?.sent.length, mainSent);

  // a role you pick wins over the default, and the new panel replaces the old one
  const oldPanel = db.staffVerify.messageId;
  const other = staffRoleNamed('trial mod', 2);
  const pickRole = asAdmin({ channel: verifyCh, role: other }); // the requests channel and approver are kept
  await asStaff(() => staffVerify.onCommand['setup.verify'](pickRole, staffClient));
  assert.equal(db.staffVerify.roleId, other.id);
  assert.equal(db.staffVerify.requestsChannelId, requestsCh.id);
  assert.ok(!verifyCh.messages.cache.has(oldPanel) && verifyCh.messages.cache.has(db.staffVerify.messageId), 'the old panel is replaced');
  db.staffVerify.roleId = staffRole.id;
});

await test('staff bot /logs setup: several roles can read the logs (management and owner), and taking one off removes it', async () => {
  const si = (opts) => fakeInteraction({ user: staffAdmin.user, g: staffGuild, c: staffClient, ...opts });
  const management = staffRoleNamed('management', 8);
  const owner = staffRoleNamed('owner', 9);
  const logCh = staffChannels.get(db.logs.tx_bans.channelId);
  const before = logs.logRoleIds();
  assert.equal(before.length, 1, 'one role from the test above');

  const both = si({ values: [management.id, owner.id] });
  await asStaff(() => logs.onComponent.logsetup(both, staffClient, ['role']));
  assert.deepEqual(db.logSetup.staffRoleIds, [management.id, owner.id]);
  assert.equal(db.logSetup.staffRoleId, management.id, 'older versions still find one of them');
  for (const id of [management.id, owner.id]) {
    assert.ok(logCh.permissionOverwrites.edits.some(([t, p]) => t === id && p.ViewChannel && p.ReadMessageHistory), 'both can read the logs');
  }
  assert.ok(logCh.permissionOverwrites.deleted.includes(before[0]), 'the role picked before no longer can');
  const after = check(both.edits[0], 'two log roles');
  assert.ok(textOf(after).includes(`<@&${management.id}> and <@&${owner.id}> can now read the log channels`));
  assert.ok(textOf(after).includes('no longer can'));
  assert.ok(textOf(after).includes(`**Who can see the log channels:** <@&${management.id}> and <@&${owner.id}>`));
  const json = JSON.stringify(after);
  assert.ok(json.includes(`"default_values":[{"id":"${management.id}","type":"role"},{"id":"${owner.id}","type":"role"}]`), 'the menu shows both picked');
  assert.ok(json.includes('"min_values":0') && json.includes('"max_values":10'));

  // management only: owner loses access, management keeps it
  const deletedBefore = logCh.permissionOverwrites.deleted.length;
  const one = si({ values: [management.id] });
  await asStaff(() => logs.onComponent.logsetup(one, staffClient, ['role']));
  assert.deepEqual(logs.logRoleIds(), [management.id]);
  assert.deepEqual(logCh.permissionOverwrites.deleted.slice(deletedBefore), [owner.id], 'only owner lost access');
  assert.ok(textOf(check(one.edits[0], 'one log role')).includes(`<@&${owner.id}> no longer can`));

  // a role every member has is refused, even next to a staff role
  const mixed = si({ values: [management.id, STAFF_GUILD] });
  await asStaff(() => logs.onComponent.logsetup(mixed, staffClient, ['role']));
  assert.ok(textOf(check(mixed.updates[0], '@everyone refused')).includes('regular members get'));
  assert.deepEqual(logs.logRoleIds(), [management.id], 'unchanged');

  // nothing picked: only admins
  const none = si({ values: [] });
  await asStaff(() => logs.onComponent.logsetup(none, staffClient, ['role']));
  assert.deepEqual(logs.logRoleIds(), []);
  assert.equal(db.logSetup.staffRoleId, null);
  assert.ok(textOf(check(none.edits[0], 'no log roles')).includes('Only admins can read the log channels now'));

  // an older db.json with only staffRoleId still works
  db.logSetup.staffRoleIds = [];
  db.logSetup.staffRoleId = owner.id;
  assert.deepEqual(logs.logRoleIds(), [owner.id]);
  const back = si({ values: [management.id, owner.id] });
  await asStaff(() => logs.onComponent.logsetup(back, staffClient, ['role']));
  assert.deepEqual(logs.logRoleIds(), [management.id, owner.id]);
});

await test('staff bot /fivem: the player box lists who is online', async () => {
  const ac = { options: { getFocused: () => '' }, respond: async (list) => { ac.list = list; } };
  await fivemCmds.onAutocomplete.fivem(ac);
  assert.ok(ac.list.length >= 1, 'online players are suggested');
  assert.match(ac.list[0].name, /^\[\d+\] /);
  assert.equal(typeof ac.list[0].value, 'number', 'the value is the server ID');
});

/** Another server with only the staff bot in it (a staff Discord) */
function newServer(id, name) {
  const g = {
    id, name, ownerId: '1', available: true, joinedTimestamp: Date.now(), positions: null,
    members: { me: null, cache: new Collection() },
    channels: {
      cache: new Collection(),
      create: async (opts) => {
        const ch = fakeChannel(snow(), opts.name, opts.type ?? ChannelType.GuildText, g);
        ch.parentId = opts.parent ?? null;
        ch.topic = opts.topic ?? null;
        ch.createdWith = opts.permissionOverwrites;
        return ch;
      },
      setPositions: async (list) => { // keeps the latest position of every channel it was given
        const byId = new Map((g.positions ?? []).map((p) => [p.channel, p]));
        for (const p of list) byId.set(p.channel, p);
        g.positions = [...byId.values()];
      },
    },
    roles: { cache: new Collection(), everyone: { id, toString: () => '@everyone' } },
  };
  g.roles.cache.set(id, g.roles.everyone);
  g.members.me = fakeMember(fakeUser(staffClient.user.id, { bot: true, username: 'DTRZ Staff' }), { perms: ME_PERMS, position: 100, g });
  return g;
}

await test('logs move to the staff Discord by themselves as soon as the staff bot joins one', async () => {
  const saved = { logs: structuredClone(db.logs), setup: structuredClone(db.logSetup), guilds: new Collection(staffClient.guilds.cache) };
  const findIn = (b, pred) => {
    const all = [];
    const walk = (c) => { all.push(c); (c.components ?? []).forEach(walk); if (c.accessory) walk(c.accessory); };
    (b.components ?? []).forEach(walk);
    return all.find(pred);
  };
  try {
    // Like the test server today: both bots are in the community server and the logs live there
    const oldChannel = fakeChannel(undefined, '💬・messages');
    for (const key of Object.keys(db.logs)) delete db.logs[key];
    for (const key of Object.keys(logs.LOG_TYPES)) db.logs[key] = { channelId: oldChannel.id };
    db.logs.all = { channelId: oldChannel.id };
    db.logSetup = { staffRoleId: db.verify.roleId, categories: {} };
    staffClient.guilds.cache.clear();
    staffClient.guilds.cache.set(GUILD, guild);
    assert.equal(await logs.moveLogsToStaffServer(staffClient, client), null, 'no staff server yet: nothing moves');

    // The staff bot is invited to a staff Discord without the main bot: every log moves there
    const hq = newServer('300000000000000000', 'DTRZ Staff HQ');
    staffClient.guilds.cache.set(hq.id, hq);
    assert.deepEqual(logs.staffServers(staffClient, client), [hq]);
    const [moved, twice] = await Promise.all([logs.moveLogsToStaffServer(staffClient, client), logs.moveLogsToStaffServer(staffClient, client)]);
    assert.equal(moved.guild, hq);
    assert.equal(moved.created.length, LOG_COUNT);
    assert.equal(twice, null, 'a second move at the same time does nothing (no duplicate channels)');
    for (const key of Object.keys(logs.LOG_TYPES)) assert.ok(hq.channels.cache.has(db.logs[key].channelId), `${key} logs are in the staff server`);
    assert.equal(db.logs.all, undefined, 'the old fallback channel is dropped');
    assert.equal(db.logSetup.guildId, hq.id);
    assert.equal(db.logSetup.staffRoleId, null, 'the old server\'s role is forgotten');
    assert.ok(Object.values(db.logSetup.categories).every((id) => hq.channels.cache.get(id)?.type === ChannelType.GuildCategory));
    const hqMessages = hq.channels.cache.get(db.logs.messages.channelId);
    assert.ok(hqMessages.createdWith.some((o) => o.id === hq.id && o.deny?.length), 'hidden from @everyone');
    for (const key of Object.keys(logs.LOG_TYPES)) check(hq.channels.cache.get(db.logs[key].channelId).sent[0], `welcome after move: ${key}`);
    const hqSettings = hq.channels.cache.get(db.logs.bot_settings.channelId); // what the bot itself changed: 🔧》bot-settings
    const summary = textOf(check(hqSettings.sent.at(-1), 'move summary'));
    assert.ok(summary.includes('DTRZ Staff HQ') && summary.includes('pick your **staff role**'));
    const channelCount = hq.channels.cache.size;
    assert.equal(await logs.moveLogsToStaffServer(staffClient, client), null, 'next start: already there, nothing happens');

    // /logs setup in the community server points to the staff server and won't pull the logs back
    const owner = fakeMember(fakeUser(), { perms: [PermissionFlagsBits.Administrator] });
    const open = fakeInteraction({ user: owner.user, c: staffClient });
    await asStaff(() => logs.onCommand['logs.setup'](open, staffClient));
    const panel = check(open.replies[0], 'panel in the community server');
    const panelText = textOf(panel);
    assert.ok(panelText.includes('Your logs are posted in your staff server, DTRZ Staff HQ'));
    assert.ok(panelText.includes('*(in DTRZ Staff HQ)*') && !panelText.includes('channel was deleted'), 'rows name the staff server');
    assert.ok(panelText.includes(`${LOG_COUNT}/${LOG_COUNT} log types connected`));
    const createBtn = findIn(panel, (c) => c.custom_id === 'logsetup:create');
    assert.equal(createBtn.disabled, true);
    assert.equal(createBtn.label, 'Logs live in your staff server');
    const press = fakeInteraction({ user: owner.user, c: staffClient });
    await asStaff(() => logs.onComponent.logsetup(press, staffClient, ['create']));
    assert.ok(textOf(check(press.updates[0], 'create refused')).includes('the logs stay in your staff server'));
    assert.equal(hq.channels.cache.size, channelCount);

    // Old setup pointing elsewhere again: moving back reuses the same channels instead of duplicating them
    for (const key of Object.keys(logs.LOG_TYPES)) db.logs[key] = { channelId: oldChannel.id };
    db.logSetup.guildId = null;
    const back = await logs.moveLogsToStaffServer(staffClient, client);
    assert.equal(back.created.length, 0);
    assert.equal(back.reused.length, LOG_COUNT);
    assert.equal(hq.channels.cache.size, channelCount, 'no duplicate channels');
    assert.equal(db.logs.messages.channelId, hqMessages.id);
    // channels are sorted in each category: reports, joins, leaving, game-chat… / deaths, damage, shooting, explosions
    const orderIn = (group) => hq.positions.filter((p) => hq.channels.cache.get(p.channel).parentId === db.logSetup.categories[group])
      .sort((a, b) => a.position - b.position).map((p) => hq.channels.cache.get(p.channel).name);
    assert.deepEqual(orderIn('players'), ['📢》reports', '📡》connecting', '🛬》joins', '✨》new-players', '🛫》leaving', '💬》game-chat', '⌨️》player-commands', '🚗》vehicles']);
    assert.deepEqual(orderIn('combat'), ['🔪》kills', '💀》deaths', '🩸》damage', '💥》explosions']);
    assert.deepEqual(orderIn('anticheat'), ['🛡️》anticheat', '🔍》cheat-checks', '🚩》unusual-activity', '💸》money-flags', '🏃》combat-logging', '🕵️》ban-evasion', '📸》screenshots', '🎥》screen-clips']);
    assert.deepEqual(orderIn('server'), ['🖥️》server-events', '🔌》resources', '👮》staff-actions', '🧩》script-logs']);
  } finally {
    staffClient.guilds.cache.clear();
    for (const [id, g] of saved.guilds) staffClient.guilds.cache.set(id, g);
    for (const key of Object.keys(db.logs)) delete db.logs[key];
    Object.assign(db.logs, saved.logs);
    db.logSetup = saved.setup;
  }
});

// The log layout before 7 split the busy channels up: the category each log type was in then (the Discord ones all in
// Discord Logs, economy in Player Logs, shooting in Combat Logs, the anticheat ones in Server Logs), the names that
// changed in 7, and the log types that are new in 7 (split off a busier one)
const LAYOUT6_GROUP = {
  messages: 'discord', voice: 'discord', moderation: 'discord', changes: 'discord', tickets: 'discord', community: 'discord',
  economy: 'players', weapons: 'combat', anticheat: 'server',
};
const LAYOUT6_NAMES = {
  members: '👥》members', messages: '💬》messages', voice: '🔊》voice', moderation: '🔨》moderation', server: '⚙️》server-changes',
  fivem_economy: '💰》economy-and-jobs', fivem_shooting: '🔫》shooting',
};
const groupIn6 = (t) => LAYOUT6_GROUP[t.group] ?? t.group;
const nameIn6 = (key) => LAYOUT6_NAMES[key] ?? logs.LOG_TYPES[key].channel;
const newIn7 = (t) => Boolean(t.from);
const NEW_IN_7 = Object.values(logs.LOG_TYPES).filter(newIn7).length;

await test('an older log setup is carried over: old channels get the new names, the new JD-style channels are added', async () => {
  const saved = { logs: structuredClone(db.logs), setup: structuredClone(db.logSetup), guilds: new Collection(staffClient.guilds.cache) };
  try {
    // what the first version created (old type names, "・" channel names, "<brand> • … Logs" categories)
    const old = newServer('400000000000000000', 'DTRZ Old Staff');
    const discordCat = await old.channels.create({ name: 'Da Trenches • Discord Logs', type: ChannelType.GuildCategory });
    const fivemCat = await old.channels.create({ name: 'Da Trenches • FiveM Logs', type: ChannelType.GuildCategory });
    const firstVersion = {
      messages: ['💬・messages', discordCat], members: ['👥・members', discordCat], moderation: ['🔨・moderation', discordCat],
      automod: ['⚡・automod', discordCat], honeypot: ['🍯・honeypot', discordCat], verification: ['✅・verification', discordCat],
      voice: ['my-voice-logs', discordCat], server: ['⚙・server-changes', discordCat], fivem_connections: ['📥・connections', fivemCat],
      fivem_chat: ['💬・game-chat', fivemCat], fivem_combat: ['💀・kills-and-damage', fivemCat], fivem_anticheat: ['🛡️・anticheat', fivemCat],
      fivem_vehicles: ['🚗・vehicles', fivemCat], fivem_economy: ['💰・economy-and-jobs', fivemCat], fivem_server: ['🖥️・server-events', fivemCat],
      txadmin: ['🛠️・txadmin', fivemCat], fivem_custom: ['🧩・script-logs', fivemCat],
    };
    for (const key of Object.keys(db.logs)) delete db.logs[key];
    for (const [key, [name, cat]] of Object.entries(firstVersion)) {
      db.logs[key] = { channelId: (await old.channels.create({ name, type: ChannelType.GuildText, parent: cat.id })).id };
    }
    // the first version let you pick the verified role as "staff role", so every verified member could read the logs
    db.logSetup = { staffRoleId: db.verify.roleId, categories: { discord: discordCat.id, fivem: fivemCat.id } };
    staffClient.guilds.cache.clear();
    staffClient.guilds.cache.set(old.id, old);

    logs.migrateLogTypes();
    assert.ok(db.logs.fivem_joins && db.logs.fivem_deaths && !db.logs.fivem_connections && !db.logs.fivem_combat, 'old log types carried over');
    assert.ok(!db.logSetup.known.includes('fivem_damage'), 'the new types are not set up yet');

    const before = old.channels.cache.size;
    const verifiedRole = db.verify.roleId;
    const res = await logs.updateLogChannels();
    assert.equal(res.guild, old);
    assert.equal(res.hiddenFrom, verifiedRole, 'the verified role loses access to the staff logs');
    assert.equal(db.logSetup.staffRoleId, null);
    assert.ok(discordCat.permissionOverwrites.deleted.includes(verifiedRole) && old.channels.cache.get(db.logs.messages.channelId).permissionOverwrites.deleted.includes(verifiedRole));
    const newChannel = old.channels.cache.get(db.logs.fivem_damage?.channelId);
    assert.ok(newChannel && !newChannel.createdWith.some((o) => o.id === verifiedRole), 'new log channels are not opened to the verified role');
    assert.equal(res.renamed, 18, '16 channels (not the one you renamed yourself) + both categories');
    assert.equal(res.created.length, LOG_COUNT - 17, 'one channel for each new log type');
    assert.equal(old.channels.cache.size, before + LOG_COUNT - 17 + 15, '…plus a category for every group but the two that were there');
    const txCat = old.channels.cache.get(db.logSetup.categories.txadmin);
    assert.equal(txCat.name, '「🔒」txAdmin Logs');
    // messages, moderation, automod, honeypot, server changes (Discord side); connections, game-chat, vehicles, economy,
    // kills, anticheat (FiveM side) and the old txAdmin channel
    assert.equal(res.moved, 12, 'the old channels moved into their own categories…');
    assert.equal(old.channels.cache.get(db.logs.txadmin.channelId).parentId, txCat.id);
    assert.equal(old.channels.cache.get(db.logs.txadmin.channelId).name, '🔄》tx-restarts', '…and the txAdmin one became the restarts channel (history kept)');
    assert.equal(old.channels.cache.get(db.logs.tx_bans.channelId).parentId, txCat.id);
    const nameOf = (key) => old.channels.cache.get(db.logs[key].channelId).name;
    assert.equal(nameOf('messages'), '🗑️》deleted-messages');
    assert.equal(nameOf('members'), '📥》member-joins');
    assert.equal(nameOf('fivem_joins'), '🛬》joins', 'connections became joins');
    assert.equal(nameOf('fivem_deaths'), '💀》deaths', 'kills-and-damage became deaths');
    assert.equal(nameOf('server'), '⚙️》server-settings');
    assert.equal(nameOf('fivem_economy'), '💵》money');
    assert.equal(nameOf('voice'), 'my-voice-logs', 'a name you picked yourself is kept');
    assert.equal(nameOf('fivem_damage'), '🩸》damage');
    const parentOf = (key) => old.channels.cache.get(db.logs[key].channelId).parentId;
    assert.equal(parentOf('fivem_shooting'), db.logSetup.categories.weapons, 'new channels go in their own category');
    assert.equal(parentOf('fivem_deaths'), db.logSetup.categories.combat);
    assert.equal(parentOf('fivem_joins'), db.logSetup.categories.players);
    assert.equal(parentOf('fivem_anticheat'), db.logSetup.categories.anticheat);
    assert.equal(parentOf('messages'), db.logSetup.categories.messages);
    assert.equal(parentOf('voice'), discordCat.id, 'a channel you named yourself stays where it is');
    assert.equal(parentOf('fivem_server'), fivemCat.id, 'the server events stay in the old FiveM category…');
    assert.equal(discordCat.name, '「🔒」Member Logs');
    assert.equal(fivemCat.name, '「🔒」FiveM Server Logs', '…which is called FiveM Server Logs now');
    assert.equal(db.logSetup.categories.server, fivemCat.id);
    assert.equal(db.logSetup.categories.fivem, undefined);
    assert.ok(old.positions?.length >= LOG_COUNT - 1, 'channels were sorted');
    assert.equal(db.logSetup.style, 7);
    await waitFor(() => res.created.every((key) => old.channels.cache.get(db.logs[key].channelId).sent.length === 1));
    for (const key of res.created) check(old.channels.cache.get(db.logs[key].channelId).sent[0], `welcome in new channel ${key}`);
    assert.equal(await logs.updateLogChannels(), null, 'next start: nothing left to do');
  } finally {
    staffClient.guilds.cache.clear();
    for (const [id, g] of saved.guilds) staffClient.guilds.cache.set(id, g);
    for (const key of Object.keys(db.logs)) delete db.logs[key];
    Object.assign(db.logs, saved.logs);
    db.logSetup = saved.setup;
  }
});

await test('the FiveM bans, kicks and warnings channels become the Luxu Admin channels (history kept)', async () => {
  const saved = { logs: structuredClone(db.logs), setup: structuredClone(db.logSetup), guilds: new Collection(staffClient.guilds.cache) };
  try {
    // the layout before this version: txAdmin already had its category, the punishment channels were in FiveM Logs
    const srv = newServer('500000000000000000', 'DTRZ Staff (previous layout)');
    const cats = {};
    for (const [group, name] of [['discord', '「🔒」Discord Logs'], ['fivem', '「🔒」FiveM Logs'], ['txadmin', '「🔒」txAdmin Logs']]) {
      cats[group] = await srv.channels.create({ name, type: ChannelType.GuildCategory });
    }
    for (const key of Object.keys(db.logs)) delete db.logs[key];
    const isNewer = (t) => t.group === 'luxu' || t.group === 'reaper' || t.group === 'faction' || newIn7(t); // added after that layout
    const thenIn = (t) => cats[['players', 'combat', 'server'].includes(groupIn6(t)) ? 'fivem' : groupIn6(t)]; // FiveM wasn't split yet
    for (const [key, t] of Object.entries(logs.LOG_TYPES)) {
      if (isNewer(t)) continue;
      db.logs[key] = { channelId: (await srv.channels.create({ name: nameIn6(key), type: ChannelType.GuildText, parent: thenIn(t).id })).id };
    }
    const old = {};
    for (const [key, name] of [['fivem_bans', '🔨》bans'], ['fivem_kicks', '🥾》kicks'], ['fivem_warnings', '⚠️》warnings']]) {
      old[key] = await srv.channels.create({ name, type: ChannelType.GuildText, parent: cats.fivem.id });
      db.logs[key] = { channelId: old[key].id };
    }
    db.logSetup = {
      staffRoleId: null, guildId: srv.id, style: 3,
      categories: { discord: cats.discord.id, fivem: cats.fivem.id, txadmin: cats.txadmin.id },
      known: [...Object.keys(logs.LOG_TYPES).filter((k) => !isNewer(logs.LOG_TYPES[k])), 'fivem_bans', 'fivem_kicks', 'fivem_warnings'],
    };
    staffClient.guilds.cache.clear();
    staffClient.guilds.cache.set(srv.id, srv);

    logs.migrateLogTypes();
    assert.equal(db.logs.luxu_bans.channelId, old.fivem_bans.id, 'the bans channel now belongs to Luxu bans');
    assert.ok(!db.logs.fivem_bans && !db.logs.fivem_kicks && !db.logs.fivem_warnings);
    const res = await logs.updateLogChannels();
    const luxuCat = srv.channels.cache.get(db.logSetup.categories.luxu);
    assert.equal(luxuCat.name, '「🔒」Luxu Admin Logs');
    // bans, kicks and warnings; the 12 Discord channels that have their own categories now (all but member joins and
    // verification); the 14 FiveM channels that left FiveM Logs (6 player, money, 3 combat, shooting, 3 anticheat)
    assert.equal(res.moved, 3 + 12 + 14, 'bans, kicks and warnings moved (and the channels that have their own categories now)');
    for (const [key, name] of [['fivem_bans', '🔨》luxu-bans'], ['fivem_kicks', '🥾》luxu-kicks'], ['fivem_warnings', '⚠️》luxu-warnings']]) {
      assert.equal(old[key].parentId, luxuCat.id, `${name} is in the Luxu Admin category`);
      assert.equal(old[key].name, name, 'renamed (same channel, so its history stays)');
    }
    assert.deepEqual(res.created.filter((k) => k.startsWith('luxu_')).sort(), ['luxu_duty', 'luxu_jail', 'luxu_reports', 'luxu_unbans'], 'the other Luxu channels are new');
    assert.equal(res.created.filter((k) => k.startsWith('reaper_')).length, 6, 'and the Reaper AC channels are added');
    assert.equal(srv.channels.cache.get(db.logSetup.categories.reaper)?.name, '「🔒」Reaper AC Logs');
    assert.equal(db.logSetup.style, 7);
    assert.equal(await logs.updateLogChannels(), null, 'next start: nothing left to do');
  } finally {
    staffClient.guilds.cache.clear();
    for (const [id, g] of saved.guilds) staffClient.guilds.cache.set(id, g);
    for (const key of Object.keys(db.logs)) delete db.logs[key];
    Object.assign(db.logs, saved.logs);
    db.logSetup = saved.setup;
  }
});

await test('the 16 channels in FiveM Logs are split into Player, Combat and Server Logs (same channels, history kept)', async () => {
  const saved = { logs: structuredClone(db.logs), setup: structuredClone(db.logSetup), guilds: new Collection(staffClient.guilds.cache) };
  try {
    // the layout before this version (5 categories), with one of your own categories in between and one you moved yourself
    const srv = newServer('600000000000000000', 'DTRZ Staff (5 categories)');
    const cats = {};
    const mine = await srv.channels.create({ name: 'Staff Chat', type: ChannelType.GuildCategory });
    for (const [group, name] of [['discord', '「🔒」Discord Logs'], ['fivem', '「🔒」FiveM Logs'], ['txadmin', '「🔒」txAdmin Logs'], ['luxu', '「🔒」Luxu Admin Logs'], ['reaper', '「🔒」Reaper AC Logs'], ['faction', '「🔒」Faction Logs']]) {
      cats[group] = await srv.channels.create({ name, type: ChannelType.GuildCategory });
    }
    const later = await srv.channels.create({ name: 'Archive', type: ChannelType.GuildCategory });
    const thenIn = (t) => cats[['players', 'combat', 'server'].includes(groupIn6(t)) ? 'fivem' : groupIn6(t)];
    for (const key of Object.keys(db.logs)) delete db.logs[key];
    for (const [key, t] of Object.entries(logs.LOG_TYPES)) {
      if (newIn7(t)) continue;
      db.logs[key] = { channelId: (await srv.channels.create({ name: nameIn6(key), type: ChannelType.GuildText, parent: thenIn(t).id })).id };
    }
    const custom = srv.channels.cache.get(db.logs.fivem_vehicles.channelId);
    custom.name = 'car-spawns'; // a name you picked yourself: it stays where it is
    db.logSetup = {
      staffRoleId: null, guildId: srv.id, style: 4, known: Object.keys(logs.LOG_TYPES).filter((k) => !newIn7(logs.LOG_TYPES[k])),
      categories: Object.fromEntries(Object.entries(cats).map(([group, c]) => [group, c.id])),
    };
    staffClient.guilds.cache.clear();
    staffClient.guilds.cache.set(srv.id, srv);
    const deathsChannel = srv.channels.cache.get(db.logs.fivem_deaths.channelId);

    logs.migrateLogTypes();
    assert.equal(db.logSetup.categories.server, cats.fivem.id, 'the FiveM category keeps the server logs');
    const before = srv.channels.cache.size;
    const res = await logs.updateLogChannels();
    // the 12 Discord channels that have their own categories now; from FiveM Logs the Player channels (not the one you
    // renamed), money, the Combat channels, shooting and the anticheat ones
    assert.equal(res.moved, 12 + 5 + 1 + 3 + 1 + 3, 'the channels moved into their own categories');
    assert.equal(res.created.length, NEW_IN_7, 'a channel for each log type split off a busy one');
    assert.equal(res.renamed, 7 + 2, 'the 7 channels with clearer names, and Discord Logs + FiveM Logs');
    assert.equal(srv.channels.cache.size, before + NEW_IN_7 + 11, 'the new channels and 11 new categories, nothing deleted');
    const nameOf = (id) => srv.channels.cache.get(id)?.name;
    assert.equal(nameOf(db.logSetup.categories.players), '「🔒」Player Logs');
    assert.equal(nameOf(db.logSetup.categories.combat), '「🔒」Combat Logs');
    assert.equal(nameOf(db.logSetup.categories.server), '「🔒」FiveM Server Logs');
    assert.equal(cats.fivem.name, '「🔒」FiveM Server Logs');
    assert.equal(cats.discord.name, '「🔒」Member Logs');
    assert.equal(deathsChannel.parentId, db.logSetup.categories.combat, 'the same deaths channel, so its history stays');
    assert.equal(db.logs.fivem_deaths.channelId, deathsChannel.id);
    assert.equal(custom.parentId, cats.fivem.id, 'your renamed channel stays put');
    const newCat = srv.channels.cache.get(db.logSetup.categories.players);
    assert.ok(newCat.createdWith.some((o) => o.id === srv.id && o.deny?.length), 'the new categories are hidden from @everyone too');
    // the log categories sit together, in order, where the first one was; your own categories keep their place around them
    const catOrder = srv.positions.filter((p) => srv.channels.cache.get(p.channel).type === ChannelType.GuildCategory)
      .sort((a, b) => a.position - b.position).map((p) => nameOf(p.channel));
    assert.deepEqual(catOrder, ['Staff Chat', '「🔒」Member Logs', '「🔒」Message Logs', '「🔒」Voice Logs', '「🔒」Moderation Logs',
      '「🔒」Discord Server Logs', '「🔒」Ticket Logs', '「🔒」Community Logs', '「🔒」Faction Logs', '「🔒」Player Logs', '「🔒」Economy Logs',
      '「🔒」Combat Logs', '「🔒」Weapon Logs', '「🔒」Anticheat Logs', '「🔒」FiveM Server Logs', '「🔒」txAdmin Logs', '「🔒」Luxu Admin Logs',
      '「🔒」Reaper AC Logs', 'Archive']);
    assert.ok(mine && later);
    const inCat = (group) => srv.positions.filter((p) => srv.channels.cache.get(p.channel).parentId === db.logSetup.categories[group])
      .sort((a, b) => a.position - b.position).map((p) => nameOf(p.channel));
    assert.deepEqual(inCat('combat'), ['🔪》kills', '💀》deaths', '🩸》damage', '💥》explosions']);
    assert.deepEqual(inCat('weapons'), ['🔫》shots-fired', '🎯》weapons-drawn', '🎒》guns-received']);
    assert.equal(db.logSetup.style, 7);
    assert.equal(await logs.updateLogChannels(), null, 'next start: nothing left to do');
  } finally {
    staffClient.guilds.cache.clear();
    for (const [id, g] of saved.guilds) staffClient.guilds.cache.set(id, g);
    for (const key of Object.keys(db.logs)) delete db.logs[key];
    Object.assign(db.logs, saved.logs);
    db.logSetup = saved.setup;
  }
});

await test('the 🤝》vouches log channel becomes 🤝》whitelist (same channel, history kept)', async () => {
  const saved = { logs: structuredClone(db.logs), setup: structuredClone(db.logSetup), guilds: new Collection(staffClient.guilds.cache) };
  try {
    // the layout before this version: every category and channel already there, the whitelist log still called vouches
    const srv = newServer('650000000000000000', 'DTRZ Staff (layout 5)');
    const cats = {};
    for (const [group, name] of [['discord', 'Discord'], ['players', 'Player'], ['combat', 'Combat'], ['server', 'Server'], ['txadmin', 'txAdmin'], ['luxu', 'Luxu Admin'], ['reaper', 'Reaper AC'], ['faction', 'Faction']]) {
      cats[group] = await srv.channels.create({ name: `「🔒」${name} Logs`, type: ChannelType.GuildCategory });
    }
    for (const key of Object.keys(db.logs)) delete db.logs[key];
    for (const [key, t] of Object.entries(logs.LOG_TYPES)) {
      if (newIn7(t)) continue;
      const name = key === 'vouches' ? '🤝》vouches' : nameIn6(key);
      db.logs[key] = { channelId: (await srv.channels.create({ name, type: ChannelType.GuildText, parent: cats[groupIn6(t)].id })).id };
    }
    db.logSetup = {
      staffRoleId: null, guildId: srv.id, style: 5, known: Object.keys(logs.LOG_TYPES).filter((k) => !newIn7(logs.LOG_TYPES[k])),
      categories: Object.fromEntries(Object.entries(cats).map(([group, c]) => [group, c.id])),
    };
    staffClient.guilds.cache.clear();
    staffClient.guilds.cache.set(srv.id, srv);
    const ch = srv.channels.cache.get(db.logs.vouches.channelId);

    const res = await logs.updateLogChannels();
    // the vouches channel, the 7 that got clearer names in layout 7, and Discord Logs + Server Logs
    assert.equal(res.renamed, 1 + 7 + 2, 'the vouches channel too');
    assert.equal(ch.name, '🤝》whitelist');
    assert.equal(db.logs.vouches.channelId, ch.id, 'the same channel, so its history stays');
    assert.equal(ch.parentId, db.logSetup.categories.community, 'in Community Logs now');
    assert.equal(res.created.length, NEW_IN_7);
    assert.equal(db.logSetup.style, 7);
    assert.equal(await logs.updateLogChannels(), null, 'next start: nothing left to do');
  } finally {
    staffClient.guilds.cache.clear();
    for (const [id, g] of saved.guilds) staffClient.guilds.cache.set(id, g);
    for (const key of Object.keys(db.logs)) delete db.logs[key];
    Object.assign(db.logs, saved.logs);
    db.logSetup = saved.setup;
  }
});

await test('staff bot /changelog: written in the staff Discord, a preview with a ping menu, posted by the MAIN bot; edit, delete, setup', async () => {
  const savedChangelog = JSON.parse(JSON.stringify(db.changelog));
  logs.logsBotReady(staffClient, { main: client });
  const madeRoles = [];
  try {
    const updates = fakeChannel(undefined, '‼️・updates', ChannelType.GuildAnnouncement); // in the community server
    const news = fakeChannel(undefined, '📢・announcements', ChannelType.GuildAnnouncement);
    const mgmt = staffVerify.managementRoleIn(staffGuild) ?? staffRoleNamed('management', 10);
    const manager = fakeMember(fakeUser(), { roles: [mgmt], position: mgmt.position, g: staffGuild });
    const helper = fakeMember(fakeUser(), { position: 2, g: staffGuild });
    const as = (m, opts = {}) => fakeInteraction({ user: m.user, g: staffGuild, c: staffClient, ...opts });
    const cmd = (name, i) => asStaff(() => changelog.onCommand[name](i, staffClient));
    const clog = (i, ...args) => asStaff(() => changelog.onComponent.clog(i, staffClient, args));
    const button = (b, id) => { // a button or menu in a message, by its custom_id
      let hit = null;
      const walk = (c) => {
        if (c?.custom_id === id) hit = c;
        (c?.components ?? []).forEach(walk);
      };
      (b.components ?? []).forEach(walk);
      return hit;
    };
    const staffLog = () => staffChannels.get(db.logs.changelogs?.channelId)?.sent ?? []; // 📣》changelogs, in 「🔒」Community Logs
    const staffActions = () => (staffChannels.get(db.logs.fivem_staff?.channelId)?.sent ?? []).map((x) => textOf(body(x)));
    const loggedSince = ([sent, hits], title) => [
      ...staffLog().slice(sent).map((m) => textOf(body(m))),
      ...hooks.hits.slice(hits).map((h) => h.body.toString()),
    ].some((t) => t.includes(title));

    // below management: refused, no form
    let i = as(helper);
    await cmd('changelog.post', i);
    assert.ok(textOf(body(i.replies[0])).includes(`Only ${mgmt} or higher can post changelogs`));
    assert.equal(i.modals.length, 0);

    // management: the form, with a picture attached to the command
    const picture = { url: `http://127.0.0.1:${fxPort}/icon.png`, name: 'cars.png', contentType: 'image/png', size: 68 };
    i = as(manager, { options: { image: picture } });
    await cmd('changelog.post', i);
    const formJson = JSON.stringify(i.modals[0].toJSON());
    assert.ok(formJson.includes('"custom_id":"clog:form"'));
    for (const id of ['title', 'version', 'changes']) assert.ok(formJson.includes(`"custom_id":"${id}"`), `form field ${id}`);

    // sent: a preview only they see, going to the channel called "updates" in the community server
    i = as(manager, { fields: { title: 'New cars and a bigger PD', version: 'v1.4', changes: '- 5 new cars\n- Fixed the bank robbery' } });
    await clog(i, 'form');
    const preview = check(i.replies[0], 'changelog preview');
    assert.ok(i.replies[0].flags & MessageFlags.Ephemeral, 'only they see the preview');
    const pt = textOf(preview);
    assert.ok(pt.includes('New cars and a bigger PD') && pt.includes('Version 1.4') && pt.includes('5 new cars'), 'the changelog as it will look');
    assert.ok(pt.includes('Goes to **#‼️・updates** in **Da Trenches**') && pt.includes('found by its name'), 'where it goes');
    assert.ok(pt.includes('Pings **no one**') && pt.includes('Picture: `cars.png`'));
    for (const id of ['clog:post', 'clog:edit', 'clog:noimg', 'clog:cancel', 'clog:ping']) assert.ok(button(preview, id), id);
    const firstMenu = button(preview, 'clog:ping');
    assert.deepEqual(firstMenu.options.map((o) => o.value), ['none', 'everyone', 'here'], 'no ping roles in the menu until one is added');
    assert.deepEqual([firstMenu.min_values, firstMenu.max_values], [1, 3], 'several can be picked');
    assert.deepEqual(firstMenu.options.filter((o) => o.default).map((o) => o.value), ['none']);
    assert.equal(updates.sent.length, 0, 'nothing posted yet');

    // Edit opens the same form, filled in; sending it changes the preview in place
    i = as(manager, { kind: 'button' });
    await clog(i, 'edit');
    assert.ok(JSON.stringify(i.modals[0].toJSON()).includes('Fixed the bank robbery'), 'filled in');
    i = as(manager, { fields: { title: 'New cars and a bigger PD', version: '1.4', changes: '- 5 new cars\n- Fixed the bank robbery\n- Bigger PD' } });
    i.isFromMessage = () => true;
    await clog(i, 'form');
    assert.ok(textOf(check(i.updates[0], 'preview after Edit')).includes('Bigger PD'));

    // the ping menu
    i = as(manager, { values: ['everyone'] });
    await clog(i, 'ping');
    assert.ok(textOf(check(i.updates[0], 'ping picked')).includes('Pings **@everyone**'));

    // Post: the MAIN bot posts it, with its own emojis, uploads the picture itself, and lets @everyone through
    await settle();
    const before = [staffLog().length, hooks.hits.length];
    const actionsBefore = staffActions().length;
    i = as(manager, { kind: 'button' });
    await clog(i, 'post');
    assert.equal(updates.sent.length, 1, 'posted once');
    const posted = updates.sent[0];
    const pb = check(posted, 'changelog post');
    const ptx = textOf(pb);
    assert.ok(ptx.includes('New cars and a bigger PD') && ptx.includes('Bigger PD') && ptx.includes('Posted by') && ptx.includes('@everyone'));
    assert.deepEqual(posted.allowedMentions, { parse: ['everyone'] });
    assert.equal(posted.files?.[0]?.name, 'changelog.png');
    assert.ok(Buffer.isBuffer(posted.files[0].attachment) && posted.files[0].attachment.length > 0, 'the main bot uploads the picture itself');
    const pjson = JSON.stringify(pb);
    assert.ok(/<:p_megaphone:8\d+>/.test(pjson) && !/<:p_\w+:7\d+>/.test(pjson), 'the main bot\'s own emojis, not the staff bot\'s');
    const done = textOf(check(i.edits[0], 'posted'));
    assert.ok(done.includes('Changelog #1 posted') && done.includes('pinged **@everyone**'));
    const rec = db.changelog.posts[1];
    assert.ok(rec?.messageId && rec.channelId === updates.id && !db.changelog.drafts[manager.user.id], 'saved, and the draft is gone');
    await waitFor(() => loggedSince(before, 'Changelog Posted'));
    assert.ok(loggedSince(before, 'Changelog Posted'), 'logged in 📣》changelogs');
    const clogCh = staffChannels.get(db.logs.changelogs.channelId);
    assert.deepEqual([clogCh.name, clogCh.parentId], ['📣》changelogs', db.logSetup.categories.community], 'in 「🔒」Community Logs');
    assert.ok(!staffActions().slice(actionsBefore).some((t) => t.includes('Changelog')), 'nothing in 👮》staff-actions');

    // edit a posted one: the form filled in; the post changes, the picture stays, nobody is pinged again
    i = as(manager);
    await cmd('changelog.edit', i);
    const ef = i.modals[0].toJSON();
    assert.equal(ef.custom_id, 'clog:save:1');
    assert.ok(JSON.stringify(ef).includes('New cars and a bigger PD'));
    i = as(manager, { fields: { title: 'New cars and a bigger PD', version: '1.4', changes: '- 6 new cars\n- Fixed the bank robbery' } });
    await clog(i, 'save', '1');
    const edited = updates.edits.at(-1);
    assert.ok(textOf(check(edited, 'edited post', { kept: ['changelog.png'] })).includes('6 new cars'));
    assert.deepEqual(edited.allowedMentions, { parse: [] }, 'an edit never pings');
    assert.ok(!edited.files?.length, 'the picture isn\'t uploaded again');
    assert.ok(textOf(check(i.replies[0], 'edit done')).includes('Changelog #1 updated'));

    // delete: asks first, then it's gone from the community server
    i = as(manager);
    await cmd('changelog.delete', i);
    assert.ok(button(check(i.replies[0], 'delete?'), 'clog:delyes:1'));
    i = as(manager, { kind: 'button' });
    await clog(i, 'delyes', '1');
    assert.ok(!updates.messages.cache.has(rec.messageId), 'removed');
    assert.ok(db.changelog.posts[1].deletedAt);
    assert.ok(textOf(body(i.updates[0])).includes('Changelog #1 deleted'));
    i = as(manager);
    await cmd('changelog.edit', i);
    assert.ok(textOf(body(i.replies[0])).includes('no changelog up right now'));

    // setup: Administrator or the owner only; the channel and the updates role come from the community server
    i = as(manager, { options: { channel: news.id } });
    await cmd('changelog.setup', i);
    assert.ok(textOf(body(i.replies[0])).includes('Only the server owner or someone with Administrator'));
    const pingRole = fakeRole(snow(), 'Update Pings', [], 4);
    const ac = (name, value) => {
      const a = { options: { getFocused: (full) => (full ? { name, value } : value) }, respond: async (list) => { a.list = list; } };
      return a;
    };
    let a = ac('channel', 'announ');
    await changelog.onAutocomplete.changelog(a);
    assert.ok(a.list.some((o) => o.value === news.id && o.name.includes('(announcement)')));
    a = ac('ping_role', 'update');
    await changelog.onAutocomplete.changelog(a);
    assert.ok(a.list.some((o) => o.value === pingRole.id) && !a.list.some((o) => o.value === 'none'));
    i = as(staffAdmin, { options: { channel: news.id, ping_role: pingRole.id } });
    await cmd('changelog.setup', i);
    const st = textOf(check(i.replies[0], 'settings'));
    assert.ok(st.includes('#📢・announcements in **Da Trenches**') && st.includes('@Update Pings') && st.includes(`${mgmt} or higher`));
    assert.deepEqual([db.changelog.channelId, db.changelog.pingRoleIds], [news.id, [pingRole.id]]);

    // the ping role is in the ping menu; a channel the main bot can't post in turns Post off
    i = as(manager);
    await cmd('changelog.post', i);
    assert.ok(!JSON.stringify(i.modals[0].toJSON()).includes('"value":'), 'a fresh form after posting (nothing filled in)');
    i = as(manager, { fields: { title: 'Hotfix', version: '', changes: 'Fixed the garage' } });
    await clog(i, 'form');
    const p2 = check(i.replies[0], 'second preview');
    assert.ok(button(p2, 'clog:ping').options.some((o) => o.value === pingRole.id) && textOf(p2).includes('Goes to **#📢・announcements**'));
    news.permissionsFor = () => new PermissionsBitField([PermissionFlagsBits.ViewChannel]);
    i = as(manager, { values: [pingRole.id] });
    await clog(i, 'ping');
    const blocked = check(i.updates[0], 'blocked preview');
    assert.ok(textOf(blocked).includes('needs **Send Messages**') && textOf(blocked).includes('Pings **@Update Pings**'));
    assert.equal(button(blocked, 'clog:post').disabled, true, 'Post is off until the main bot may post there');
    news.permissionsFor = () => new PermissionsBitField(PermissionsBitField.All);
    i = as(manager, { kind: 'button' });
    await clog(i, 'post');
    const second = news.sent.at(-1);
    assert.ok(textOf(check(second, 'role ping post')).includes(`<@&${pingRole.id}>`));
    assert.deepEqual(second.allowedMentions, { parse: [], roles: [pingRole.id] });
    assert.equal(db.changelog.posts[2].channelId, news.id);
    assert.deepEqual(db.changelog.posts[2].pings, [pingRole.id]);

    // more ping roles: each ping_role: adds one (by its name too); the menu offers them all, and several can be picked
    const pingRole2 = fakeRole(snow(), 'bot changes', [], 3);
    madeRoles.push(pingRole2);
    a = ac('ping_role', 'update');
    await changelog.onAutocomplete.changelog(a);
    assert.ok(!a.list.some((o) => o.value === pingRole.id), 'a role already in the ping menu isn\'t offered again');
    i = as(staffAdmin, { options: { ping_role: 'Bot Changes' } });
    await cmd('changelog.setup', i);
    assert.deepEqual(db.changelog.pingRoleIds, [pingRole.id, pingRole2.id]);
    assert.equal(db.changelog.channelId, news.id, 'the channel stays');
    assert.ok(textOf(check(i.replies[0], 'two ping roles')).includes('**Ping roles:** @Update Pings, @bot changes'));
    i = as(manager);
    await cmd('changelog.post', i);
    i = as(manager, { fields: { title: 'Two pings', version: '', changes: 'Bigger garage' } });
    await clog(i, 'form');
    const menu = button(check(i.replies[0], 'preview with two ping roles'), 'clog:ping');
    assert.deepEqual(menu.options.map((o) => o.value), ['none', 'everyone', 'here', pingRole.id, pingRole2.id]);
    assert.ok(menu.options.some((o) => o.label === '@bot changes'));
    assert.equal(menu.max_values, 5, 'all of them can be picked at once');
    i = as(manager, { values: ['none', pingRole2.id, 'here', pingRole.id] }); // "No ping" next to others: the others win
    await clog(i, 'ping');
    const several = check(i.updates[0], 'several pings picked');
    assert.ok(textOf(several).includes('Pings **@here, @Update Pings, @bot changes**'));
    assert.deepEqual(button(several, 'clog:ping').options.filter((o) => o.default).map((o) => o.value), ['here', pingRole.id, pingRole2.id]);
    i = as(manager, { kind: 'button' });
    await clog(i, 'post');
    const third = news.sent.at(-1);
    assert.ok(textOf(check(third, 'post with several pings')).includes(`@here <@&${pingRole.id}> <@&${pingRole2.id}>`));
    assert.deepEqual(third.allowedMentions, { parse: ['everyone'], roles: [pingRole.id, pingRole2.id] });
    assert.ok(textOf(check(i.edits[0], 'posted with several pings')).includes('pinged **@here, @Update Pings, @bot changes**'));
    assert.deepEqual(db.changelog.posts[3].pings, ['here', pingRole.id, pingRole2.id]);

    // remove_ping_role: takes one off (or all of them)
    a = ac('remove_ping_role', '');
    await changelog.onAutocomplete.changelog(a);
    assert.deepEqual(a.list.map((o) => o.value), ['all', pingRole.id, pingRole2.id]);
    i = as(staffAdmin, { options: { remove_ping_role: pingRole.id } });
    await cmd('changelog.setup', i);
    assert.deepEqual(db.changelog.pingRoleIds, [pingRole2.id]);
    assert.ok(textOf(check(i.replies[0], 'a ping role taken off')).includes('**Ping roles:** @bot changes.'));
    i = as(staffAdmin, { options: { remove_ping_role: 'nope' } });
    await cmd('changelog.setup', i);
    assert.ok(textOf(body(i.replies[0])).includes('Not a ping role'));
    i = as(staffAdmin, { options: { remove_ping_role: 'all' } });
    await cmd('changelog.setup', i);
    assert.deepEqual(db.changelog.pingRoleIds, []);
    assert.ok(textOf(body(i.replies[0])).includes('**Ping roles:** *none*'));

    // an older version kept one "updates role" (pingRoleId): it becomes the first ping role, and what pinged it still does
    db.changelog.pingRoleIds = [pingRole2.id];
    db.changelog.pingRoleId = pingRole.id;
    delete db.changelog.posts[2].pings;
    db.changelog.posts[2].ping = 'role';
    db.changelog.drafts[manager.user.id] = { title: 'Old draft', text: 'From before', ping: 'role', at: Date.now() };
    i = as(manager, { kind: 'button' });
    await clog(i, 'noimg'); // any button shows the preview again
    assert.ok(textOf(check(i.updates[0], 'a draft from before')).includes('Pings **@Update Pings**'));
    assert.deepEqual([db.changelog.pingRoleIds, db.changelog.pingRoleId], [[pingRole.id, pingRole2.id], null]);
    assert.deepEqual(db.changelog.posts[2].pings, [pingRole.id]);
    i = as(manager, { kind: 'button' });
    await clog(i, 'cancel');

    // Throw away
    i = as(manager);
    await cmd('changelog.post', i);
    i = as(manager, { fields: { title: 'Never mind', version: '', changes: 'x' } });
    await clog(i, 'form');
    i = as(manager, { kind: 'button' });
    await clog(i, 'cancel');
    assert.ok(!db.changelog.drafts[manager.user.id] && textOf(body(i.updates[0])).includes('Nothing was posted'));
  } finally {
    for (const r of madeRoles) guild.roles.cache.delete(r.id);
    logs.logsBotReady(staffClient);
    Object.assign(db.changelog, savedChangelog);
  }
});

await test('staff bot Development channels: what management types in 「🛠️」Development is posted by the main bot in the same channel of the community server (pictures, pings, edits, deletes); a how-to stays at the bottom', async () => {
  const savedChangelog = JSON.parse(JSON.stringify(db.changelog));
  const staffHandlers = new Map(); // the staff bot hears messages in its Development channels
  staffClient.on = (ev, fn) => {
    if (!staffHandlers.has(ev)) staffHandlers.set(ev, []);
    staffHandlers.get(ev).push(fn);
  };
  const staffEmit = async (ev, ...args) => {
    for (const fn of staffHandlers.get(ev) ?? []) await fn(...args);
  };
  const allIntents = new IntentsBitField([GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent]);
  staffClient.options = { intents: allIntents };
  changelog.register(staffClient);
  logs.logsBotReady(staffClient, { main: client });
  const made = [];
  const madeRoles = [];
  const mainRoles = [];
  const inCategory = (ch, cat) => Object.assign(ch, { parentId: cat.id, parent: cat });
  try {
    // the community server's 🪁 | Development has dev-updates; the staff Discord's has dev-updates and hot-fix
    const mainCat = fakeChannel(undefined, '🪁  |  Development', ChannelType.GuildCategory);
    const devUpdates = inCategory(fakeChannel(undefined, '🛠️・dev-updates'), mainCat);
    const elsewhere = fakeChannel(undefined, '🛠️・hot-fix'); // the same name, but not in Development: never used
    const staffCat = fakeChannel(undefined, '「🛠️」Development', ChannelType.GuildCategory, staffGuild);
    const sDev = inCategory(fakeChannel(undefined, '🛠️》dev-updates', ChannelType.GuildText, staffGuild), staffCat);
    const sHot = inCategory(fakeChannel(undefined, '🛠️》hot-fix', ChannelType.GuildText, staffGuild), staffCat);
    made.push(mainCat, devUpdates, elsewhere, staffCat, sDev, sHot);
    const mgmt = staffVerify.managementRoleIn(staffGuild) ?? staffRoleNamed('management', 10);
    const manager = fakeMember(fakeUser(), { roles: [mgmt], position: mgmt.position, g: staffGuild });
    const helper = fakeMember(fakeUser(), { position: 2, g: staffGuild });
    const typed = (member, channel, content, attachments = []) => { // a message typed in the staff Discord
      const m = {
        id: snow(), guild: staffGuild, guildId: STAFF_GUILD, channel, channelId: channel.id, author: member.user, member, content, client: staffClient,
        webhookId: null, system: false, partial: false, attachments: new Collection(attachments.map((a) => [a.id, a])), replies: [],
      };
      m.reply = async (p) => {
        m.replies.push(p);
        return { delete: async () => null };
      };
      reactable(m);
      channel.messages.cache.set(m.id, m);
      channel.lastMessageId = m.id;
      return m;
    };
    const say = async (m) => {
      await staffEmit(Events.MessageCreate, m);
      await changelog.devPostsSettled();
      return m;
    };
    const staffLog = () => staffChannels.get(db.logs.changelogs?.channelId)?.sent ?? []; // 📣》changelogs, in 「🔒」Community Logs
    const staffActions = () => (staffChannels.get(db.logs.fivem_staff?.channelId)?.sent ?? []).map((x) => textOf(body(x)));
    const loggedSince = ([sent, hits], title) => [
      ...staffLog().slice(sent).map((x) => textOf(body(x))),
      ...hooks.hits.slice(hits).map((h) => h.body.toString()),
    ].some((t) => t.includes(title));

    // a ping role in the community server ("@dev changes" typed in a post pings it)
    const devPing = fakeRole(snow(), 'dev changes', [], 2);
    mainRoles.push(devPing);
    db.changelog.pingRoleIds = [devPing.id];

    // after a restart: a how-to at the bottom of each staff Development channel
    await asStaff(() => changelog.ready(staffClient));
    const howDev = textOf(check(sDev.sent.at(-1), 'how-to'));
    assert.ok(howDev.includes('How to post here') && howDev.includes('#🛠️・dev-updates') && howDev.includes('//'), 'how-to: where it goes, how');
    assert.ok(howDev.includes('type a ping role\'s name: **@dev changes**'), 'how-to: the ping roles');
    assert.ok(howDev.includes(`${mgmt} or higher`) && !howDev.includes('Message Content Intent'), 'who can post; no warning while the bot reads posts');
    assert.ok(textOf(body(sHot.sent.at(-1))).includes('no channel with this name'), 'hot-fix has no twin in the community server');
    const firstHowto = db.changelog.howto[sDev.id];
    assert.ok(firstHowto && sDev.lastMessageId === firstHowto);
    assert.equal(elsewhere.sent.length, 0);

    // management types a post with a picture, @everyone, a staff role and a staff channel
    const picture = { id: snow(), url: `http://127.0.0.1:${fxPort}/icon.png`, name: 'cars.png', contentType: 'image/png', size: 68 };
    const before = [staffLog().length, hooks.hits.length];
    const actionsBefore = staffActions().length;
    const m1 = await say(typed(manager, sDev, `## New cars\n- 5 new cars @everyone\n- ask ${mgmt} in <#${sHot.id}>`, [picture]));
    assert.equal(devUpdates.sent.length, 1, 'posted once, in the channel of the same name');
    const p1 = devUpdates.sent[0];
    const t1 = textOf(check(p1, 'development post'));
    assert.ok(t1.includes('## New cars') && t1.includes('5 new cars @everyone') && t1.includes('Posted by'), 'what was typed');
    assert.ok(t1.includes(`@${mgmt.name}`) && !t1.includes(`<@&${mgmt.id}>`), 'a staff role becomes its name');
    assert.ok(t1.includes('#🛠️》hot-fix') && !t1.includes(`<#${sHot.id}>`), 'a staff channel becomes its name');
    assert.deepEqual(p1.allowedMentions, { parse: ['everyone'], users: [] });
    assert.equal(p1.files?.[0]?.name, 'media-1.png');
    assert.ok(Buffer.isBuffer(p1.files[0].attachment), 'the main bot uploads the picture itself');
    assert.ok(!/<:p_\w+:7\d+>/.test(JSON.stringify(body(p1))), 'no staff-bot emojis in the main bot\'s post');
    assert.ok(m1.reacted.includes('✅'), '✅ under the post');
    const rec = db.changelog.relayed[m1.id];
    assert.ok(rec?.messageId && rec.channelId === devUpdates.id && rec.pinged === '@everyone');
    await waitFor(() => loggedSince(before, 'Development Post'));
    assert.ok(!staffActions().slice(actionsBefore).some((t) => t.includes('Development Post')), 'not in 👮》staff-actions');

    // the how-to goes back to the bottom once it's quiet
    await changelog.howtosSettled(staffClient);
    const secondHowto = db.changelog.howto[sDev.id];
    assert.ok(secondHowto !== firstHowto && sDev.lastMessageId === secondHowto && !sDev.messages.cache.has(firstHowto), 'a new copy at the bottom, the old one gone');

    // edited in the staff Discord: changed there too (no new ping, the picture stays); a link preview alone changes nothing
    const edits = devUpdates.edits.length;
    m1.content = '## New cars\n- 6 new cars';
    await staffEmit(Events.MessageUpdate, { ...m1, content: 'old' }, m1);
    assert.equal(devUpdates.edits.length, edits + 1);
    const e1 = devUpdates.edits.at(-1);
    assert.ok(textOf(check(e1, 'edited development post', { kept: ['media-1.png'] })).includes('6 new cars'));
    assert.deepEqual(e1.allowedMentions, { parse: [] }, 'an edit never pings');
    await staffEmit(Events.MessageUpdate, m1, m1);
    assert.equal(devUpdates.edits.length, edits + 1, 'nothing changed: not edited again');

    // a note for staff (//), someone below management, a channel with no twin: nothing is posted
    const note = await say(typed(manager, sDev, '// just a note for staff'));
    assert.equal(note.replies.length, 0);
    const low = await say(typed(helper, sDev, 'hello'));
    assert.ok(textOf(body(low.replies[0])).includes('can post here'));
    const lost = await say(typed(manager, sHot, 'Fixed the garage'));
    assert.ok(textOf(body(lost.replies[0])).includes('no **hot-fix** channel'));
    assert.equal(devUpdates.sent.length, 1);

    // deleted in the staff Discord: it comes down in the community server too
    const before2 = [staffLog().length, hooks.hits.length];
    await staffEmit(Events.MessageDelete, { id: m1.id, channelId: sDev.id, channel: sDev, partial: true, client: staffClient });
    assert.ok(!devUpdates.messages.cache.has(rec.messageId) && !db.changelog.relayed[m1.id], 'gone there too');
    await waitFor(() => loggedSince(before2, 'Development Post Deleted'));

    // someone deleted the how-to: it comes back
    await changelog.howtosSettled(staffClient);
    const third = db.changelog.howto[sDev.id];
    await staffEmit(Events.MessageDelete, { id: third, channelId: sDev.id, channel: sDev, partial: true, client: staffClient });
    await changelog.howtosSettled(staffClient);
    assert.ok(db.changelog.howto[sDev.id] && db.changelog.howto[sDev.id] !== third, 'put back');

    // without Message Content Intent the bot sees an empty message: it says what to switch on (not every time)
    staffClient.options = { intents: new IntentsBitField([GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages]) };
    const blind = await say(typed(manager, sDev, ''));
    assert.ok(textOf(body(blind.replies[0])).includes('Message Content Intent'));
    const blind2 = await say(typed(manager, sDev, ''));
    assert.equal(blind2.replies.length, 0, 'not every time');
    await changelog.howtosSettled(staffClient);
    assert.ok(textOf(body(sDev.sent.at(-1))).includes('Typing doesn\'t work yet'), 'the how-to says so too');
    staffClient.options = { intents: allIntents };

    // /changelog post in a Development channel goes to its twin too
    const as = (mem, opts = {}) => fakeInteraction({ user: mem.user, g: staffGuild, c: staffClient, ...opts });
    let i = as(manager, { channel: sDev });
    await asStaff(() => changelog.onCommand['changelog.post'](i, staffClient));
    i = as(manager, { channel: sDev, fields: { title: 'Hotfix', version: '', changes: 'Fixed the garage' } });
    await asStaff(() => changelog.onComponent.clog(i, staffClient, ['form']));
    assert.ok(textOf(check(i.replies[0], 'preview in a Development channel')).includes('Goes to **#🛠️・dev-updates** in **Da Trenches**'));
    i = as(manager, { kind: 'button' });
    await asStaff(() => changelog.onComponent.clog(i, staffClient, ['post']));
    assert.equal(devUpdates.sent.length, 2, 'posted in dev-updates, not in the changelog channel');
    assert.ok(textOf(check(devUpdates.sent[1], 'changelog in dev-updates')).includes('Fixed the garage'));

    // /changelog setup poster_role: who may type in the Development channels follows the rank
    const lower = staffRoleNamed('moderator (dev test)', 1);
    madeRoles.push(lower);
    sDev.permissionOverwrites.cache.set(lower.id, { id: lower.id, allow: new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]), deny: new PermissionsBitField() });
    sDev.permissionOverwrites.cache.set(mgmt.id, { id: mgmt.id, allow: new PermissionsBitField([PermissionFlagsBits.ViewChannel]), deny: new PermissionsBitField() });
    i = as(staffAdmin, { options: { poster_role: mgmt } });
    await asStaff(() => changelog.onCommand['changelog.setup'](i, staffClient));
    assert.ok(textOf(check(i.replies[0], 'settings with Development')).includes('Development channels:** 2'));
    await waitFor(() => sDev.permissionOverwrites.edits.some(([r]) => r === lower));
    const rowFor = (r) => sDev.permissionOverwrites.edits.find(([x]) => x === r)?.[1];
    assert.deepEqual(rowFor(lower), { SendMessages: false }, 'a rank below only reads');
    assert.deepEqual(rowFor(mgmt), { ViewChannel: true, SendMessages: true }, 'the posting rank can type');

    // a ping role typed by its name pings it in the community server (not in the middle of a word or an email address)
    const m2 = await say(typed(manager, sDev, 'Map update for @Dev Changes!\nNot pings: @dev changes2, me@dev changes'));
    const p2 = devUpdates.sent.at(-1);
    assert.ok(textOf(check(p2, 'development post with a role ping')).includes(`Map update for <@&${devPing.id}>!\nNot pings: @dev changes2, me@dev changes`));
    assert.deepEqual(p2.allowedMentions, { parse: [], users: [], roles: [devPing.id] });
    assert.equal(db.changelog.relayed[m2.id]?.pinged, '@dev changes');
  } finally {
    await changelog.howtosSettled(staffClient).catch(() => null);
    for (const ch of made) {
      ch.guild.channels.cache.delete(ch.id);
      (ch.guild === guild ? channels : staffChannels).delete(ch.id);
    }
    for (const r of madeRoles) staffGuild.roles.cache.delete(r.id);
    for (const r of mainRoles) guild.roles.cache.delete(r.id);
    delete staffClient.on;
    delete staffClient.options;
    logs.logsBotReady(staffClient);
    Object.assign(db.changelog, savedChangelog);
  }
});

// ── Staff applications (panel: main bot • applications: staff bot) ──
const staffApps = await import('../src/staffApps.js');
const sa = {}; // what the staff application tests share
/** A button or menu in a message, by its custom_id */
const componentIn = (b, id) => {
  let hit = null;
  const walk = (c) => {
    if (c?.custom_id === id) hit = c;
    (c?.components ?? []).forEach(walk);
    if (c?.accessory) walk(c.accessory);
  };
  (b.components ?? []).forEach(walk);
  return hit;
};
const sappr = (i, ...args) => asStaff(() => staffApps.staffSide.onComponent.sappr(i, staffClient, args)); // in the staff Discord
const sapp = (i, ...args) => staffApps.mainSide.onComponent.sapp(i, client, args); // in the community server
/** Someone in the staff Discord pressing a button on the open/close card (or a form sent from it) */
const onCard = (m, opts = {}) => fakeInteraction({
  user: m.user, g: staffGuild, c: staffClient, messageId: db.staffApps.controlMessageId, ...opts,
});
const MAIN_EMOJI = /<:p_\w+:8\d+>/;
const STAFF_EMOJI = /<:p_\w+:7\d+>/;
const ANSWERS = {
  q0: '19, GMT', q1: 'Tyrone Banks, 3 months', q2: 'Admin on two RP servers for a year', q3: 'I want to help the city grow', q4: 'Check the clips, then warn or ban',
};

await test('staff applications: the first start posts a closed panel in #staff-application, and the staff Discord gets 📝》staff-applications with an open/close card', async () => {
  sa.saved = JSON.parse(JSON.stringify(db.staffApps));
  sa.savedRequests = db.staffVerify.requestsChannelId;
  sa.made = [];
  logs.logsBotReady(staffClient, { main: client });
  sa.mgmt = staffVerify.managementRoleIn(staffGuild) ?? staffRoleNamed('management', 10);
  sa.manager = fakeMember(fakeUser(), { roles: [sa.mgmt], position: sa.mgmt.position, g: staffGuild });
  sa.helper = fakeMember(fakeUser(), { position: 2, g: staffGuild });
  // the staff Discord: 「🛡️」Staff Team with 📥》staff-requests, which only management (and the bot) can see
  sa.team = fakeChannel(undefined, '「🛡️」Staff Team', ChannelType.GuildCategory, staffGuild);
  sa.requests = fakeChannel(undefined, '📥》staff-requests', ChannelType.GuildText, staffGuild);
  sa.requests.parentId = sa.team.id;
  sa.requests.permissionOverwrites.cache.set(STAFF_GUILD, {
    id: STAFF_GUILD, type: OverwriteType.Role, allow: new PermissionsBitField(), deny: new PermissionsBitField([PermissionFlagsBits.ViewChannel]),
  });
  sa.requests.permissionOverwrites.cache.set(sa.mgmt.id, {
    id: sa.mgmt.id, type: OverwriteType.Role, allow: new PermissionsBitField([PermissionFlagsBits.ViewChannel]), deny: new PermissionsBitField(),
  });
  db.staffVerify.requestsChannelId = sa.requests.id;
  sa.made.push(sa.team, sa.requests);

  await staffApps.mainSide.ready(client);
  assert.equal(db.staffApps.autoPosted, false, 'no staff-application channel yet: nothing posted, tried again next start');
  assert.equal(db.staffApps.reviewChannelId, null, 'and nothing made in the staff Discord');

  sa.panelCh = fakeChannel(undefined, '📋・staff-application');
  sa.made.push(sa.panelCh);
  await staffApps.mainSide.ready(client);
  assert.equal(sa.panelCh.sent.length, 1);
  const panel = check(sa.panelCh.sent[0], 'staff application panel');
  assert.ok(textOf(panel).includes('Staff Applications') && textOf(panel).includes('Applications are closed'), 'posted closed');
  const apply = componentIn(panel, 'sapp:apply');
  assert.ok(apply.disabled && apply.label === 'Applications closed', 'the Apply button is greyed out');
  assert.ok(MAIN_EMOJI.test(JSON.stringify(panel)) && !STAFF_EMOJI.test(JSON.stringify(panel)), 'the main bot\'s emojis');
  assert.deepEqual([db.staffApps.channelId, db.staffApps.open, db.staffApps.autoPosted], [sa.panelCh.id, false, true]);

  sa.review = staffChannels.get(db.staffApps.reviewChannelId);
  assert.equal(sa.review?.name, '📝》staff-applications');
  sa.made.push(sa.review);
  assert.equal(sa.review.parentId, sa.team.id, 'next to 📥》staff-requests');
  assert.deepEqual(sa.review.createdWith.map((o) => o.id), [STAFF_GUILD, sa.mgmt.id, staffClient.user.id], 'the same permissions as 📥》staff-requests, plus the bot');
  const control = check(sa.review.sent[0], 'open/close card');
  const ct = textOf(control);
  assert.ok(ct.includes('Closed:') && ct.includes(`https://discord.com/channels/${GUILD}/${sa.panelCh.id}/${db.staffApps.messageId}`), 'closed, with a link to the panel');
  assert.ok(componentIn(control, 'sappr:open') && componentIn(control, 'sappr:questions') && componentIn(control, 'sappr:preview'));
  assert.ok(STAFF_EMOJI.test(JSON.stringify(control)) && !MAIN_EMOJI.test(JSON.stringify(control)), 'the staff bot\'s emojis');
  assert.equal(db.staffApps.controlMessageId, sa.review.lastMessageId);

  // a restart: both are redrawn in place, nothing new is made
  await staffApps.mainSide.ready(client);
  await asStaff(() => staffApps.staffSide.ready(staffClient));
  assert.equal(sa.panelCh.sent.length, 1);
  assert.ok(sa.panelCh.edits.length >= 1, 'the panel is redrawn');
  assert.equal(sa.review.sent.length, 1);
  assert.ok(sa.review.edits.length >= 2, 'the card is redrawn');
  assert.equal([...staffChannels.values()].filter((c) => c.name === '📝》staff-applications').length, 1, 'one channel');
});

await test('staff applications: management opens them, a member applies, and the application lands in the staff Discord (one at a time)', async () => {
  // below management: refused
  let i = onCard(sa.helper);
  await sappr(i, 'open');
  assert.ok(textOf(body(i.replies[0])).includes(`Only ${sa.mgmt} or higher can open, close or change staff applications`));
  assert.equal(db.staffApps.open, false);

  // management opens them: the card says so, and the panel's Apply button lights up
  const edits = sa.panelCh.edits.length;
  i = onCard(sa.manager);
  await sappr(i, 'open');
  const card = check(i.updates[0], 'card after Open');
  assert.ok(textOf(card).includes('Open:') && textOf(card).includes(`Opened by <@${sa.manager.id}>`) && componentIn(card, 'sappr:close'));
  assert.equal(db.staffApps.open, true);
  assert.equal(sa.panelCh.edits.length, edits + 1);
  const panel = check(sa.panelCh.edits.at(-1), 'panel after Open');
  assert.ok(textOf(panel).includes('Applications are open') && textOf(panel).includes('answer 5 questions'));
  const apply = componentIn(panel, 'sapp:apply');
  assert.ok(!apply.disabled && apply.label === 'Apply');

  // a member applies: the form…
  sa.applicant = chatter();
  i = fakeInteraction({ user: sa.applicant.user });
  await sapp(i, 'apply');
  const form = i.modals[0].toJSON();
  assert.equal(form.custom_id, 'sapp:send');
  assert.equal(form.title, 'Da Trenches staff application');
  assert.equal(JSON.stringify(form).match(/"custom_id":"q\d"/g).length, 5);

  // …then the application in 📝》staff-applications, posted by the staff bot
  const oldCard = db.staffApps.controlMessageId;
  const sent = sa.review.sent.length;
  i = fakeInteraction({ user: sa.applicant.user, fields: ANSWERS });
  await sapp(i, 'send');
  assert.ok(textOf(check(i.edits[0], 'application sent')).includes('Application sent'));
  assert.equal(i.deferOptions?.flags, MessageFlags.Ephemeral, 'only they see it');
  const appMsg = check(sa.review.sent[sent], 'staff application card');
  const at = textOf(appMsg);
  assert.ok(at.includes('Staff Application #1') && at.includes(`<@${sa.applicant.id}>`) && at.includes('Tyrone Banks, 3 months') && at.includes('Check the clips'), 'who, and every answer');
  assert.ok(at.includes('First application') && at.includes('joined the community server'));
  assert.ok(componentIn(appMsg, 'sappr:accept:1') && componentIn(appMsg, 'sappr:deny:1'));
  assert.ok(STAFF_EMOJI.test(JSON.stringify(appMsg)) && !MAIN_EMOJI.test(JSON.stringify(appMsg)), 'with the staff bot\'s emojis');
  assert.equal(db.staffApps.apps[1].status, 'pending');
  // the open/close card went back to the bottom, with the new count
  assert.notEqual(db.staffApps.controlMessageId, oldCard);
  assert.ok(!sa.review.messages.cache.has(oldCard), 'the old card is gone');
  assert.equal(db.staffApps.controlMessageId, sa.review.lastMessageId);
  assert.ok(textOf(check(sa.review.sent.at(-1), 'card at the bottom')).includes('Waiting:** 1'));

  // one at a time
  i = fakeInteraction({ user: sa.applicant.user });
  await sapp(i, 'apply');
  assert.equal(i.modals.length, 0);
  assert.ok(textOf(body(i.replies[0])).includes('Your application is in review'));
});

await test('staff applications: Accept and Deny (management or higher) DM the applicant through the main bot; a wait after a denial; a deleted card frees them; Close greys the button out', async () => {
  // below management: refused
  let i = onCard(sa.helper);
  await sappr(i, 'accept', '1');
  assert.ok(textOf(body(i.replies[0])).includes('can accept or deny staff applications'));
  assert.equal(db.staffApps.apps[1].status, 'pending');

  // Accept: the card says who, and the main bot DMs them
  const dmsBefore = dms.length;
  i = onCard(sa.manager);
  await sappr(i, 'accept', '1');
  const accepted = textOf(check(i.edits[0], 'accepted card'));
  assert.ok(accepted.includes(`Accepted** by <@${sa.manager.id}>`) && accepted.includes('they got a DM'));
  assert.equal(db.staffApps.apps[1].status, 'accepted');
  const dm = dms.slice(dmsBefore).find((d) => d.to === sa.applicant.id);
  assert.ok(textOf(check(dm.payload, 'accepted DM')).includes('Your staff application was accepted'));
  assert.ok(MAIN_EMOJI.test(JSON.stringify(dm.payload)), 'sent by the main bot, with its emojis');
  assert.ok(textOf(check(sa.review.edits.at(-1), 'card after Accept')).includes('Accepted:** 1'), 'the open/close card counts it');

  // an answered one only shows the answer; someone accepted doesn't apply again for a while
  i = onCard(sa.manager);
  await sappr(i, 'deny', '1');
  assert.equal(i.modals.length, 0);
  assert.ok(textOf(check(i.updates[0], 'answered already')).includes('Accepted'));
  i = fakeInteraction({ user: sa.applicant.user });
  await sapp(i, 'apply');
  assert.ok(textOf(body(i.replies[0])).includes('You were already accepted'));

  // Deny: an optional reason; the DM says it and when they can apply again, and until then they can't
  const second = chatter();
  await sapp(fakeInteraction({ user: second.user, fields: { ...ANSWERS, q1: 'Lil Tay, 2 days' } }), 'send');
  assert.equal(db.staffApps.apps[2]?.status, 'pending');
  i = onCard(sa.manager);
  await sappr(i, 'deny', '2');
  assert.equal(i.modals[0].toJSON().custom_id, 'sappr:denysave:2');
  i = onCard(sa.manager, { fields: { reason: 'Not enough experience yet' } });
  await sappr(i, 'denysave', '2');
  const denied = textOf(check(i.edits[0], 'denied card'));
  assert.ok(denied.includes(`Denied** by <@${sa.manager.id}>`) && denied.includes('Not enough experience yet'));
  const dt = textOf(check(dms.slice(dmsBefore).find((d) => d.to === second.id).payload, 'denied DM'));
  assert.ok(dt.includes('wasn\'t accepted') && dt.includes('Not enough experience yet') && dt.includes('You can apply again <t:'));
  i = fakeInteraction({ user: second.user });
  await sapp(i, 'apply');
  assert.ok(textOf(body(i.replies[0])).includes('Not yet') && i.modals.length === 0);

  // an application whose card was deleted in the staff Discord no longer counts: they can apply again
  const third = chatter();
  await sapp(fakeInteraction({ user: third.user, fields: ANSWERS }), 'send');
  const app3 = db.staffApps.apps[3];
  await sa.review.messages.delete(app3.reviewMessageId);
  i = fakeInteraction({ user: third.user });
  await sapp(i, 'apply');
  assert.equal(i.modals.length, 1, 'the form again');
  assert.equal(app3.status, 'removed');

  // Close: the Apply button is greyed out again, and nobody can apply or send
  i = onCard(sa.manager);
  await sappr(i, 'close');
  assert.ok(textOf(check(i.updates[0], 'card after Close')).includes('Closed:'));
  const closed = check(sa.panelCh.edits.at(-1), 'panel after Close');
  assert.ok(textOf(closed).includes('Applications are closed') && componentIn(closed, 'sapp:apply').disabled);
  i = fakeInteraction({ user: chatter().user });
  await sapp(i, 'apply');
  assert.ok(textOf(body(i.replies[0])).includes('Applications are closed') && i.modals.length === 0);
  i = fakeInteraction({ user: chatter().user, fields: ANSWERS });
  await sapp(i, 'send');
  assert.ok(textOf(body(i.replies[0])).includes('closed while you were writing'));
});

await test('staff applications: edit the questions, preview the form, /setup staffapps in the community server and in the staff Discord', async () => {
  try {
    // Edit questions: the form shows the ones in use
    let i = onCard(sa.manager);
    await sappr(i, 'questions');
    const qform = JSON.stringify(i.modals[0].toJSON());
    assert.ok(qform.includes('"custom_id":"sappr:qsave"') && qform.includes('How old are you, and what is your timezone?'));
    i = onCard(sa.manager, { fields: { q0: 'How old are you?', q1: 'Why should we pick you?' } });
    await sappr(i, 'qsave');
    assert.deepEqual(db.staffApps.questions.map((q) => q.label), ['How old are you?', 'Why should we pick you?']);
    assert.ok(textOf(check(i.updates[0], 'card after questions')).includes('2 questions'));

    // Preview: the form, then what management would see (nothing is sent)
    i = onCard(sa.manager);
    await sappr(i, 'preview');
    assert.equal(i.modals[0].toJSON().custom_id, 'sappr:previewsend');
    const sent = sa.review.sent.length;
    i = onCard(sa.manager, { fields: { q0: '22', q1: 'I know the rules' } });
    await sappr(i, 'previewsend');
    const pv = textOf(check(i.replies[0], 'preview'));
    assert.ok(i.replies[0].flags & MessageFlags.Ephemeral);
    assert.ok(pv.includes('Nothing was sent') && pv.includes('I know the rules'));
    assert.equal(sa.review.sent.length, sent);

    // /setup staffapps in the community server: open them with a 3 day wait, then move the panel
    const boss = chatter({ perms: [PermissionFlagsBits.ManageGuild] });
    i = fakeInteraction({ user: boss.user, options: { open: true, wait_days: 3 } });
    await staffApps.mainSide.onCommand['setup.staffapps'](i, client);
    const st = textOf(check(i.edits[0], '/setup staffapps'));
    assert.ok(st.includes('Open:') && st.includes('Applications go to** #📝》staff-applications in **DTRZ Staff**') && st.includes('**@management** or higher'));
    assert.deepEqual([db.staffApps.open, db.staffApps.waitDays], [true, 3]);
    assert.ok(textOf(check(sa.panelCh.edits.at(-1), 'panel after /setup')).includes('3 days later'));
    const moved = fakeChannel(undefined, 'apply-for-staff');
    sa.made.push(moved);
    const oldPanel = db.staffApps.messageId;
    i = fakeInteraction({ user: boss.user, options: { channel: moved } });
    await staffApps.mainSide.onCommand['setup.staffapps'](i, client);
    assert.ok(textOf(check(i.edits[0], '/setup staffapps channel:')).includes(`The panel is posted in <#${moved.id}>`));
    assert.equal(db.staffApps.channelId, moved.id);
    assert.equal(moved.sent.length, 1);
    assert.ok(!sa.panelCh.messages.cache.has(oldPanel), 'the old panel is removed');

    // /setup staffapps in the staff Discord: applications go somewhere else, the card moves with them
    const other = fakeChannel(undefined, 'mgmt-apps', ChannelType.GuildText, staffGuild);
    sa.made.push(other);
    const oldCard = db.staffApps.controlMessageId;
    i = fakeInteraction({ user: staffAdmin.user, g: staffGuild, c: staffClient, options: { channel: other } });
    await asStaff(() => staffApps.staffSide.onCommand['setup.staffapps'](i, staffClient));
    const rt = textOf(check(i.edits[0], 'staff /setup staffapps'));
    assert.ok(rt.includes('Staff applications go here now') && rt.includes('Everyone can see'), 'and a warning: everyone can read that channel');
    assert.equal(db.staffApps.reviewChannelId, other.id);
    assert.equal(other.sent.length, 1);
    assert.ok(!sa.review.messages.cache.has(oldCard), 'the old card is removed');

    // the panel's channel is deleted: forgotten (/setup staffapps channel: posts it again)
    staffApps.mainSide.register(client);
    await moved.delete();
    assert.equal(db.staffApps.channelId, null);
  } finally {
    for (const ch of sa.made ?? []) {
      ch.guild.channels.cache.delete(ch.id);
      (ch.guild === guild ? channels : staffChannels).delete(ch.id);
    }
    db.staffVerify.requestsChannelId = sa.savedRequests;
    if (sa.saved) db.staffApps = sa.saved;
    logs.logsBotReady(staffClient);
  }
});

// ── 13. Faction bot (red) ─────────────────────────────────────
const fSetup = await import('../src/faction/setup.js');
const fGangs = await import('../src/faction/gangs.js');
const fTickets = await import('../src/faction/tickets.js');
const fVerify = await import('../src/faction/verify.js');
const fHelp = await import('../src/faction/help.js');
const fBlocks = await import('../src/faction/blocks.js');
const { factionModules } = await import('../src/modules.js');
const RED_COUNT = emojis.emojiNames('red').length; // every PNG in assets/emojis-red
const factionApp = makeApp(600000000000000000n);
const factionClient = {
  user: {
    id: '777777777777777777', tag: 'Da Trenches Factions#0001', username: 'Da Trenches Factions', bot: true,
    displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/3.png', setPresence: () => null, toString: () => '<@777777777777777777>',
  },
  application: { fetch: async () => factionApp },
  guilds: { cache: new Collection([[GUILD, guild]]) },
  channels: { cache: channels, fetch: async (id) => channels.get(id) ?? Promise.reject(Object.assign(new Error('Unknown Channel'), { code: 10003 })) },
  users: { fetch: async (id) => guild.members.cache.get(id)?.user ?? fakeUser(id) },
  on: client.on, // both bots are in the community server, so both get its events
};
const asFaction = (fn) => emojis.withEmojiSet('faction', fn); // how the real router runs faction-bot interactions
const fi = (member, opts = {}) => fakeInteraction({ user: member.user, member, c: factionClient, ...opts });
const logged = (type, text) => waitFor(() => (staffChannels.get(db.logs[type]?.channelId)?.sent ?? []).some((p) => textOf(body(p)).includes(text)));

// the faction bot makes roles, and categories with channels for each gang (gangs made before had a forum with posts)
guild.roles.create = async (opts) => {
  const r = fakeRole(snow(), opts.name, opts.permissions ?? [], 2);
  r.colors = opts.colors ?? null;
  r.setName = async (n) => { r.name = n; return r; };
  r.delete = async () => {
    guild.roles.cache.delete(r.id);
    await emit(Events.GuildRoleDelete, r);
  };
  return r;
};
const createChannel = guild.channels.create;
guild.channels.create = async (opts) => {
  const ch = await createChannel(opts);
  ch.edit = async (o) => {
    ch.editedWith = [...(ch.editedWith ?? []), o];
    if (o.name !== undefined) ch.name = o.name;
    if (o.parent !== undefined) ch.parentId = o.parent;
    return ch;
  };
  if (opts.type === ChannelType.GuildForum) {
    ch.posts = []; // newest first, like Discord lists them
    ch.threads = {
      create: async ({ name, message }) => {
        const t = fakeChannel(snow(), name, ChannelType.PublicThread);
        Object.assign(t, { parentId: ch.id, starter: message, archived: false });
        t.setArchived = async (v) => { t.archived = v; return t; };
        ch.posts.unshift(t);
        return t;
      },
    };
  }
  return ch;
};
guild.channels.setPositions = async (list) => { // the order of the categories, after a gang's category is made
  guild.channels.positions = list;
  return guild;
};

const fAdmin = fakeMember(fakeUser(), { perms: [PermissionFlagsBits.Administrator], position: 50 });
const factionStaffRole = fakeRole(snow(), 'Faction Staff', [PermissionFlagsBits.ManageMessages], 10);
const fStaff = fakeMember(fakeUser(), { roles: [factionStaffRole], position: 10 });
const gangLeader = chatter();
const gangMembers = [chatter(), chatter(), chatter(), chatter()];
let vagos = null;

await test('faction bot: its own red emojis (plus a red copy for the staff bot), red cards and the red banner', async () => {
  for (const m of factionModules) m.register?.(factionClient);
  const res = await emojis.syncEmojis(factionClient, { set: 'faction' });
  assert.equal(res.total, RED_COUNT + 1, 'every red icon + the red logo');
  assert.ok(factionApp.emojis.created.every((n) => n.startsWith('r_')), 'only red emojis on the faction bot');
  assert.match(asFaction(() => emojis.e('flag')), /^<:r_flag:6\d+>$/);
  assert.match(asFaction(() => emojis.e('logo')), /^<:r_logo:6\d+>$/, 'the red logo in its brand line');
  assert.match(emojis.e('flag'), /^<:p_flag:8\d+>$/, 'the main bot keeps purple');
  const staffRed = await emojis.syncEmojis(staffClient, { set: 'logs', palettes: ['red'] });
  assert.equal(staffRed.total, RED_COUNT + 1);
  // a faction log is built by the faction bot and posted by the staff bot: same red icons, the staff bot's copy
  const json = asFaction(() => new ui.Card().title('Gangs', 'flag').build().toJSON());
  assert.equal(json.accent_color, ui.Red.primary);
  assert.match(JSON.stringify(emojis.retarget(json, 'logs')), /<:r_flag:7\d+>/);
  assert.equal(new ui.Card().build().toJSON().accent_color, ui.Colors.primary, 'the other bots stay purple');
  assert.equal(asFaction(() => ui.notice('error', 'x', 'y').build().toJSON()).accent_color, ui.Red.blood);
  assert.deepEqual(asFaction(() => new ui.Card().banner()).files.map((f) => f.name), ['banner-red.png']);
});

await test('faction setup: /faction → Setup; quick setup makes the roles, channels and red panels; staff and gang member roles; tiers & strikes', async () => {
  const f = db.faction;
  // /faction: the staff panel. Admins (Manage Server) also get Setup and Server layout.
  const panel = fi(fAdmin);
  await asFaction(() => fGangs.onCommand.faction(panel, factionClient));
  const pc = check(panel.replies[0], '/faction (admin)');
  assert.ok(panel.replies[0].flags & MessageFlags.Ephemeral);
  assert.equal(pc.components[0].accent_color, ui.Red.primary);
  for (const id of ['gang:create', 'gang:list:s', 'fsetup:open', 'flayout:preview']) assert.ok(JSON.stringify(pc).includes(`"custom_id":"${id}"`), `the staff panel has ${id}`);

  const open = fi(fAdmin, { ephemeralMessage: true });
  await asFaction(() => fSetup.onComponent.fsetup(open, factionClient, ['open']));
  const card = check(open.updates[0], 'faction setup');
  assert.ok(textOf(card).includes('New here?'));
  assert.equal(card.components[0].accent_color, ui.Red.primary);
  for (const id of ['flayout:preview', 'fsetup:quick', 'fsetup:limits', 'fsetup:staff', 'fsetup:mrole', 'fsetup:verify', 'gang:staff']) {
    assert.ok(JSON.stringify(card).includes(`"custom_id":"${id}"`), `setup has ${id}`);
  }
  const notAdmin = fi(fStaff);
  await asFaction(() => fSetup.onComponent.fsetup(notAdmin, factionClient, ['open']));
  assert.ok(textOf(body(notAdmin.replies[0])).includes('Manage Server'));
  assert.ok(!textOf(card).includes('Server Members Intent'), 'no intent warning when it is on');
  const back = fi(fAdmin, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(back, factionClient, ['staff']));
  assert.ok(textOf(check(back.updates[0], 'back to the staff panel')).includes('Faction staff panel'));

  // Server Members Intent switched off in the developer portal: the bot started without it, and setup says so
  const realClient = guild.client;
  guild.client = { ...(realClient ?? {}), options: { intents: new IntentsBitField([GatewayIntentBits.Guilds]) } };
  try {
    const noIntent = fi(fAdmin);
    await asFaction(() => fSetup.onComponent.fsetup(noIntent, factionClient, ['open']));
    assert.ok(textOf(check(noIntent.replies[0], 'setup without the members intent')).includes('Server Members Intent is off'));
    await fGangs.ready({ options: guild.client.options, guilds: { cache: new Collection([[GUILD, { members: { fetch: () => assert.fail('must not ask for the member list without the intent') } }]]) } });
  } finally {
    guild.client = realClient;
  }

  const quick = fi(fAdmin);
  await asFaction(() => fSetup.onComponent.fsetup(quick, factionClient, ['quick']));
  assert.ok(textOf(check(quick.edits[0], 'setup after quick setup')).includes('Quick setup done'));
  assert.equal(guild.roles.cache.get(f.leaderRoleId)?.name, 'Gang Leader');
  assert.equal(guild.roles.cache.get(f.verify.roleId)?.name, 'Faction Verified');
  const nameOf = (id) => channels.get(id)?.name;
  assert.equal(nameOf(f.verify.channelId), '✅》verify');
  assert.equal(nameOf(f.tickets.apply.channelId), '📝》gang-applications');
  assert.equal(nameOf(f.tickets.support.channelId), '🎫》faction-support');
  assert.equal(nameOf(f.strikesChannelId), '⚠️》gang-strikes');
  assert.equal(nameOf(channels.get(f.strikesChannelId).parentId), '「🏴」Factions');
  assert.ok(channels.get(f.strikesChannelId).createdWith.find((o) => o.id === GUILD).deny.includes(PermissionFlagsBits.SendMessages), 'only the bot posts there');
  for (const [label, slot] of [['application panel', f.tickets.apply], ['support panel', f.tickets.support], ['verify panel', f.verify]]) {
    const msg = channels.get(slot.channelId).messages.cache.get(slot.messageId);
    const b = check(msg.payload, label);
    assert.equal(b.components[0].accent_color, ui.Red.primary, `${label} is red`);
    assert.deepEqual(msg.payload.files.map((x) => x.name), ['banner-red.png'], `${label} has the red banner`);
    assert.ok(!JSON.stringify(b).includes('<:p_'), `${label} uses the red emojis`);
  }
  const again = fi(fAdmin);
  await asFaction(() => fSetup.onComponent.fsetup(again, factionClient, ['quick']));
  assert.ok(textOf(body(again.edits[0])).includes('Everything was already set up'));

  // the gang member role (for gang-only channels): not the verified role, not a role with staff permissions
  const memberRole = fakeRole(snow(), 'Gang Member', [], 2);
  const wrongPick = fi(fAdmin, { values: [f.verify.roleId] });
  await asFaction(() => fSetup.onComponent.fsetup(wrongPick, factionClient, ['mrole']));
  assert.ok(textOf(body(wrongPick.updates[0])).includes('only gang members get'));
  const staffy = fi(fAdmin, { values: [factionStaffRole.id] });
  await asFaction(() => fSetup.onComponent.fsetup(staffy, factionClient, ['mrole']));
  assert.ok(textOf(body(staffy.updates[0])).includes('staff permissions'));
  const mrole = fi(fAdmin, { values: [memberRole.id] });
  await asFaction(() => fSetup.onComponent.fsetup(mrole, factionClient, ['mrole']));
  assert.equal(f.memberRoleId, memberRole.id);
  assert.ok(textOf(check(mrole.edits[0], 'setup after the member role')).includes('Everyone in a gang gets'));

  // faction staff roles (never a role the bot hands out)
  for (const handedOut of [f.verify.roleId, memberRole.id]) {
    const bad = fi(fAdmin, { values: [handedOut] });
    await asFaction(() => fSetup.onComponent.fsetup(bad, factionClient, ['staff']));
    assert.ok(textOf(body(bad.updates[0])).includes('hands out'));
  }
  const pick = fi(fAdmin, { values: [factionStaffRole.id] });
  await asFaction(() => fSetup.onComponent.fsetup(pick, factionClient, ['staff']));
  assert.deepEqual(f.staffRoleIds, [factionStaffRole.id]);
  check(pick.edits[0], 'setup after picking the staff role');

  // tiers & strikes
  const form = fi(fAdmin);
  await asFaction(() => fSetup.onComponent.fsetup(form, factionClient, ['limits']));
  assert.ok(JSON.stringify(form.modals[0].toJSON()).includes('Tier 1 = 6'), 'the form shows the current tiers');
  const badTiers = fi(fAdmin, { fields: { tiers: 'Tier 1 = 5\nTier 2 = 3', limit: '3', days: '0' } });
  await asFaction(() => fSetup.onComponent.fsetup(badTiers, factionClient, ['limitsave']));
  assert.ok(textOf(body(badTiers.updates[0])).includes('fewer members'));
  const tiers = fi(fAdmin, { fields: { tiers: 'Tier 1 = 3\nTier 2 = 5\nTier 3 = 8', limit: '3', days: '0' } });
  await asFaction(() => fSetup.onComponent.fsetup(tiers, factionClient, ['limitsave']));
  assert.deepEqual(f.levels, [{ name: 'Tier 1', cap: 3 }, { name: 'Tier 2', cap: 5 }, { name: 'Tier 3', cap: 8 }]);
  assert.equal(f.strikeLimit, 3);
  const applyMsg = channels.get(f.tickets.apply.channelId).messages.cache.get(f.tickets.apply.messageId);
  assert.ok(textOf(body(applyMsg.payload)).includes('Tier 3 (8)'), 'the application panel shows the new tiers');
});

await test('faction: /faction → Create a gang makes the gang role, its own category with every channel and a voice channel; /gang → Add members up to the tier limit; Promote', async () => {
  const f = db.faction;
  const no = fi(gangLeader);
  await asFaction(() => fGangs.onCommand.faction(no, factionClient));
  assert.ok(textOf(body(no.replies[0])).includes('Only faction staff'));
  const noButton = fi(gangLeader, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(noButton, factionClient, ['create']));
  assert.ok(textOf(body(noButton.replies[0])).includes('Only faction staff'));
  assert.equal(noButton.modals.length, 0);

  // faction staff without Manage Server: the panel without Setup; Create a gang opens a form (name, leader menu, colour)
  const staffPanel = fi(fStaff);
  await asFaction(() => fGangs.onCommand.faction(staffPanel, factionClient));
  const sp = JSON.stringify(check(staffPanel.replies[0], '/faction (faction staff)'));
  assert.ok(sp.includes('"custom_id":"gang:create"') && !sp.includes('fsetup:open'), 'Setup is for Manage Server only');
  const createBtn = fi(fStaff, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(createBtn, factionClient, ['create']));
  const form = createBtn.modals[0].toJSON();
  assert.equal(form.custom_id, 'gang:createform');
  assert.ok(JSON.stringify(form).includes('"custom_id":"leader"') && JSON.stringify(form).includes('"type":5'), 'the leader is picked from a user menu');
  const submit = (member, fields, leader) => fi(member, {
    ephemeralMessage: true, fields: { name: '', color: '', ...fields }, selected: leader ? { leader: [leader] } : null,
  });
  const badColor = submit(fStaff, { name: 'Los Vagos', color: 'red' }, gangLeader.user);
  await asFaction(() => fGangs.onComponent.gang(badColor, factionClient, ['createform']));
  assert.ok(textOf(body(badColor.updates[0])).includes('hex code'));
  const noLeader = submit(fStaff, { name: 'Los Vagos' }, null);
  await asFaction(() => fGangs.onComponent.gang(noLeader, factionClient, ['createform']));
  assert.ok(textOf(body(noLeader.updates[0])).includes('Pick the gang\'s leader'));
  assert.ok(!Object.values(f.gangs).length, 'nothing made yet');

  // making a channel fails halfway: clear message, nothing left behind (the role and every channel made are deleted)
  const working = guild.channels.create;
  const madeThen = [];
  guild.channels.create = async (opts) => {
    if (opts.name === '📸︱media') throw new Error('Missing Permissions');
    const ch = await working(opts);
    madeThen.push(ch);
    return ch;
  };
  try {
    const halfway = submit(fStaff, { name: 'Los Vagos' }, gangLeader.user);
    await asFaction(() => fGangs.onComponent.gang(halfway, factionClient, ['createform']));
    const nt = textOf(body(halfway.edits[0]));
    assert.ok(nt.includes('Not created') && nt.includes('Missing Permissions'), nt);
    assert.ok(!Object.values(f.gangs).some((g) => g.name === 'Los Vagos'), 'nothing is saved');
    assert.ok(![...guild.roles.cache.values()].some((r) => r.name === 'Los Vagos'), 'the role made for it is deleted again');
    assert.ok(madeThen.length === 7 && madeThen.every((c) => c.deleted), 'and the category and channels made before it');
  } finally {
    guild.channels.create = working;
  }
  // Discord allows 500 channels in a server: a gang that wouldn't fit isn't started
  Object.defineProperty(guild.channels.cache, 'size', { get: () => 495, configurable: true });
  try {
    const full = submit(fStaff, { name: 'Los Vagos' }, gangLeader.user);
    await asFaction(() => fGangs.onComponent.gang(full, factionClient, ['createform']));
    assert.ok(textOf(body(full.edits[0])).includes('495 of the 500'));
    assert.ok(!Object.values(f.gangs).length && ![...guild.roles.cache.values()].some((r) => r.name === 'Los Vagos'), 'nothing made');
  } finally {
    delete guild.channels.cache.size;
  }

  const create = submit(fStaff, { name: 'Los Vagos', color: '#FF2D2D' }, gangLeader.user);
  await asFaction(() => fGangs.onComponent.gang(create, factionClient, ['createform']));
  assert.ok(create.deferred, 'making the channels takes a moment');
  const done = check(create.edits[0], 'gang created');
  vagos = Object.values(f.gangs).find((g) => g.name === 'Los Vagos');
  assert.ok(vagos, 'the gang is saved');
  assert.ok(textOf(done).includes('Los Vagos is ready'));
  assert.ok(JSON.stringify(done).includes(`"custom_id":"gang:add:${vagos.id}:s"`), 'with the menu to add the members');
  assert.ok(JSON.stringify(done).includes(`"custom_id":"gang:view:${vagos.id}:s"`), 'and Back to the gang');
  const role = guild.roles.cache.get(vagos.roleId);
  assert.equal(role.name, 'Los Vagos');
  assert.equal(role.colors.primaryColor, 0xff2d2d);
  // its own category, named after it, with every channel (no forum, no threads)
  const cat = channels.get(vagos.categoryId);
  assert.equal(cat.type, ChannelType.GuildCategory);
  assert.equal(cat.name, 'Los Vagos');
  const own = Object.values(vagos.channels).map((id) => channels.get(id));
  assert.deepEqual(own.map((c) => c.name), ['🤝︱interactions', '💬︱chat', '🪪︱identifier', '📝︱reports', '⚰️︱ck', '❌︱strikes', '📸︱media', '📊︱activity'], 'every channel, in order');
  assert.ok(own.every((c) => c.type === ChannelType.GuildText && c.parentId === cat.id && c.topic), 'text channels in its category, each with a topic');
  assert.ok(!vagos.forumId && !vagos.posts, 'no forum');
  const ow = (c, id) => (c.createdWith ?? []).find((o) => o.id === id);
  const { ViewChannel: VIEW, SendMessages: SEND } = PermissionFlagsBits;
  for (const c of [cat, ...own]) {
    assert.ok(ow(c, GUILD).deny.includes(VIEW), `${c.name}: only the gang and faction staff see it`);
    assert.ok(ow(c, vagos.roleId).allow.includes(VIEW) && ow(c, factionStaffRole.id).allow.includes(SEND), `${c.name}: the gang and faction staff`);
  }
  const ownStrikes = channels.get(vagos.channels.strike);
  assert.ok(ow(ownStrikes, vagos.roleId).deny.includes(SEND) && !ow(ownStrikes, vagos.roleId).allow.includes(SEND), 'the gang only reads its strikes channel');
  assert.ok(ow(channels.get(vagos.channels.chat), vagos.roleId).allow.includes(SEND), 'and talks in the others');
  const voice = channels.get(vagos.voiceId);
  assert.equal(voice.type, ChannelType.GuildVoice);
  assert.equal(voice.name, '🔊︱Los Vagos');
  assert.equal(voice.parentId, cat.id, 'the voice channel is in the category too');
  assert.ok(textOf(done).includes(`<#${vagos.channels.chat}>`), 'the staff panel links the channels');
  assert.ok(gangLeader.roles.cache.has(vagos.roleId) && gangLeader.roles.cache.has(f.leaderRoleId), 'the leader got the gang role and the Gang Leader role');
  assert.ok(gangLeader.roles.cache.has(f.memberRoleId), 'and the gang member role');
  const chat = channels.get(vagos.channels.chat);
  assert.ok(textOf(check(chat.sent[0], 'welcome')).includes('Welcome to Los Vagos'));
  assert.ok(dms.some((d) => d.to === gangLeader.id && textOf(body(d.payload)).includes('You lead Los Vagos')));
  assert.ok(await logged('faction_gangs', 'Gang Created • Los Vagos'), 'logged in 🏴》gangs');

  // /gang for the leader: their gang with Add members, Remove a member and Hand over (no Leave, no Manage)
  const home = fi(gangLeader);
  await asFaction(() => fGangs.onCommand.gang(home, factionClient));
  assert.ok(home.replies[0].flags & MessageFlags.Ephemeral);
  const hj = JSON.stringify(check(home.replies[0], '/gang (leader)'));
  for (const id of [`gang:picker:${vagos.id}:m`, `gang:kickmenu:${vagos.id}:m`, `gang:handmenu:${vagos.id}`, `gang:strikes:${vagos.id}:m`, 'gang:list:m']) {
    assert.ok(hj.includes(`"custom_id":"${id}"`), `the leader's /gang has ${id}`);
  }
  assert.ok(!hj.includes('gang:leave:') && !hj.includes(`gang:view:${vagos.id}:s`), 'no Leave for the leader, no Manage for non-staff');

  // Tier 1 allows 3: the leader + 2
  const picker = fi(gangLeader, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(picker, factionClient, ['picker', vagos.id, 'm']));
  assert.ok(JSON.stringify(check(picker.updates[0], 'add members')).includes(`"custom_id":"gang:add:${vagos.id}:m"`));
  const add = fi(gangLeader, { ephemeralMessage: true, kind: 'select', values: gangMembers.slice(0, 3).map((m) => m.id) });
  await asFaction(() => fGangs.onComponent.gang(add, factionClient, ['add', vagos.id, 'm']));
  assert.deepEqual(vagos.members, [gangLeader.id, gangMembers[0].id, gangMembers[1].id]);
  assert.ok(textOf(check(add.edits[0], 'members added')).includes('the gang is full'));
  assert.ok(gangMembers[0].roles.cache.has(vagos.roleId) && gangMembers[0].roles.cache.has(f.memberRoleId), 'the gang role and the gang member role');
  assert.ok(await logged('faction_members', '2 Members Added • Los Vagos'));
  const stranger = fi(gangMembers[3], { ephemeralMessage: true, values: [gangMembers[3].id] });
  await asFaction(() => fGangs.onComponent.gang(stranger, factionClient, ['add', vagos.id, 'm']));
  assert.ok(textOf(body(stranger.replies[0])).includes('Leaders only'));

  // full → Promote (faction staff only) → room for more
  const full = fi(gangLeader, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(full, factionClient, ['picker', vagos.id, 'm']));
  assert.ok(textOf(body(full.updates[0])).includes('is full at Tier 1'));
  const notStaff = fi(gangLeader, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(notStaff, factionClient, ['promote', vagos.id]));
  assert.ok(textOf(body(notStaff.replies[0])).includes('Only faction staff'));
  assert.equal(vagos.level, 1);
  const promote = fi(fStaff, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(promote, factionClient, ['promote', vagos.id]));
  assert.equal(vagos.level, 2);
  assert.ok(textOf(check(promote.edits[0], 'after Promote')).includes('Tier 2'));
  assert.ok(await logged('faction_gangs', 'Gang Promoted • Los Vagos'), 'logged in 🏴》gangs');
  assert.equal(chat.sent.length, 1, 'their chat only has the welcome: new members and the new tier are only in the faction logs');
  const addAgain = fi(gangLeader, { ephemeralMessage: true, values: [gangMembers[2].id] });
  await asFaction(() => fGangs.onComponent.gang(addAgain, factionClient, ['add', vagos.id, 'm']));
  assert.ok(vagos.members.includes(gangMembers[2].id));

  // Demote below the members it has: nobody is removed; faction staff see it, the log says so, the gang's chat gets nothing
  const demote = fi(fStaff, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(demote, factionClient, ['demote', vagos.id]));
  assert.equal(vagos.level, 1);
  assert.equal(vagos.members.length, 4, 'nobody is removed');
  assert.ok(textOf(check(demote.edits[0], 'after Demote')).includes('It has 4 members, more than that'));
  assert.ok(await logged('faction_gangs', 'More members than Tier 1 allows'), 'and the log says so');
  const promoteBack = fi(fStaff, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(promoteBack, factionClient, ['promote', vagos.id]));
  assert.equal(vagos.level, 2);
  assert.ok(!textOf(check(promoteBack.edits[0], 'after Promote again')).includes('more than that'));
  assert.equal(chat.sent.length, 1, 'still just the welcome in their chat');

  // one gang per person, one gang per name
  const twice = submit(fStaff, { name: 'Ballas' }, gangMembers[0].user);
  await asFaction(() => fGangs.onComponent.gang(twice, factionClient, ['createform']));
  assert.ok(textOf(body(twice.edits[0])).includes('already in'));
  const sameName = submit(fStaff, { name: 'los vagos' }, gangMembers[3].user);
  await asFaction(() => fGangs.onComponent.gang(sameName, factionClient, ['createform']));
  assert.ok(textOf(body(sameName.edits[0])).includes('already a gang called'));

  // /gang gang:… shows any gang; faction staff get Manage, which opens the staff buttons
  const info = fi(fStaff, { options: { gang: vagos.id } });
  await asFaction(() => fGangs.onCommand.gang(info, factionClient));
  const infoBody = check(info.replies[0], '/gang gang:');
  assert.ok(textOf(infoBody).includes('Tier 2 • 4/5 members'));
  assert.ok(JSON.stringify(infoBody).includes(`"custom_id":"gang:view:${vagos.id}:s"`), 'faction staff get Manage');
  const manage = fi(fStaff, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(manage, factionClient, ['view', vagos.id, 's']));
  const mj = JSON.stringify(check(manage.updates[0], 'the gang\'s staff panel'));
  for (const id of [`gang:promote:${vagos.id}`, `gang:demote:${vagos.id}`, `gang:leadermenu:${vagos.id}`, `gang:rename:${vagos.id}`, `gang:strike:${vagos.id}`, `gang:kickmenu:${vagos.id}:s`, `gang:disband:${vagos.id}`, 'gang:staff']) {
    assert.ok(mj.includes(`"custom_id":"${id}"`), `the gang's staff panel has ${id}`);
  }
  const peek = fi(gangLeader, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(peek, factionClient, ['view', vagos.id, 's']));
  assert.ok(textOf(body(peek.replies[0])).includes('Only faction staff'), 'the staff buttons are for faction staff');
  const direct = fi(fStaff, { options: { gang: 'los vagos' } });
  await asFaction(() => fGangs.onCommand.faction(direct, factionClient));
  assert.ok(JSON.stringify(check(direct.replies[0], '/faction gang:')).includes(`gang:strike:${vagos.id}`), '/faction gang: goes straight to the gang');

  // someone not in a gang: how to get into one, and every gang to look at
  const nobody = chatter();
  const outside = fi(nobody);
  await asFaction(() => fGangs.onCommand.gang(outside, factionClient));
  assert.ok(textOf(check(outside.replies[0], '/gang (not in a gang)')).includes('You\'re not in a gang'));
  const list = fi(nobody, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(list, factionClient, ['list', 'm']));
  const lb = check(list.updates[0], 'every gang');
  assert.ok(textOf(lb).includes('Los Vagos') && JSON.stringify(lb).includes('"custom_id":"gang:pick:m"'));
  const look = fi(nobody, { ephemeralMessage: true, values: [vagos.id] });
  await asFaction(() => fGangs.onComponent.gang(look, factionClient, ['pick', 'm']));
  const lj = JSON.stringify(check(look.updates[0], 'a gang from the list'));
  assert.ok(lj.includes(`gang:strikes:${vagos.id}:m`) && !lj.includes('gang:leave:') && !lj.includes('gang:picker:'), 'others can only look');
  const sneaky = fi(nobody, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(sneaky, factionClient, ['list', 's']));
  assert.ok(textOf(body(sneaky.replies[0])).includes('Only faction staff'));

  for (const name of ['gang', 'faction']) {
    const auto = { respond: async (choices) => { auto.list = choices; }, options: { getFocused: () => 'vag' } };
    await fGangs.onAutocomplete[name](auto);
    assert.equal(auto.list[0].value, vagos.id, `/${name} suggests the gang`);
  }
});

await test('faction: strikes from the gang\'s staff panel go to the strikes channel and the gang\'s own strikes channel; the limit; taking one back', async () => {
  const f = db.faction;
  const strikesCh = channels.get(f.strikesChannelId);
  const strikePost = channels.get(vagos.channels.strike);
  const before = strikesCh.sent.length;
  const no = fi(gangLeader, { ephemeralMessage: true, fields: { reason: 'x' } });
  await asFaction(() => fGangs.onComponent.gang(no, factionClient, ['strikeform', vagos.id]));
  assert.ok(textOf(body(no.replies[0])).includes('Faction staff only'));
  assert.equal(vagos.strikes.length, 0);
  const button = fi(fStaff, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(button, factionClient, ['strike', vagos.id]));
  assert.equal(button.modals[0].toJSON().custom_id, `gang:strikeform:${vagos.id}`, 'Give a strike opens a form');
  let staffNote = null;
  for (const reason of ['Shooting at the hospital', 'No interactions logged', 'Fail RP']) {
    const i = fi(fStaff, { ephemeralMessage: true, fields: { reason, evidence: reason === 'Fail RP' ? 'https://youtu.be/clip' : '' } });
    await asFaction(() => fGangs.onComponent.gang(i, factionClient, ['strikeform', vagos.id]));
    staffNote = check(i.edits[0], `strike: ${reason}`);
    assert.ok(textOf(staffNote).includes('given'));
  }
  assert.equal(strikesCh.sent.length, before + 3);
  const third = check(strikesCh.sent.at(-1), 'strike card');
  assert.equal(third.components[0].accent_color, ui.Red.blood);
  assert.ok(textOf(third).includes('Strike #3 • Los Vagos'));
  assert.ok(textOf(third).includes('reached the strike limit (3/3)'));
  const post = strikePost.sent.at(-1);
  check(post, 'strike in the gang\'s own strikes channel');
  assert.deepEqual(post.allowedMentions.roles, [vagos.roleId], 'the gang is pinged in their strikes channel');
  assert.ok(textOf(staffNote).includes(`their own <#${vagos.channels.strike}>`), 'the staff panel says where it went');
  assert.ok(dms.some((d) => d.to === gangLeader.id && textOf(body(d.payload)).includes('Strike #1')), 'the leader gets a DM');
  assert.ok(await logged('faction_strikes', 'Strike Limit Reached • Los Vagos'));

  // Take a strike back: pick it, then say why
  const menu = fi(fStaff, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(menu, factionClient, ['unstrikemenu', vagos.id]));
  assert.ok(JSON.stringify(check(menu.updates[0], 'take a strike back')).includes(`"custom_id":"gang:unstrike:${vagos.id}"`));
  const pickTwo = fi(fStaff, { ephemeralMessage: true, kind: 'select', values: ['2'] });
  await asFaction(() => fGangs.onComponent.gang(pickTwo, factionClient, ['unstrike', vagos.id]));
  assert.equal(pickTwo.modals[0].toJSON().custom_id, `gang:unstrikeform:${vagos.id}:2`);
  const rm = fi(fStaff, { ephemeralMessage: true, fields: { reason: 'Logged after all' } });
  await asFaction(() => fGangs.onComponent.gang(rm, factionClient, ['unstrikeform', vagos.id, '2']));
  assert.ok(textOf(body(rm.edits[0])).includes('2/3 active strikes'));
  const s2 = vagos.strikes.find((s) => s.n === 2);
  assert.equal(s2.removed.reason, 'Logged after all');
  assert.ok(textOf(check(strikesCh.messages.cache.get(s2.messageId).payload, 'strike taken back')).includes('taken back'));
  assert.ok(textOf(body(strikePost.messages.cache.get(s2.postMessageId).payload)).includes('taken back'));
  const rmAgain = fi(fStaff, { ephemeralMessage: true, fields: { reason: '' } });
  await asFaction(() => fGangs.onComponent.gang(rmAgain, factionClient, ['unstrikeform', vagos.id, '2']));
  assert.ok(textOf(body(rmAgain.edits[0])).includes('already taken back'));

  // everyone sees a gang's strikes: /gang → Strikes
  const list = fi(gangLeader, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(list, factionClient, ['strikes', vagos.id, 'm']));
  const lb = check(list.updates[0], '/gang → Strikes');
  assert.ok(textOf(lb).includes('2/3 active') && textOf(lb).includes('taken back'));
  assert.ok(JSON.stringify(lb).includes(`"custom_id":"gang:view:${vagos.id}:m"`), 'with Back');

  const form = fi(fStaff, { ephemeralMessage: true, fields: { reason: 'Mass RDM', evidence: '' } });
  await asFaction(() => fGangs.onComponent.gang(form, factionClient, ['strikeform', vagos.id]));
  assert.equal(vagos.strikes.at(-1).n, 4);
  assert.ok(textOf(check(form.edits[0], 'strike from the form')).includes('Strike #4'));
});

await test('faction: a gang made with a forum gets its own category and channels on startup (once); its voice channel moves in; the old forum stays until Disband', async () => {
  const f = db.faction;
  const role = await guild.roles.create({ name: 'Old Gang' });
  const gangsCat = await guild.channels.create({ name: 'GANGS', type: ChannelType.GuildCategory });
  const forum = await guild.channels.create({ name: 'old-gang', type: ChannelType.GuildForum, parent: gangsCat.id });
  const posts = {};
  for (const c of fGangs.GANG_CHANNELS) posts[c.key] = (await forum.threads.create({ name: c.label, message: {} })).id;
  const voice = await guild.channels.create({ name: 'Old Gang', type: ChannelType.GuildVoice, parent: gangsCat.id });
  const id = '8001';
  f.gangs[id] = {
    id, guildId: GUILD, name: 'Old Gang', color: null, roleId: role.id, forumId: forum.id, posts, voiceId: voice.id,
    leaderId: null, members: [], level: 1, strikes: [], strikeCounter: 0, createdAt: Date.now() - 864e5, createdBy: null,
  };
  // one with no role can't have channels for it (nothing to let in): left alone
  f.gangs['8002'] = { ...structuredClone(f.gangs[id]), id: '8002', name: 'No Role', roleId: null };
  const log = console.log;
  const lines = [];
  console.log = (...a) => lines.push(a.join(' '));
  try {
    await asFaction(() => fGangs.ready(factionClient));
  } finally {
    console.log = log;
  }
  const old = f.gangs[id];
  assert.ok(lines.some((l) => l.includes('Old Gang has its own channels now')), 'it says so in the console');
  const cat = channels.get(old.categoryId);
  assert.equal(cat?.type, ChannelType.GuildCategory);
  assert.equal(cat.name, 'Old Gang');
  assert.deepEqual(Object.keys(old.channels), fGangs.GANG_CHANNELS.map((c) => c.key));
  for (const c of fGangs.GANG_CHANNELS) {
    const ch = channels.get(old.channels[c.key]);
    assert.equal(ch.name, c.name);
    assert.equal(ch.parentId, cat.id, `${c.name} is in the category`);
  }
  assert.ok(channels.get(old.channels.strike).createdWith.find((o) => o.id === role.id).deny.includes(PermissionFlagsBits.SendMessages), 'strikes: read-only for the gang');
  assert.equal(old.voiceId, voice.id, 'its voice channel is kept');
  assert.equal(voice.parentId, cat.id, 'and moved into the category');
  assert.equal(voice.name, '🔊︱Old Gang');
  assert.equal(old.oldForumId, forum.id);
  assert.ok(!old.forumId && !old.posts, 'the forum is forgotten');
  assert.ok(channels.has(forum.id) && !forum.deleted, 'but left as it is');
  const hello = channels.get(old.channels.chat).sent.at(-1);
  assert.ok(textOf(check(hello, 'welcome in the new chat')).includes('instead of the forum'));
  assert.deepEqual(hello.allowedMentions, { parse: [] }, 'nobody is pinged');
  assert.ok(await logged('faction_setup', 'Gang Channels Made • Old Gang'), 'logged in ⚙️》faction-setup');
  assert.ok(!f.gangs['8002'].categoryId && f.gangs['8002'].forumId, 'no role: left alone');
  delete f.gangs['8002'];

  const before = channels.size;
  await asFaction(() => fGangs.ready(factionClient));
  assert.equal(channels.size, before, 'only once');

  // Disband deletes the old forum with the rest
  const all = [old.categoryId, old.voiceId, old.oldForumId, ...Object.values(old.channels)];
  const sure = fi(fStaff, { ephemeralMessage: true, fields: { reason: 'Old' } });
  await asFaction(() => fGangs.onComponent.gang(sure, factionClient, ['disbandform', id]));
  assert.ok(!f.gangs[id], 'the gang is gone');
  assert.ok(all.every((c) => !channels.has(c)), 'its category, channels, voice channel and old forum are deleted');
  assert.ok(!guild.roles.cache.has(role.id));
  await gangsCat.delete();
});

await test('faction tickets: a gang application → Accept makes the gang right in the ticket; Deny; verify first', async () => {
  const f = db.faction;
  const applicant = chatter();
  const tryApply = fi(applicant);
  await asFaction(() => fTickets.onComponent.fticket(tryApply, factionClient, ['new', 'application']));
  assert.ok(textOf(body(tryApply.replies[0])).includes('Verify first'), 'gang applications need the verified role');
  await applicant.roles.add(f.verify.roleId);
  const apply = fi(applicant);
  await asFaction(() => fTickets.onComponent.fticket(apply, factionClient, ['new', 'application']));
  const modal = apply.modals[0].toJSON();
  assert.equal(modal.custom_id, 'fticketform:application');
  assert.equal(modal.components.length, 5);

  const send = fi(applicant, { fields: { name: 'Ballas', ign: 'Big Smoke', members: 'Ryder\nSweet', about: 'Grove life', why: 'We RP hard' } });
  await asFaction(() => fTickets.onComponent.fticketform(send, factionClient, ['application']));
  const ticketId = Object.keys(f.tickets.open).find((id) => f.tickets.open[id].userId === applicant.id);
  const ticketCh = channels.get(ticketId);
  assert.ok(textOf(check(send.edits[0], 'application opened')).includes(`<#${ticketId}>`));
  assert.equal(ticketCh.name, 'apply-0001');
  assert.equal(channels.get(ticketCh.parentId).name, '「📝」Gang Applications');
  const card = check(ticketCh.sent[0], 'application ticket');
  assert.equal(card.components[0].accent_color, ui.Red.primary);
  assert.ok(textOf(card).includes('Ballas') && textOf(card).includes('We RP hard'));
  assert.deepEqual(ticketCh.sent[0].allowedMentions.roles, [factionStaffRole.id], 'faction staff are pinged');
  assert.ok(ticketCh.createdWith.some((o) => o.id === factionStaffRole.id), 'faction staff can see it');
  assert.ok(await logged('faction_applications', 'Application #0001 Opened'));

  const self = fi(applicant, { channel: ticketCh });
  await asFaction(() => fTickets.onComponent.fticket(self, factionClient, ['accept']));
  assert.ok(textOf(body(self.replies[0])).includes('Only faction staff'));
  const acc = fi(fStaff, { channel: ticketCh });
  await asFaction(() => fTickets.onComponent.fticket(acc, factionClient, ['accept']));
  const accModal = acc.modals[0].toJSON();
  assert.equal(accModal.custom_id, 'fticketform:accept');
  assert.ok(JSON.stringify(accModal).includes('"value":"Ballas"'), 'the gang name is filled in');
  const accept = fi(fStaff, { channel: ticketCh, fields: { name: 'Ballas', color: '' } });
  await asFaction(() => fTickets.onComponent.fticketform(accept, factionClient, ['accept']));
  const ballas = Object.values(f.gangs).find((g) => g.name === 'Ballas');
  assert.ok(ballas && ballas.leaderId === applicant.id, 'the gang exists, led by the applicant');
  assert.equal(ballas.application, '0001');
  assert.ok(textOf(check(accept.edits[0], 'ticket after accept')).includes('Accepted'));
  const picker = check(ticketCh.sent.at(-1), 'member menu in the ticket');
  assert.ok(textOf(picker).includes('Ballas is ready') && JSON.stringify(picker).includes(`gang:add:${ballas.id}`));
  assert.ok(await logged('faction_applications', 'Application #0001 Accepted • Ballas'));
  const twice = fi(fStaff, { channel: ticketCh });
  await asFaction(() => fTickets.onComponent.fticket(twice, factionClient, ['accept']));
  assert.ok(textOf(body(twice.replies[0])).includes('Already decided'));

  const close = fi(applicant, { channel: ticketCh, kind: 'button' });
  await asFaction(() => fTickets.onComponent.fticket(close, factionClient, ['closeyes']));
  assert.ok(!f.tickets.open[ticketId]);
  assert.ok(await waitFor(() => staffChannels.get(db.logs.faction_applications.channelId).sent.some((p) => p.files?.some((x) => x.name === 'transcript-apply-0001.txt'))), 'the transcript is in the log');

  // Deny
  const applicant2 = chatter();
  await applicant2.roles.add(f.verify.roleId);
  const send2 = fi(applicant2, { fields: { name: 'Families', ign: 'CJ', members: 'Sweet', about: 'Grove', why: 'Family first' } });
  await asFaction(() => fTickets.onComponent.fticketform(send2, factionClient, ['application']));
  const t2 = Object.keys(f.tickets.open).find((id) => f.tickets.open[id].userId === applicant2.id);
  const deny = fi(fStaff, { channel: channels.get(t2), fields: { reason: 'Not enough members yet' } });
  await asFaction(() => fTickets.onComponent.fticketform(deny, factionClient, ['deny']));
  assert.ok(textOf(check(deny.edits[0], 'ticket after deny')).includes('Denied'));
  assert.ok(dms.some((d) => d.to === applicant2.id && textOf(body(d.payload)).includes('Not enough members yet')));
  assert.ok(!Object.values(f.gangs).some((g) => g.name === 'Families'));
  assert.ok(await logged('faction_applications', 'Application #0002 Denied'));
});

await test('faction support: each type opens in its own category; an accepted strike appeal takes the strike back', async () => {
  const f = db.faction;
  const supportMsg = channels.get(f.tickets.support.channelId).messages.cache.get(f.tickets.support.messageId);
  const menu = JSON.stringify(body(supportMsg.payload));
  for (const value of ['report', 'gang', 'appeal', 'management', 'support']) assert.ok(menu.includes(`"value":"${value}"`), `the support menu has ${value}`);

  const reporter = chatter();
  const pick = fi(reporter, { values: ['report'] });
  await asFaction(() => fTickets.onComponent.fticket(pick, factionClient, ['open']));
  assert.equal(pick.modals[0].toJSON().custom_id, 'fticketform:report');
  const rep = fi(reporter, { fields: { who: 'Tony (ID 12)', gang: 'vagos', what: 'He RDMed me', evidence: 'https://youtu.be/clip' } });
  await asFaction(() => fTickets.onComponent.fticketform(rep, factionClient, ['report']));
  const repId = Object.keys(f.tickets.open).find((id) => f.tickets.open[id].userId === reporter.id);
  assert.equal(channels.get(channels.get(repId).parentId).name, '「🚨」Faction Reports');
  assert.equal(f.tickets.open[repId].gangId, vagos.id, '"vagos" is matched to Los Vagos');
  assert.ok(textOf(check(channels.get(repId).sent[0], 'player report')).includes('Los Vagos • Tier 2'));
  const dupe = fi(reporter, { values: ['report'] });
  await asFaction(() => fTickets.onComponent.fticket(dupe, factionClient, ['open']));
  assert.ok(textOf(body(dupe.replies[0])).includes('already have one open'));

  // the leader appeals strike #1 (the form fills in their gang), staff take it back from the ticket
  const appealPick = fi(gangLeader, { values: ['appeal'] });
  await asFaction(() => fTickets.onComponent.fticket(appealPick, factionClient, ['open']));
  assert.ok(JSON.stringify(appealPick.modals[0].toJSON()).includes('"value":"Los Vagos"'));
  const appeal = fi(gangLeader, { fields: { gang: 'Los Vagos', strike: '#1', why: 'It was self defence' } });
  await asFaction(() => fTickets.onComponent.fticketform(appeal, factionClient, ['appeal']));
  const apId = Object.keys(f.tickets.open).find((id) => f.tickets.open[id].userId === gangLeader.id);
  const apCh = channels.get(apId);
  assert.equal(channels.get(apCh.parentId).name, '「⚖️」Strike Appeals');
  const apCard = check(apCh.sent[0], 'strike appeal');
  assert.ok(textOf(apCard).includes('Strike #1:') && JSON.stringify(apCard).includes('fticket:unstrike'));
  const un = fi(fStaff, { channel: apCh });
  await asFaction(() => fTickets.onComponent.fticket(un, factionClient, ['unstrike']));
  assert.ok(vagos.strikes.find((s) => s.n === 1).removed, 'strike #1 was taken back');
  assert.ok(textOf(check(un.edits[0], 'appeal after')).includes('Appeal accepted'));

  for (const [type, fields, category] of [
    ['gang', { gang: 'Ballas', what: 'Camping the PD' }, '「🏴」Gang Reports'],
    ['management', { what: 'Can we merge two gangs?' }, '「👑」Faction Management'],
    ['support', { issue: 'How do tiers work?' }, '「🎫」Faction Support'],
  ]) {
    const who = chatter();
    const i = fi(who, { fields });
    await asFaction(() => fTickets.onComponent.fticketform(i, factionClient, [type]));
    const id = Object.keys(f.tickets.open).find((x) => f.tickets.open[x].userId === who.id);
    assert.equal(channels.get(channels.get(id)?.parentId)?.name, category, `${type} opens in ${category}`);
    check(channels.get(id).sent[0], `${type} ticket`);
  }

  // a ticket channel deleted by hand: forgotten, and its empty category goes too
  const repCh = channels.get(repId);
  const repCat = repCh.parentId;
  await repCh.delete();
  assert.ok(await waitFor(() => !channels.has(repCat)), 'the empty Faction Reports category is deleted');
  assert.ok(!f.tickets.open[repId]);
});

await test('faction verify: the icon check (red), then their character\'s name → verified role + nickname, logged', async () => {
  const f = db.faction;
  const panel = check(channels.get(f.verify.channelId).messages.cache.get(f.verify.messageId).payload, 'faction verify panel');
  assert.ok(textOf(panel).includes('Faction Verification') && JSON.stringify(panel).includes('"custom_id":"fverify:start"'));
  const newbie = chatter();
  newbie.manageable = true;
  newbie.setNickname = async (n) => { newbie.nickname = n; return newbie; };

  // step 1: the same check as the main server, with the red icons
  const start = fi(newbie);
  await asFaction(() => fVerify.onComponent.fverify(start, factionClient, ['start']));
  assert.ok(start.replies[0].flags & MessageFlags.Ephemeral, 'only they see the check');
  const firstBody = check(start.replies[0], 'faction check');
  assert.equal(firstBody.components[0].accent_color, ui.Red.primary);
  const first = solve(firstBody);
  assert.ok(first.idx >= 0, 'the icon it asks for is there (red)');
  const wrong = fi(newbie, { ephemeralMessage: true });
  await asFaction(() => fVerify.onComponent.fverify(wrong, factionClient, pickArgs(first.ids[(first.idx + 1) % first.ids.length])));
  assert.ok(textOf(check(wrong.updates[0], 'wrong icon')).includes('Not quite'));
  const retry = fi(newbie, { ephemeralMessage: true });
  await asFaction(() => fVerify.onComponent.fverify(retry, factionClient, ['start']));
  const second = solve(check(retry.updates[0], 'second check'));
  const right = fi(newbie, { ephemeralMessage: true });
  await asFaction(() => fVerify.onComponent.fverify(right, factionClient, pickArgs(second.ids[second.idx])));

  // step 2: their character's name (no role before it)
  assert.equal(right.modals[0]?.toJSON().custom_id, 'fverify:form', 'the right icon opens the name form');
  assert.ok(!newbie.roles.cache.has(f.verify.roleId));
  const reopen = fi(newbie);
  await asFaction(() => fVerify.onComponent.fverify(reopen, factionClient, ['start']));
  assert.equal(reopen.modals[0]?.toJSON().custom_id, 'fverify:form', 'closed the form? Verify opens it again, no new check');
  const bad = fi(newbie, { ephemeralMessage: true, fields: { name: 'xX_K1ll3r_Xx', fivem: '' } });
  await asFaction(() => fVerify.onComponent.fverify(bad, factionClient, ['form']));
  const badBody = check(bad.updates[0], 'bad name');
  assert.ok(textOf(badBody).includes('Check the name') && JSON.stringify(badBody).includes('"custom_id":"fverify:name"'));
  const typeAgain = fi(newbie, { ephemeralMessage: true });
  await asFaction(() => fVerify.onComponent.fverify(typeAgain, factionClient, ['name']));
  assert.equal(typeAgain.modals[0]?.toJSON().custom_id, 'fverify:form');
  const ok = fi(newbie, { ephemeralMessage: true, fields: { name: '  Tony   Marino ', fivem: 'tonym' } });
  await asFaction(() => fVerify.onComponent.fverify(ok, factionClient, ['form']));
  assert.ok(newbie.roles.cache.has(f.verify.roleId));
  assert.equal(newbie.nickname, 'Tony Marino');
  const done = check(ok.edits[0], 'verified');
  assert.ok(textOf(done).includes('Your nickname is now **Tony Marino**'));
  assert.equal(done.components[0].accent_color, ui.Red.light);
  assert.equal(f.verify.verified, 1);
  assert.ok(await logged('faction_verify', 'Tony Marino'));
  const again = fi(newbie);
  await asFaction(() => fVerify.onComponent.fverify(again, factionClient, ['start']));
  assert.ok(textOf(body(again.replies[0])).includes('Already verified'));

  // the name form without passing the check: nothing
  const skipper = chatter();
  const skip = fi(skipper, { fields: { name: 'Big Smoke' } });
  await asFaction(() => fVerify.onComponent.fverify(skip, factionClient, ['form']));
  assert.ok(textOf(body(skip.replies[0])).includes('Check expired'));
  assert.ok(!skipper.roles.cache.has(f.verify.roleId));
  const skip2 = fi(skipper, { ephemeralMessage: true });
  await asFaction(() => fVerify.onComponent.fverify(skip2, factionClient, ['name']));
  assert.ok(!skip2.modals.length && textOf(body(skip2.updates[0])).includes('Check expired'));
});

await test('faction blocks: the leader picks the gang\'s blocks on the map (a square, then its blocks), one gang per block, the limit; faction staff; an application picks them and Accept claims the free ones; the live map in each gang\'s colour; the drawing page (a private link, the map, saving)', async () => {
  const f = db.faction;
  const grid = await import('../src/faction/blockGrid.js');
  const bmap = await import('../src/faction/blockMap.js');
  const map = await import('../src/mapImage.js');
  const png = await import('../src/png.js');
  const turf = await import('../src/faction/turf.js');
  turf.setTurfBase(null); // no relay: Draw turf shows the squares in Discord (the drawing page is tested at the end)
  const k = grid.cellKey;
  const run = (i, args) => asFaction(() => fBlocks.onComponent.fblocks(i, factionClient, args));
  const ids = (p) => [...JSON.stringify(body(p)).matchAll(/"custom_id":"([^"]+)"/g)].map((m) => m[1]);
  const menu = (p, id) => {
    const find = (c) => (c.custom_id === id ? c : (c.components ?? []).map(find).find(Boolean) ?? null);
    return body(p).components.map(find).find(Boolean) ?? null;
  };
  const count = (data, [r, g, b]) => { // pixels of exactly this colour in a PNG
    const img = png.decodePng(data);
    let n = 0;
    for (let i = 0; i < img.rgb.length; i += 3) if (img.rgb[i] === r && img.rgb[i + 1] === g && img.rgb[i + 2] === b) n += 1;
    return n;
  };
  const RED = [255, 45, 45]; // Los Vagos' role colour
  const PURPLE = [168, 85, 247];

  // the grid: blocks of 150 m saved as "column,row", 5×5 blocks to a square; Grove Street is block 28,67 in square 5,13
  assert.deepEqual(grid.parseCell('28,67'), { c: 28, r: 67 });
  assert.equal(grid.parseCell('60,1'), null, 'off the map');
  assert.deepEqual(grid.validCells(['1,2', 'x', '1,2', '99,99', 5]), ['1,2']);
  assert.deepEqual(grid.squareOfCell(28, 67), { qc: 5, qr: 13 });
  assert.equal(grid.aroundText([k(28, 67)]), 'around Grove Street');
  assert.equal(grid.aroundText([k(2, 2)]), 'out in the county');
  assert.deepEqual(grid.startWindow([]), { sc: 3, sr: 10 }, 'the overview starts on Los Santos');
  assert.deepEqual(grid.patches([k(1, 1), k(1, 2), k(9, 9)]).map((p) => p.length), [2, 1]);
  assert.equal(grid.gridLabel(4, 0), 'E1');
  assert.deepEqual(grid.parseGridLabel(' c3 '), { i: 2, j: 2 });
  assert.deepEqual(bmap.gangRgb('#FF2D2D'), RED);
  assert.deepEqual(bmap.gangRgb(0x101010), [112, 112, 112], 'too dark for the map: lightened');
  assert.notDeepEqual(bmap.distinctColor([[239, 68, 68]]), [239, 68, 68]);

  // no map tiles: no pictures (the cards say it in words)
  map.mapReset();
  assert.equal(bmap.hasMap(), false);
  assert.equal(bmap.overviewPicture({ sc: 3, sr: 10 }), null);
  assert.equal(bmap.closeUpPicture({}), null);
  assert.equal(bmap.fullMapPicture({}), null);
  // a made-up map: plain green tiles around Legion Square and Grove Street
  const dir = path.resolve('data', 'map', 'atlas');
  fs.mkdirSync(dir, { recursive: true });
  const green = png.encodePng({ width: 256, height: 256, rgb: Buffer.alloc(256 * 256 * 3).fill(Buffer.from([40, 160, 60])) }, { level: 1, filter: 'none' });
  for (let x = 18; x <= 22; x++) for (let y = 30; y <= 36; y++) fs.writeFileSync(path.join(dir, `7-${x}_${y}.png`), green);
  for (let x = 9; x <= 11; x++) for (let y = 15; y <= 18; y++) fs.writeFileSync(path.join(dir, `6-${x}_${y}.png`), green);
  map.mapReset();
  try {
    assert.ok(bmap.hasMap());
    const theirs = new Map([[k(28, 67), { id: 'x', name: 'Ballas', color: PURPLE }]]);
    const mine = { keys: new Set([k(27, 67), k(28, 67)]), name: 'Los Vagos', color: RED, label: 'Yours', legend: 'Your blocks' };
    const overview = bmap.overviewPicture({ sc: 3, sr: 10, taken: theirs, mine });
    assert.equal(overview.name, 'blocks-map.png');
    assert.equal(overview.width, 835, '3.75 km across');
    assert.ok(overview.height > 826, 'the map, and the strip under it');
    const decoded = png.decodePng(overview.data);
    assert.deepEqual([decoded.width, decoded.height], [overview.width, overview.height]);
    assert.ok(count(overview.data, RED) > 50 && count(overview.data, PURPLE) > 50, 'your blocks and another gang\'s, each in its colour');
    const square = bmap.squarePicture({ qc: 5, qr: 13, taken: theirs, mine });
    assert.equal(square.width, 802, 'a square (750 m) and half a block round it');
    assert.ok(count(square.data, RED) > 50);
    const both = new Map([...theirs, [k(27, 67), { id: 'v', name: 'Los Vagos', color: RED }]]);
    const close = bmap.closeUpPicture({ taken: both, name: 'gang-blocks-log.png' });
    assert.equal(close.name, 'gang-blocks-log.png');
    assert.equal(close.width, 1000, 'a close-up for the logs');
    assert.ok(count(close.data, RED) > 50 && count(close.data, PURPLE) > 50, 'every gang in its own colour');
    assert.equal(bmap.closeUpPicture({}).width, 1000, 'no blocks yet: Los Santos');
    // the live map: the whole island (zoom 5) with a panel on its right
    const full = bmap.fullMapPicture({ taken: both });
    assert.equal(full.name, 'gang-blocks.png');
    assert.deepEqual([full.width, full.height], [2578, 2667], 'the whole island and the panel');
    const fullImg = png.decodePng(full.data);
    assert.deepEqual([fullImg.width, fullImg.height], [2578, 2667]);
    assert.ok(count(full.data, RED) > 50 && count(full.data, PURPLE) > 50, 'every gang in its own colour, on the island and in the panel');
    const empty = bmap.fullMapPicture({});
    assert.deepEqual([empty.width, empty.height], [2578, 2667], 'no blocks yet: still the whole island');
    assert.equal(count(empty.data, RED), 0);

    // the live map: posted by itself on startup once the server layout has 🏠︱official-blocks (once)
    const liveCh = await guild.channels.create({ name: '🏠︱official-blocks', type: ChannelType.GuildText });
    f.layout.channels.officialBlocks = liveCh.id;
    const log = console.log;
    const lines = [];
    console.log = (...a) => lines.push(a.join(' '));
    try {
      await asFaction(() => fBlocks.ready(factionClient));
      await asFaction(() => fBlocks.ready(factionClient));
    } finally {
      console.log = log;
    }
    assert.equal(liveCh.sent.length, 1, 'posted once');
    assert.ok(lines.some((l) => l.includes('Posted the live blocks map')));
    const slot = f.layout.cards.blocks;
    assert.equal(slot.channelId, liveCh.id);
    const liveMsg = () => liveCh.messages.cache.get(slot.messageId);
    const lm0 = check(liveMsg().payload, 'live blocks map');
    assert.equal(lm0.components[0].accent_color, ui.Red.primary);
    assert.ok(textOf(lm0).includes('No gang has picked its blocks yet') && JSON.stringify(lm0).includes('"custom_id":"fblocks:mine"'));
    assert.deepEqual(liveMsg().payload.files.map((x) => x.name), ['gang-blocks.png'], 'with the map picture');

    // /gang: the leader's gang has a Blocks line and button; faction staff get one on the gang's staff panel
    const home = fi(gangLeader);
    await asFaction(() => fGangs.onCommand.gang(home, factionClient));
    assert.ok(textOf(check(home.replies[0], '/gang with blocks')).includes('**Blocks:** *none picked yet*'));
    assert.ok(ids(home.replies[0]).includes(`fblocks:open:g${vagos.id}:m`));
    const manage = fi(fStaff, { ephemeralMessage: true });
    await asFaction(() => fGangs.onComponent.gang(manage, factionClient, ['view', vagos.id, 's']));
    check(manage.updates[0], 'staff panel with blocks');
    assert.ok(ids(manage.updates[0]).includes(`fblocks:open:g${vagos.id}:s`));
    const notLeader = fi(gangMembers[0], { ephemeralMessage: true });
    await run(notLeader, ['open', `g${vagos.id}`, 'm']);
    assert.ok(textOf(body(notLeader.updates[0])).includes('Only the leader of **Los Vagos**'));
    const notStaff = fi(gangLeader, { ephemeralMessage: true });
    await run(notStaff, ['open', `g${vagos.id}`, 's']);
    assert.ok(textOf(body(notStaff.updates[0])).includes('Only faction staff'));

    // the overview: 25 numbered squares of Los Santos on the map; arrows, a jump menu; pick a square
    const open = fi(gangLeader, { ephemeralMessage: true });
    await run(open, ['open', `g${vagos.id}`, 'm']);
    assert.ok(open.deferred && !open.deferOptions, 'on the same private message');
    const ov = textOf(check(open.edits[0], 'blocks overview'));
    assert.ok(ov.includes('Los Vagos: blocks') && ov.includes('Pick a square'));
    assert.deepEqual(open.edits[0].files.map((x) => x.name), ['blocks-map.png'], 'the map picture');
    const squares = menu(open.edits[0], `fblocks:sq:g${vagos.id}:m:3:10`);
    assert.equal(squares.options.length, 25);
    assert.equal(squares.options[17].label, 'Square 18 • Grove Street');
    assert.equal(squares.options[17].description, '25 free');
    const oids = ids(open.edits[0]);
    for (const id of [`fblocks:jump:g${vagos.id}:m`, `fblocks:win:g${vagos.id}:m:1:10:w`, `fblocks:win:g${vagos.id}:m:3:8:n`, `fblocks:done:g${vagos.id}:m`]) assert.ok(oids.includes(id), id);
    assert.ok(!oids.some((x) => x.startsWith('fblocks:clear:')), 'nothing to clear yet');
    assert.ok(JSON.stringify(body(open.edits[0])).includes(`https://discord.com/channels/${GUILD}/${liveCh.id}/${slot.messageId}`), 'a link to the live map');
    const west = fi(gangLeader, { ephemeralMessage: true });
    await run(west, ['win', `g${vagos.id}`, 'm', '1', '10', 'w']);
    assert.ok(menu(west.edits[0], `fblocks:sq:g${vagos.id}:m:1:10`), 'moved west');
    const jump = fi(gangLeader, { ephemeralMessage: true, values: ['sandy'] });
    await run(jump, ['jump', `g${vagos.id}`, 'm']);
    const sandy = grid.regionWindow('sandy');
    assert.ok(menu(jump.edits[0], `fblocks:sq:g${vagos.id}:m:${sandy.sc}:${sandy.sr}`), 'jumped to Sandy Shores');
    const pickSq = fi(gangLeader, { ephemeralMessage: true, values: ['18'] });
    await run(pickSq, ['sq', `g${vagos.id}`, 'm', '3', '10']);
    const st = textOf(check(pickSq.edits[0], 'a square'));
    assert.ok(st.includes('Los Vagos: near Grove Street') && st.includes('Tick the blocks'));
    assert.deepEqual(pickSq.edits[0].files.map((x) => x.name), ['blocks-square.png']);
    const set = menu(pickSq.edits[0], `fblocks:set:g${vagos.id}:m:5:13`);
    assert.equal(set.options.length, 25);
    assert.deepEqual([set.min_values, set.max_values], [0, 9], 'up to the limit');
    assert.deepEqual(set.options.slice(0, 2).map((o) => [o.label, o.value]), [['A1', '25,65'], ['B1', '26,65']]);

    // ticking blocks saves them; no more than the limit (9)
    const pick = async (member, values, mode = 'm', t = `g${vagos.id}`) => {
      const i = fi(member, { ephemeralMessage: true, kind: 'select', values });
      await run(i, ['set', t, mode, '5', '13']);
      return i;
    };
    const three = await pick(gangLeader, [k(27, 66), k(28, 66), k(28, 67)]);
    assert.deepEqual(vagos.blocks, [k(27, 66), k(28, 66), k(28, 67)]);
    const t3 = textOf(check(three.edits[0], 'blocks saved'));
    assert.ok(t3.includes('**Saved.** Added C2, D2, D3.') && t3.includes('3/9 blocks around Grove Street') && t3.includes('live map'), t3);
    assert.deepEqual(menu(three.edits[0], `fblocks:set:g${vagos.id}:m:5:13`).options.filter((o) => o.default).map((o) => o.label), ['C2', 'D2', 'D3'], 'ticked in the menu');
    const more = [k(25, 65), k(26, 65), k(27, 65), k(28, 65), k(29, 65), k(25, 66), k(26, 66), k(29, 66), k(25, 67)];
    const tooMany = await pick(gangLeader, [k(27, 66), k(28, 66), k(28, 67), ...more]);
    assert.equal(vagos.blocks.length, 9, 'no more than the limit');
    assert.ok(textOf(body(tooMany.edits[0])).includes('B2, E2, A3 weren\'t added: a gang can hold 9 blocks'));

    // one gang per block: another gang's menu only has the free ones, and a block taken meanwhile is refused
    const ballas = Object.values(f.gangs).find((g) => g.name === 'Ballas');
    const ballasLeader = guild.members.cache.get(ballas.leaderId);
    const bSq = fi(ballasLeader, { ephemeralMessage: true, values: ['18'] });
    await run(bSq, ['sq', `g${ballas.id}`, 'm', '3', '10']);
    assert.equal(menu(bSq.edits[0], `fblocks:set:g${ballas.id}:m:5:13`).options.length, 16, 'Los Vagos holds 9 of the 25');
    const bTry = await pick(ballasLeader, [k(28, 67), k(29, 67)], 'm', `g${ballas.id}`);
    assert.deepEqual(ballas.blocks, [k(29, 67)]);
    assert.ok(textOf(body(bTry.edits[0])).includes('D3 was just taken by another gang'));

    // faction staff aren't held to the limit, and can clear a gang's blocks (after a yes)
    const vagosChat = channels.get(vagos.channels.chat);
    const chatBefore = vagosChat.sent.length;
    const staffSet = await pick(fStaff, [k(27, 66), k(28, 66), k(28, 67), ...more], 's');
    assert.equal(vagos.blocks.length, 12);
    assert.ok(textOf(body(staffSet.edits[0])).includes('no limit for faction staff'));
    const clear = fi(fStaff, { ephemeralMessage: true });
    await run(clear, ['clear', `g${vagos.id}`, 's']);
    assert.ok(textOf(check(clear.updates[0], 'clear?')).includes('lets go of all 12 blocks') && ids(clear.updates[0]).includes(`fblocks:clearyes:g${vagos.id}:s`));
    assert.equal(vagos.blocks.length, 12, 'nothing happens before the yes');
    const yes = fi(fStaff, { ephemeralMessage: true });
    await run(yes, ['clearyes', `g${vagos.id}`, 's']);
    assert.deepEqual(vagos.blocks, []);
    assert.ok(textOf(check(yes.edits[0], 'cleared')).includes('Let go of 12 blocks.'));
    await pick(gangLeader, [k(27, 66), k(28, 66), k(28, 67), k(28, 68)]);
    assert.equal(vagos.blocks.length, 4);

    // the changes: one log per gang (with a picture), only in the faction logs; the live map edited
    await fBlocks.flushBlocks(); // (they wait 20 s for more changes, the live map 3 s)
    assert.ok(await logged('faction_blocks', 'Blocks Changed • Los Vagos'));
    const vLog = staffChannels.get(db.logs.faction_blocks.channelId).sent.find((p) => textOf(body(p)).includes('Blocks Changed • Los Vagos'));
    const vt = textOf(check(vLog, 'blocks log'));
    assert.ok(vt.includes('**Now:** 4 blocks around Grove Street') && vt.includes('**Picked:** 4 blocks') && vt.includes('(faction staff)'), vt);
    assert.deepEqual(vLog.files.map((x) => x.name), ['gang-blocks-log.png'], 'with a picture of them');
    assert.ok(await logged('faction_blocks', 'Blocks Changed • Ballas'));
    assert.equal(vagosChat.sent.length, chatBefore, 'nothing in the gang\'s chat when faction staff change its blocks');
    assert.ok(liveCh.edits.length >= 1, 'the live map is edited');
    const lt = textOf(check(liveMsg().payload, 'the live map, updated'));
    assert.ok(lt.includes(`<@&${vagos.roleId}>: 4 blocks around Grove Street`) && lt.includes(`<@&${ballas.roleId}>: 1 block around Grove Street`) && lt.includes('2 gangs hold 5 blocks'), lt);
    const livePic = () => liveMsg().payload.files.find((x) => x.name === 'gang-blocks.png').attachment;
    assert.ok(count(livePic(), RED) > 50, 'Los Vagos in its role colour');

    // a new role colour: the live map shows it
    const role = guild.roles.cache.get(vagos.roleId);
    const oldRole = { ...role, colors: { ...role.colors } };
    role.colors = { primaryColor: 0x00e5ff };
    try {
      await emit(Events.GuildRoleUpdate, oldRole, role);
      await fBlocks.flushBlocks();
      assert.ok(count(livePic(), [0, 229, 255]) > 50, 'the new colour');
    } finally {
      role.colors = oldRole.colors;
    }

    // Setup → Tiers, strikes & blocks: how many blocks a gang may hold (0 = no limit); over it, a gang keeps them
    const form = fi(fAdmin);
    await asFaction(() => fSetup.onComponent.fsetup(form, factionClient, ['limits']));
    assert.ok(JSON.stringify(form.modals[0].toJSON()).includes('"custom_id":"blocks"'));
    const limits = async (blocks) => {
      const i = fi(fAdmin, { fields: { tiers: 'Tier 1 = 3\nTier 2 = 5\nTier 3 = 8', limit: '3', days: '0', blocks } });
      await asFaction(() => fSetup.onComponent.fsetup(i, factionClient, ['limitsave']));
      return textOf(body(i.updates[0]));
    };
    assert.ok((await limits('lots')).includes('Blocks per gang is a number'));
    assert.ok((await limits('2')).includes('1 gang(s) hold more blocks than that'));
    assert.equal(fBlocks.blockLimit(), 2);
    assert.ok(textOf(body(liveMsg().payload)).includes('up to 2 each'), 'the live map says the new limit');
    const over = await pick(gangLeader, [...vagos.blocks, k(25, 69)]);
    assert.equal(vagos.blocks.length, 4, 'it keeps them, but can\'t pick more');
    assert.ok(textOf(body(over.edits[0])).includes('A5 wasn\'t added: a gang can hold 2 blocks'));
    assert.ok((await limits('0')).includes('no limit on blocks'));
    assert.equal(fBlocks.blockLimit(), 0);
    await limits('9');

    // My gang's blocks (the live map's button): the leader's overview, around its blocks; the rest are told who can
    const mineBtn = fi(gangLeader, { channel: liveCh });
    await run(mineBtn, ['mine']);
    assert.ok(mineBtn.deferOptions?.flags & MessageFlags.Ephemeral, 'only they see it');
    const w = grid.startWindow(vagos.blocks);
    check(mineBtn.edits[0], 'my gang\'s blocks');
    assert.ok(menu(mineBtn.edits[0], `fblocks:sq:g${vagos.id}:m:${w.sc}:${w.sr}`), 'starts around the gang\'s blocks');
    for (const [who, text] of [[gangMembers[0], 'can draw its turf'], [fStaff, 'open it with `/faction`'], [chatter(), 'You\'re not in a gang']]) {
      const i = fi(who, { channel: liveCh });
      await run(i, ['mine']);
      assert.ok(textOf(body(i.replies[0])).includes(text), text);
    }
    const back = fi(gangLeader, { ephemeralMessage: true });
    await run(back, ['done', `g${vagos.id}`, 'm']);
    assert.ok(textOf(check(back.updates[0], 'back to the gang')).includes('**Blocks:** 4/9 around Grove Street'));
    assert.deepEqual(back.updates[0].attachments, [], 'the map picture is taken off');

    // an application: the applicant picks blocks in their ticket; Accept gives the new gang the ones still free
    const applicant = chatter();
    await applicant.roles.add(f.verify.roleId);
    const send = fi(applicant, { fields: { name: 'Marabunta Grande', ign: 'Rico', members: 'Lupe', about: 'East side', why: 'Turf' } });
    await asFaction(() => fTickets.onComponent.fticketform(send, factionClient, ['application']));
    const ticketId = Object.keys(f.tickets.open).find((id) => f.tickets.open[id].userId === applicant.id);
    const ticketCh = channels.get(ticketId);
    const ticket = f.tickets.open[ticketId];
    assert.ok(textOf(check(ticketCh.sent[0], 'application with Pick blocks')).includes('**Blocks:** none picked yet'));
    assert.ok(ids(ticketCh.sent[0]).includes('fblocks:open:a:a'));
    const nosy = fi(chatter(), { channel: ticketCh });
    await run(nosy, ['open', 'a', 'a']);
    assert.ok(textOf(body(nosy.replies[0])).includes('Only the person who applied'));
    const appOpen = fi(applicant, { channel: ticketCh });
    await run(appOpen, ['open', 'a', 'a']);
    assert.ok(appOpen.deferOptions?.flags & MessageFlags.Ephemeral, 'only they see it');
    assert.ok(textOf(check(appOpen.edits[0], 'application overview')).includes('Marabunta Grande: blocks'));
    assert.ok(menu(appOpen.edits[0], `fblocks:sq:a${ticketId}:a:3:10`));
    const appPick = await pick(applicant, [k(28, 67), k(26, 68), k(26, 69), k(27, 69)], 'a', `a${ticketId}`);
    assert.deepEqual(ticket.blocks, [k(26, 68), k(26, 69), k(27, 69)]);
    const at = textOf(body(appPick.edits[0]));
    assert.ok(at.includes('Added B4, B5, C5.') && at.includes('D3 was just taken by another gang') && at.includes('when it\'s accepted'), at);
    assert.ok(textOf(body(ticketCh.messages.cache.get(ticket.messageId).payload)).includes('**Blocks:** 3 blocks picked around Grove Street'), 'the ticket shows them');
    const appDone = fi(applicant, { ephemeralMessage: true });
    await run(appDone, ['done', `a${ticketId}`, 'a']);
    assert.ok(textOf(body(appDone.updates[0])).includes('3 blocks around Grove Street are on your application'));
    await pick(gangLeader, [...vagos.blocks, k(26, 68)]); // Los Vagos takes one of them first
    assert.equal(vagos.blocks.length, 5);
    const accept = fi(fStaff, { channel: ticketCh, fields: { name: 'Marabunta Grande', color: '#22C55E' } });
    await asFaction(() => fTickets.onComponent.fticketform(accept, factionClient, ['accept']));
    const mara = Object.values(f.gangs).find((g) => g.name === 'Marabunta Grande');
    assert.deepEqual(mara.blocks, [k(26, 69), k(27, 69)], 'the picks still free');
    assert.equal(ticket.decision.blocks, 2);
    const note = textOf(body(ticketCh.sent.at(-1)));
    assert.ok(note.includes('**Blocks:** 2 claimed around Grove Street • 1 picked block(s) were another gang\'s by now'), note);
    assert.ok(textOf(body(accept.edits[0])).includes('2 block(s) claimed'), 'the ticket says so');
    assert.ok(await logged('faction_applications', 'Accepted • Marabunta Grande'));
    const late = fi(applicant, { channel: ticketCh });
    await run(late, ['open', 'a', 'a']);
    assert.ok(textOf(body(late.replies[0])).includes('Already decided'));

    await fBlocks.flushBlocks();
    assert.ok(await logged('faction_blocks', 'Blocks Changed • Marabunta Grande'));
    const end = textOf(body(liveMsg().payload));
    assert.ok(end.includes('3 gangs hold 8 blocks') && end.includes(`<@&${mara.roleId}>: 2 blocks around Grove Street`), end);
    assert.ok(count(livePic(), RED) > 50 && count(livePic(), [34, 197, 94]) > 50, 'each gang in its colour');

    // ── The drawing page: with the relay up, Draw turf gives a private link to draw the turf on the map ──
    const base = `http://127.0.0.1:${bridgePort}`;
    turf.setTurfBase(base);
    try {
      const draw = fi(gangLeader, { ephemeralMessage: true });
      await run(draw, ['open', `g${vagos.id}`, 'm']);
      const dc = check(draw.edits[0], 'Draw turf: the link');
      const dt = textOf(dc);
      assert.ok(dt.includes('Los Vagos: turf') && dt.includes('Draw on the map') && dt.includes('works for 60 minutes') && dt.includes('5/9 blocks'), dt);
      const url = JSON.stringify(dc).match(/"url":"(http:\/\/127\.0\.0\.1:\d+\/turf\/[^"]+)"/)?.[1];
      assert.ok(url, 'a link to the drawing page');
      const sw = grid.startWindow(vagos.blocks);
      assert.ok(ids(draw.edits[0]).includes(`fblocks:win:g${vagos.id}:m:${sw.sc}:${sw.sr}:o`), 'the squares are still there');
      const token = url.split('/turf/')[1];
      const link = turf.readLink(token);
      assert.deepEqual([link.t, link.u, link.m, link.g, link.expired], [`g${vagos.id}`, gangLeader.id, 'm', GUILD, false]);
      const bent = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
      assert.equal(turf.readLink(bent), null, 'a link someone changed doesn\'t work');
      // the live map's button gives the leader the link too; the squares get one to switch back
      const mineLink = fi(gangLeader, { channel: liveCh });
      await run(mineLink, ['mine']);
      assert.ok(mineLink.deferOptions?.flags & MessageFlags.Ephemeral, 'only they see the link');
      assert.ok(textOf(check(mineLink.edits[0], 'live map → link')).includes('Draw on the map'));
      const squaresNow = fi(gangLeader, { ephemeralMessage: true });
      await run(squaresNow, ['win', `g${vagos.id}`, 'm', String(sw.sc), String(sw.sr), 'o']);
      assert.ok(JSON.stringify(check(squaresNow.edits[0], 'squares with the link')).includes(`${base}/turf/`), 'Draw on the map from the squares too');

      // the page: the state is in it, nothing else is loaded from anywhere, and a gang's name can't break out of it
      const page = await fetch(url);
      assert.equal(page.status, 200);
      const policy = page.headers.get('content-security-policy');
      assert.match(policy, /default-src 'none'/);
      assert.equal(page.headers.get('cache-control'), 'no-store');
      assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
      const html = await page.text();
      const nonce = policy.match(/'nonce-([^']+)'/)[1];
      assert.ok(html.includes(`<script nonce="${nonce}">`) && !html.includes('__NONCE__') && !html.includes('__STATE__'));
      const stateOf = (h) => JSON.parse(h.match(/<script type="application\/json" id="state">([^<]*)<\/script>/)[1]);
      const ps = stateOf(html);
      assert.deepEqual([ps.name, ps.kind, ps.mode, ps.limit, ps.color, ps.token], ['Los Vagos', 'gang', 'm', 9, '#ff2d2d', token]);
      assert.deepEqual(new Set(ps.mine), new Set(vagos.blocks));
      assert.deepEqual(ps.others.map((o) => [o.name, o.cells.length]), [['Marabunta Grande', 2], ['Ballas', 1]]);
      assert.equal(ps.map.grid.cell, 150);
      const ballasName = ballas.name;
      ballas.name = '</script><img src=x onerror=alert(1)>';
      try {
        const evil = await (await fetch(url)).text();
        assert.ok(!evil.includes('</script><img'), 'escaped');
        assert.equal(stateOf(evil).others.find((o) => o.cells.includes(k(29, 67))).name, ballas.name);
      } finally {
        ballas.name = ballasName;
      }

      // the map tiles: zoom 6 and 7 from the atlas, 4 and 5 made from zoom 6; none for the sea or without a link
      const tile = (z, x, y, t = token) => fetch(`${base}/turf/tiles/${z}/${x}/${y}.png${t ? `?t=${t}` : ''}`);
      const t7 = await tile(7, 20, 33);
      assert.equal(t7.status, 200);
      assert.equal(t7.headers.get('content-type'), 'image/png');
      assert.equal(count(Buffer.from(await t7.arrayBuffer()), [40, 160, 60]), 256 * 256);
      const t4 = await tile(4, 2, 4);
      assert.equal(t4.status, 200);
      const z4 = Buffer.from(await t4.arrayBuffer());
      assert.equal(png.decodePng(z4).width, 256);
      assert.ok(count(z4, [40, 160, 60]) > 1000, 'made from zoom 6');
      assert.equal((await tile(5, 5, 8)).status, 200);
      assert.equal((await tile(7, 0, 0)).status, 404, 'the sea: no tile');
      assert.equal((await tile(7, 99, 1)).status, 404, 'off the map');
      assert.equal((await tile(7, 20, 33, null)).status, 403, 'no link, no map');
      assert.equal((await tile(7, 20, 33, bent)).status, 403);

      // saving: what's drawn becomes the gang's blocks (but not another gang's), and the live map and logs follow
      const api = async (what, payload, t = token) => {
        const r = await fetch(`${base}/turf/api/${what}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t, ...payload }) });
        return { status: r.status, body: await r.json() };
      };
      const now = await api('state', {});
      assert.equal(now.status, 200);
      assert.deepEqual(new Set(now.body.state.mine), new Set(vagos.blocks));
      const drawnFrom = [...vagos.blocks];
      const drawn = [...drawnFrom.filter((x) => x !== k(26, 68)), k(25, 66), k(25, 67), k(29, 67)];
      const s1 = await api('save', { cells: drawn, base: drawnFrom });
      assert.equal(s1.status, 200);
      assert.ok(s1.body.ok && s1.body.changed);
      assert.deepEqual(new Set(vagos.blocks), new Set([k(27, 66), k(28, 66), k(28, 67), k(28, 68), k(25, 66), k(25, 67)]));
      assert.deepEqual(ballas.blocks, [k(29, 67)], 'Ballas keeps its block');
      assert.ok(s1.body.message.includes('Saved: Los Vagos holds 6 blocks around Grove Street now'), s1.body.message);
      assert.ok(s1.body.notes[0].includes('1 block is another gang\'s'), s1.body.notes[0]);
      assert.deepEqual(new Set(s1.body.state.mine), new Set(vagos.blocks), 'the page gets the saved blocks back');
      // a change made in Discord meanwhile stays: the page only changes what it drew
      const pageBase = [...s1.body.state.mine];
      await pick(gangLeader, [...vagos.blocks, k(29, 65)]);
      const s2 = await api('save', { cells: [...pageBase, k(26, 66)], base: pageBase });
      assert.equal(s2.status, 200);
      assert.ok(vagos.blocks.includes(k(29, 65)) && vagos.blocks.includes(k(26, 66)) && vagos.blocks.length === 8, 'both kept');
      // over the limit: nothing is saved
      const s3 = await api('save', { cells: [...vagos.blocks, k(25, 65), k(26, 65), k(27, 65)], base: [...vagos.blocks] });
      assert.equal(s3.status, 409);
      assert.ok(s3.body.message.includes('Your gang can hold 9 blocks, and this drawing has 11. Rub 2 out'), s3.body.message);
      assert.equal(vagos.blocks.length, 8, 'nothing saved');
      assert.equal((await api('save', { cells: 'all of them' })).status, 400);
      await fBlocks.flushBlocks();
      assert.ok(await waitFor(() => staffChannels.get(db.logs.faction_blocks.channelId).sent.some((p) => {
        const t = textOf(body(p));
        return t.includes('Blocks Changed • Los Vagos') && t.includes('**Now:** 8 blocks around Grove Street');
      })), 'logged');
      assert.ok(textOf(body(liveMsg().payload)).includes(`<@&${vagos.roleId}>: 8 blocks around Grove Street`), 'on the live map');

      // who may: a member's link is refused (only the leader or faction staff), so is a decided application's
      const memberUrl = turf.turfLink({
        t: `g${vagos.id}`, mode: 'm', userId: gangMembers[0].id, guildId: GUILD,
      });
      const refused = await fetch(memberUrl);
      assert.equal(refused.status, 403);
      assert.ok((await refused.text()).includes('Only the leader of Los Vagos (or faction staff)'));
      const memberSave = await api('save', { cells: [], base: [...vagos.blocks] }, memberUrl.split('/turf/')[1]);
      assert.equal(memberSave.status, 403);
      assert.equal(vagos.blocks.length, 8, 'nothing saved');
      const decided = await fetch(turf.turfLink({
        t: `a${ticketId}`, mode: 'a', userId: applicant.id, guildId: GUILD,
      }));
      assert.equal(decided.status, 403);
      assert.ok((await decided.text()).includes('Already decided'));
      // an hour later the link has expired; a made-up one never worked
      const realNow = Date.now;
      Date.now = () => realNow() + 61 * 60_000;
      try {
        const old = await fetch(url);
        assert.equal(old.status, 410);
        assert.ok((await old.text()).includes('This link has expired'));
        assert.equal((await api('save', { cells: [], base: [] })).status, 410);
        assert.equal((await tile(7, 20, 33)).status, 200, 'the map still loads on the open page');
      } finally {
        Date.now = realNow;
      }
      assert.equal((await fetch(`${base}/turf/${bent}`)).status, 404);
      assert.equal((await fetch(`${base}/turf`)).status, 404);
      assert.equal(vagos.blocks.length, 8);
    } finally {
      turf.setTurfBase(null);
    }
  } finally {
    fs.rmSync(path.resolve('data', 'map'), { recursive: true, force: true });
    map.mapReset();
  }
});

await test('faction: leaving the server or losing the gang role leaves the gang; a role given by hand joins it; Leave, Hand over, New leader, Remove a member; Disband', async () => {
  const f = db.faction;
  const chat = channels.get(vagos.channels.chat);
  const chatBefore = chat.sent.length;
  const leaver = gangMembers[2];
  await emit(Events.GuildMemberRemove, leaver);
  assert.ok(!vagos.members.includes(leaver.id), 'left the server → out of the gang');
  const m = gangMembers[1];
  const oldM = { ...m, roles: { ...m.roles, cache: new Collection(m.roles.cache) } };
  m.roles.cache.delete(vagos.roleId);
  await emit(Events.GuildMemberUpdate, oldM, m);
  assert.ok(!vagos.members.includes(m.id), 'gang role taken away by hand → out of the gang');
  const byHand = gangMembers[3];
  const oldH = { ...byHand, roles: { ...byHand.roles, cache: new Collection(byHand.roles.cache) } };
  byHand.roles.cache.set(vagos.roleId, guild.roles.cache.get(vagos.roleId));
  await emit(Events.GuildMemberUpdate, oldH, byHand);
  assert.ok(vagos.members.includes(byHand.id), 'gang role given by hand → on the roster');
  assert.ok(await logged('faction_members', 'Member Added By Hand • Los Vagos'));

  // the leader can't just leave
  const leave = fi(gangLeader, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(leave, factionClient, ['leave', vagos.id]));
  assert.ok(textOf(body(leave.updates[0])).includes('You lead **Los Vagos**'), 'a leader hands the gang over first');
  assert.ok(vagos.members.includes(gangLeader.id));

  // Hand over to a member; faction staff pick the leader again (New leader)
  const handMenu = fi(gangLeader, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(handMenu, factionClient, ['handmenu', vagos.id]));
  assert.ok(JSON.stringify(check(handMenu.updates[0], 'hand over')).includes(`"custom_id":"gang:hand:${vagos.id}"`));
  const handTo = fi(gangLeader, { ephemeralMessage: true, kind: 'select', values: [byHand.id] });
  await asFaction(() => fGangs.onComponent.gang(handTo, factionClient, ['hand', vagos.id]));
  assert.equal(vagos.leaderId, byHand.id);
  assert.ok(byHand.roles.cache.has(f.leaderRoleId) && !gangLeader.roles.cache.has(f.leaderRoleId), 'the Gang Leader role goes with it');
  assert.ok(vagos.members.includes(gangLeader.id), 'the old leader stays a member');
  assert.ok(textOf(body(handTo.edits[0])).includes('leads **Los Vagos** now'));
  const leaderMenu = fi(fStaff, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(leaderMenu, factionClient, ['leadermenu', vagos.id]));
  assert.ok(JSON.stringify(check(leaderMenu.updates[0], 'new leader')).includes(`"custom_id":"gang:leader:${vagos.id}"`));
  const newLeader = fi(fStaff, { ephemeralMessage: true, kind: 'select', values: [gangLeader.id] });
  await asFaction(() => fGangs.onComponent.gang(newLeader, factionClient, ['leader', vagos.id]));
  assert.equal(vagos.leaderId, gangLeader.id);
  assert.ok(gangLeader.roles.cache.has(f.leaderRoleId) && !byHand.roles.cache.has(f.leaderRoleId));
  assert.ok(textOf(body(newLeader.edits[0])).includes('who stays a member'));
  assert.ok(await logged('faction_gangs', 'New Leader • Los Vagos'));

  // a member leaves (after a yes); the leader removes one
  const quitter = gangMembers[0];
  const ask = fi(quitter, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(ask, factionClient, ['leave', vagos.id]));
  assert.ok(textOf(check(ask.updates[0], 'leave?')).includes('Leave Los Vagos?'));
  assert.ok(vagos.members.includes(quitter.id), 'nothing happens before the yes');
  const yes = fi(quitter, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(yes, factionClient, ['leaveyes', vagos.id]));
  assert.ok(!vagos.members.includes(quitter.id));
  assert.ok(!quitter.roles.cache.has(vagos.roleId) && !quitter.roles.cache.has(f.memberRoleId), 'no gang role, no gang member role');
  assert.ok(textOf(body(yes.edits[0])).includes('You left Los Vagos'));
  assert.ok(await logged('faction_members', 'Member Left • Los Vagos'));
  const kickMenu = fi(gangLeader, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(kickMenu, factionClient, ['kickmenu', vagos.id, 'm']));
  assert.ok(JSON.stringify(check(kickMenu.updates[0], 'remove a member')).includes(`"custom_id":"gang:kick:${vagos.id}:m"`));
  const kick = fi(gangLeader, { ephemeralMessage: true, kind: 'select', values: [byHand.id] });
  await asFaction(() => fGangs.onComponent.gang(kick, factionClient, ['kick', vagos.id, 'm']));
  assert.ok(!vagos.members.includes(byHand.id) && !byHand.roles.cache.has(vagos.roleId));
  assert.ok(await logged('faction_members', 'Member Removed • Los Vagos'));
  assert.equal(chat.sent.length, chatBefore, 'nothing in the gang\'s chat: leaving, new leaders and removals are only in the faction logs');

  // Disband: a form (the reason goes to the leader); closing it keeps the gang
  const disband = fi(fStaff, { ephemeralMessage: true });
  await asFaction(() => fGangs.onComponent.gang(disband, factionClient, ['disband', vagos.id]));
  const dm = disband.modals[0].toJSON();
  assert.equal(dm.custom_id, `gang:disbandform:${vagos.id}`);
  assert.equal(dm.title, 'Disband Los Vagos?');
  assert.ok(JSON.stringify(dm).includes('Can\'t be undone'));
  assert.ok(f.gangs[vagos.id], 'still there until the form is sent');
  const { categoryId, voiceId, roleId, id } = vagos;
  const gangChannels = Object.values(vagos.channels);
  assert.equal(gangChannels.length, 8);
  assert.ok([categoryId, voiceId, ...gangChannels].every((c) => channels.has(c)), 'all there before');
  const sure = fi(fStaff, { ephemeralMessage: true, fields: { reason: 'Too many strikes' } });
  await asFaction(() => fGangs.onComponent.gang(sure, factionClient, ['disbandform', id]));
  assert.ok(!f.gangs[id], 'the gang is gone');
  assert.ok(gangChannels.every((c) => !channels.has(c)), 'its channels are deleted');
  assert.ok(!channels.has(categoryId) && !channels.has(voiceId) && !guild.roles.cache.has(roleId), 'its category, voice channel and role are deleted');
  assert.ok(!gangLeader.roles.cache.has(f.leaderRoleId), 'the leader lost the Gang Leader role');
  assert.ok(!gangLeader.roles.cache.has(f.memberRoleId), 'and the gang member role');
  assert.ok(textOf(check(sure.edits[0], 'after disband')).includes('is disbanded'));
  assert.ok(dms.some((d) => d.to === gangLeader.id && textOf(body(d.payload)).includes('Too many strikes')));
  assert.ok(await logged('faction_gangs', 'Gang Disbanded • Los Vagos'));
  assert.ok(await logged('faction_gangs', 'Its 8 block(s) are free again'), 'its blocks are free for other gangs');
  await fBlocks.flushBlocks();
  const live = f.layout.cards.blocks;
  const liveText = textOf(check(channels.get(live.channelId).messages.cache.get(live.messageId).payload, 'live map after disband'));
  assert.ok(!liveText.includes(`<@&${roleId}>`) && liveText.includes('2 gangs hold 3 blocks'), `off the live map: ${liveText}`);
});

await test('faction /help: members see /gang, faction staff also see /faction; three commands, every button handled', async () => {
  const member = fi(chatter());
  await asFaction(() => fHelp.onCommand.help(member, factionClient));
  const mt = check(member.replies[0], 'faction help (member)');
  assert.equal(mt.components[0].accent_color, ui.Red.primary);
  assert.ok(textOf(mt).includes('`/gang`') && !textOf(mt).includes('`/faction`'));
  const staffHelp = fi(fStaff);
  await asFaction(() => fHelp.onCommand.help(staffHelp, factionClient));
  assert.ok(textOf(check(staffHelp.replies[0], 'faction help (staff)')).includes('`/faction`'));
  const data = factionModules.flatMap((m) => m.commands ?? []).map((c) => c.toJSON());
  assert.deepEqual(data.map((c) => c.name).sort(), ['faction', 'gang', 'help']);
  const prefixes = factionModules.flatMap((m) => Object.keys(m.onComponent ?? {}));
  for (const p of ['gang', 'fsetup', 'flayout', 'fverify', 'fticket', 'fticketform', 'fblocks', 'help']) assert.ok(prefixes.includes(p), `${p}: … buttons are handled`);
  assert.equal(new Set(prefixes).size, prefixes.length, 'no two modules claim the same buttons');
});

await test('faction server layout: old channels taken over by name, missing ones made, each with who sees and posts; panels and cards; Build + delete leftovers', async () => {
  const fLayout = await import('../src/faction/layout.js');
  const f = db.faction;
  const savedFaction = structuredClone(f);
  // a faction server like the real one (its own fake: the layout renames, moves and deletes channels)
  const LG = '400000000000000000';
  let n = 0;
  const lsnow = () => String(400000000000000000n + BigInt(++n));
  const lchannels = new Collection();
  const lroles = new Collection();
  const lg = {
    id: LG, name: 'DTRP Factions', ownerId: '1', features: [],
    roles: { cache: lroles, everyone: null, create: async (opts) => lrole(opts.name) },
    channels: {
      cache: lchannels,
      create: async (opts) => lchan(opts.name, opts.type ?? ChannelType.GuildText, opts.parent ?? null, { topic: opts.topic ?? null, overwrites: opts.permissionOverwrites ?? [], made: true }),
      setPositions: async (list) => {
        // like Discord: one request may move only one channel to another category
        if (list.filter((p) => p.parent !== undefined).length > 1) throw new Error('Only one channel can have a parent_id modified at a time');
        lg.positions = list;
        return lg;
      },
    },
    members: { me: { id: factionClient.user.id, permissions: new PermissionsBitField(PermissionsBitField.All) }, cache: new Collection(), fetch: async () => null },
  };
  lg.client = {
    ...factionClient,
    guilds: { cache: new Collection([[LG, lg]]) },
    channels: { fetch: async (id) => lchannels.get(id) ?? Promise.reject(Object.assign(new Error('Unknown Channel'), { code: 10003 })) },
  };
  function lrole(name, perms = [], { editable = true, managed = false } = {}) {
    const r = {
      id: name === '@everyone' ? LG : lsnow(), name, managed, editable, position: lroles.size, permissions: new PermissionsBitField(perms),
    };
    r.toString = () => `<@&${r.id}>`;
    lroles.set(r.id, r);
    return r;
  }
  function lchan(name, type = ChannelType.GuildText, parentId = null, { messages = 0, topic = null, overwrites = null, made = false } = {}) {
    const c = {
      id: lsnow(), name, type, parentId, topic, overwrites, made, guild: lg, guildId: LG, edits: [], sent: [],
      isTextBased: () => ![ChannelType.GuildCategory, ChannelType.GuildForum].includes(type),
      permissionsFor: () => new PermissionsBitField(PermissionsBitField.All),
    };
    c.toString = () => `<#${c.id}>`;
    const msgs = new Collection();
    const message = (payload) => {
      const msg = { id: lsnow(), payload, channel: c };
      msg.edit = async (p) => { msg.payload = p; return msg; };
      msgs.set(msg.id, msg);
      return msg;
    };
    for (let k = 0; k < messages; k++) message({ content: `an old message ${k}` });
    c.messages = {
      cache: msgs,
      fetch: async (arg) => (typeof arg === 'string'
        ? msgs.get(arg) ?? Promise.reject(Object.assign(new Error('Unknown Message'), { code: 10008 }))
        : new Collection([...msgs].slice(0, arg?.limit ?? 50))),
      edit: async (id, p) => {
        if (!msgs.has(id)) throw Object.assign(new Error('Unknown Message'), { code: 10008 });
        return msgs.get(id).edit(p);
      },
      delete: async (id) => { msgs.delete(id); },
    };
    c.send = async (payload) => {
      c.sent.push(payload);
      return message(payload);
    };
    c.edit = async (opts) => {
      c.edits.push(opts);
      if (opts.name !== undefined) c.name = opts.name;
      if (opts.parent !== undefined) c.parentId = opts.parent;
      if (opts.permissionOverwrites) c.overwrites = opts.permissionOverwrites;
      return c;
    };
    c.delete = async () => {
      c.deleted = true;
      lchannels.delete(c.id);
    };
    lchannels.set(c.id, c);
    return c;
  }
  const T = ChannelType.GuildText;
  const VC = ChannelType.GuildVoice;
  const CAT = ChannelType.GuildCategory;
  lg.roles.everyone = lrole('@everyone');
  lrole('Founder of DTRZ', [PermissionFlagsBits.Administrator]);
  const dtrzStaff = lrole('DTRZ Staff', [PermissionFlagsBits.Administrator]);
  const mgnt = lrole('Faction Mgnt', [PermissionFlagsBits.Administrator]);
  const leaderR = lrole('Faction Leader');
  const coLeader = lrole('Faction Co-Leader');
  const community = lrole('Community', [], { editable: false }); // above the bot's own role, like on the real server
  lrole('Da Trenches Faction', [], { managed: true });

  const verifyOld = lchan('✅》verify', T, null, { messages: 1 });
  const info = lchan('INFO', CAT);
  const landing = lchan('🚁𝐋𝐚𝐧𝐝𝐢𝐧𝐠-𝐏𝐚𝐝🚁', T, info.id, { messages: 3 });
  const mainDiscord = lchan('main-discord', T, info.id, { messages: 1 });
  lchan('Announcements', T, info.id);
  const rulesOld = lchan('Rules', T, info.id, { messages: 2 });
  lchan('Role-Requests', T, info.id);
  const general = lchan('General-Chat', T, info.id, { messages: 5 });
  const content = lchan('Faction-Content', T, info.id);
  const support = lchan('SUPPORT', CAT);
  const supportCh = lchan('Support', T, support.id);
  lchan('Inquiries', T, support.id);
  const oldTranscripts = lchan('Transcripts', T, support.id, { messages: 4 }); // not in the layout (the faction logs are in the staff Discord), has messages: stays
  const communityCat = lchan('Community', CAT);
  lchan('Gang-Chat', T, communityCat.id);
  const gangStrikes = lchan('Gang-Strikes', T, communityCat.id);
  const leaderChat = lchan('Gangleader-Chat', T, communityCat.id);
  const gangCall = lchan('Gang Call', VC, communityCat.id);
  const memes = lchan('old-memes', T, communityCat.id, { messages: 2 }); // not in the layout, has messages: stays
  const territories = lchan('Territories', CAT);
  lchan('open-blocks', T, territories.id);
  const vcCat = lchan('FACTIONS-VC', CAT);
  const communityVoice = lchan('Community', VC, vcCat.id); // not in the layout, empty: deleted
  const waiting = lchan('Waiting', VC, vcCat.id);
  const leadersVc = lchan('Leaders', VC, vcCat.id);
  lchan('Sit 1', VC, vcCat.id);
  const mgmtCat = lchan('MGMT-CHAT', CAT);
  const mgmtChat = lchan('Management-Chat', T, mgmtCat.id, { messages: 1 });
  lchan('Staff VC', VC, mgmtCat.id);
  const scratch = lchan('test', T, mgmtCat.id); // not in the layout, empty: deleted
  const forums = lchan('Factions', CAT);
  const g27 = lchan('g27', ChannelType.GuildForum, forums.id);
  lchan('ebk', ChannelType.GuildForum, forums.id);
  const appTickets = lchan('Application tickets', CAT);
  const oldGangs = lchan('「🏴」Gangs', CAT);
  f.gangCategoryIds = [...f.gangCategoryIds, oldGangs.id];
  // a gang's own category (the bot made it): left as it is, empty channels and all, and put right after the layout's
  const groveCat = lchan('Grove Street Families', CAT);
  const groveChat = lchan('💬︱chat', T, groveCat.id);
  const grovePlans = lchan('plans', T, groveCat.id); // made by hand in the gang's category
  f.gangs['9001'] = {
    id: '9001', guildId: LG, name: 'Grove Street Families', color: null, roleId: null, categoryId: groveCat.id, channels: { chat: groveChat.id }, voiceId: null,
    leaderId: null, members: [], level: 1, strikes: [], strikeCounter: 0, createdAt: Date.now(), createdBy: null,
  };
  const asAdmin = (opts = {}) => fakeInteraction({
    user: fAdmin.user, member: fAdmin, g: lg, c: lg.client, ephemeralMessage: true, ...opts,
  });
  const run = (i, what) => asFaction(() => fLayout.onComponent.flayout(i, lg.client, [what]));

  try {
    const nope = fakeInteraction({ user: fStaff.user, member: fStaff, g: lg, c: lg.client });
    await run(nope, 'preview');
    assert.ok(textOf(body(nope.replies[0])).includes('Manage Server'));

    // the preview: what it keeps, makes and deletes, and the bot's role being too low; nothing changes yet
    const preview = asAdmin();
    await run(preview, 'preview');
    const pv = check(preview.edits[0], 'layout preview');
    const pt = textOf(pv);
    assert.ok(pt.includes('nothing changes until you press Build') && pt.includes('Keeps') && pt.includes('Makes'));
    assert.ok(pt.includes('Landing-Pad') || pt.includes('🔫︱welcome'), 'shows the renames');
    assert.ok(pt.includes('test') && pt.includes('Application tickets') && pt.includes('old-memes'), 'what gets deleted and what stays');
    assert.ok(pt.includes('then each gang\'s own (Grove Street Families)'), 'the gangs\' categories come after the layout\'s');
    assert.ok(!pt.includes('plans') && !pt.includes('💬︱chat'), 'a gang\'s channels aren\'t leftovers');
    assert.ok(pt.includes('Move my role up first') && pt.includes(`<@&${community.id}>`), 'warns about roles above the bot');
    assert.ok(JSON.stringify(pv).includes('"custom_id":"flayout:tidy"'));
    assert.equal(landing.name, '🚁𝐋𝐚𝐧𝐝𝐢𝐧𝐠-𝐏𝐚𝐝🚁', 'the preview changes nothing');
    assert.ok(![...lchannels.values()].some((c) => c.made || c.edits.length) && !f.layout.builtAt);

    // Build + delete leftovers
    const build = asAdmin();
    await run(build, 'tidy');
    assert.ok(textOf(body(build.updates[0])).includes('Building the server layout'));
    const rt = textOf(check(build.edits[0], 'layout result'));
    assert.ok(rt.includes('Server layout built') && rt.includes('One more step') && rt.includes(`<@&${community.id}>`), 'says to drag the bot\'s role up');
    assert.ok(!rt.includes('Couldn\'t do'), `everything worked (${rt.split('\n').filter((l) => l.includes('Couldn\'t do')).join('; ')})`);
    const L = f.layout.channels;
    const C = f.layout.categories;
    const at = (key) => lchannels.get(L[key]);

    // categories: taken over (renamed) or made, in order; then each gang's own; the old gang forums' category is left as it is
    assert.equal(info.name, 'FACTION GUIDELINE');
    assert.equal(territories.name, 'FACTION SOURCES');
    assert.equal(communityCat.name, 'FACTION COMMUNITY');
    assert.equal(support.name, 'SUPPORT');
    assert.equal(forums.name, 'Factions');
    assert.equal(groveCat.name, 'Grove Street Families');
    const sorted = (type, parent) => lg.positions.map((p) => lchannels.get(p.channel)).filter((c) => c?.type === type && (parent === undefined || c.parentId === parent))
      .sort((a, b) => lg.positions.find((p) => p.channel === a.id).position - lg.positions.find((p) => p.channel === b.id).position).map((c) => c.name);
    assert.deepEqual(sorted(CAT), ['FACTION GUIDELINE', 'EVENT', 'FACTION SOURCES', 'FACTION INFORMATION', 'FACTION COMMUNITY', 'FACTION MEDIA', 'GANG INFO', 'SUPPORT', 'Grove Street Families', 'Factions']);
    assert.deepEqual(sorted(T, info.id), ['🔫︱welcome', '📋︱rules', '✅︱verify', '📣︱announcements', '📣︱mini-announcements', '📋︱faction-updates', '📖︱gang-tiers', '📄︱faction-polls', '🔗︱main-discord'], 'each category in the layout\'s order');

    // old channels: found by name (fancy fonts and emojis don't matter), renamed, moved
    for (const [ch, key, name] of [
      [landing, 'welcome', '🔫︱welcome'], [rulesOld, 'rules', '📋︱rules'], [verifyOld, 'verify', '✅︱verify'], [mainDiscord, 'mainDiscord', '🔗︱main-discord'],
      [general, 'genChat', '👥︱gen-chat'], [content, 'montages', '⭐︱montages'], [supportCh, 'support', '📨︱faction-support'],
      [gangStrikes, 'strikes', '❌︱faction-strikes'], [leaderChat, 'leaderChat', '👑︱gang-leader-chat'], [mgmtChat, 'managementChat', '💼︱management-chat'],
      [gangCall, 'gangCall', '🔊︱Gang Call'], [waiting, 'waiting', '🔊︱Waiting For Support'], [leadersVc, 'leadersVoice', '🔊︱Leaders'],
    ]) {
      assert.equal(L[key], ch.id, `${name} is the old ${key} channel`);
      assert.equal(ch.name, name);
    }
    assert.equal(verifyOld.parentId, info.id, 'moved into FACTION GUIDELINE');
    assert.equal(general.parentId, communityCat.id);
    assert.equal(content.parentId, C.media, 'moved into the new FACTION MEDIA');
    assert.equal(waiting.parentId, support.id);
    assert.equal(f.strikesChannelId, gangStrikes.id, 'strikes are posted in ❌︱faction-strikes');
    // the missing ones are made in their category
    for (const [key, name, cat] of [
      ['miniAnnouncements', '📣︱mini-announcements', 'guideline'], ['events', '🍾︱faction-events', 'event'], ['recruit', '✋︱recruit', 'sources'],
      ['gangClothing', '👕︱gang-clothing', 'information'], ['robberies', '📣︱verified-robberies', 'gangInfo'], ['applications', '📝︱applications', 'support'],
      ['sit2', '🔊︱Sit 2', 'support'],
    ]) {
      assert.ok(at(key)?.made, `${name} is made`);
      assert.equal(at(key).name, name);
      assert.equal(at(key).parentId, C[cat], `${name} is in its category`);
    }
    assert.equal(at('sit2').type, VC);
    assert.ok(at('events').topic, 'new text channels get a topic');

    // the roles: found by name, or made; saved for Setup
    assert.equal(f.verify.roleId, community.id, 'the old "Community" role is the verified role');
    assert.equal(f.leaderRoleId, leaderR.id);
    assert.equal(lroles.get(f.memberRoleId)?.name, 'Gang Member', 'no member role yet: made');
    assert.deepEqual([...f.staffRoleIds].sort(), [dtrzStaff.id, mgnt.id].sort(), 'faction staff: the "… Mgnt" and "… Staff" roles');

    // who sees and posts where
    const ow = (ch, id) => (ch.overwrites ?? []).find((o) => o.id === id);
    const allows = (ch, id, p) => !!ow(ch, id)?.allow.includes(p);
    const denies = (ch, id, p) => !!ow(ch, id)?.deny.includes(p);
    const VIEW = PermissionFlagsBits.ViewChannel;
    const SEND = PermissionFlagsBits.SendMessages;
    for (const key of ['welcome', 'rules', 'verify']) assert.ok(allows(at(key), LG, VIEW) && denies(at(key), LG, SEND), `${key}: everyone reads, nobody posts`);
    for (const key of ['announcements', 'genChat', 'gangChat', 'managementChat', 'recruit', 'support', 'applications', 'gangCall']) {
      assert.ok(denies(at(key), LG, VIEW), `${key} is hidden until they verify`);
    }
    assert.ok(allows(at('announcements'), community.id, VIEW) && denies(at('announcements'), community.id, SEND), 'verified read the announcements');
    assert.ok(allows(at('genChat'), community.id, SEND), 'and talk in gen-chat');
    assert.ok(!ow(at('gangChat'), community.id) && allows(at('gangChat'), f.memberRoleId, SEND) && allows(at('gangChat'), leaderR.id, SEND), 'gang chat: gang members and leaders');
    assert.ok(denies(at('recruit'), community.id, SEND) && allows(at('recruit'), leaderR.id, SEND) && allows(at('recruit'), coLeader.id, SEND), 'recruit: leaders and co-leaders post, verified read');
    assert.ok(!ow(at('managementChat'), community.id) && !ow(at('managementChat'), leaderR.id) && allows(at('managementChat'), mgnt.id, SEND), 'management chat: faction staff only');
    assert.ok(allows(at('managementChat'), factionClient.user.id, PermissionFlagsBits.ManageChannels), 'the bot keeps access');
    assert.ok(allows(at('gangCall'), f.memberRoleId, PermissionFlagsBits.Connect) && allows(at('staffVoice'), mgnt.id, PermissionFlagsBits.MoveMembers));
    assert.ok(denies(info, LG, VIEW) && allows(info, community.id, VIEW), 'the categories: verified members');

    // the panels and cards, red, in their channels, linking each other
    const posted = (key, slot) => {
      assert.equal(slot.channelId, L[key], `posted in ${key}`);
      const b = check(at(key).messages.cache.get(slot.messageId).payload, `${key}: panel`);
      assert.equal(b.components[0].accent_color, ui.Red.primary);
      return textOf(b);
    };
    assert.ok(posted('verify', f.verify).includes(`<#${L.rules}>`), 'the verify panel links the rules');
    posted('support', f.tickets.support);
    posted('applications', f.tickets.apply);
    const welcomeText = posted('welcome', f.layout.cards.welcome);
    for (const key of ['rules', 'verify', 'roleRequest', 'applications', 'support']) assert.ok(welcomeText.includes(`<#${L[key]}>`), `the welcome card links ${key}`);
    assert.ok(posted('rules', f.layout.cards.rules).includes('Faction Rules'));
    const rulesJson = JSON.stringify(at('rules').messages.cache.get(f.layout.cards.rules.messageId).payload);
    assert.ok(rulesJson.includes(`"url":"${rules.FACTION_RULES_PAGE}"`) && rulesJson.includes(`"url":"${rules.RULES_PAGE}"`), 'the rules card opens the faction rules page (and the server rules)');
    // /setup rules (a main-bot command) changes the faction rules link: the faction bot's card shows it right away, still red
    const rulesCardJson = () => JSON.stringify(at('rules').messages.cache.get(f.layout.cards.rules.messageId).payload);
    fSetup.register(lg.client);
    try {
      const link = fakeInteraction({ user: admin().user, options: { faction_page: 'https://rules.example.test/faction' } });
      await rules.onCommand['setup.rules'](link, client);
      assert.ok(textOf(check(link.edits[0], 'faction link saved')).includes('the faction bot\'s rules card too'));
      posted('rules', f.layout.cards.rules);
      assert.ok(rulesCardJson().includes('"url":"https://rules.example.test/faction"'), 'the faction card has the new link');
      await rules.onCommand['setup.rules'](fakeInteraction({ user: admin().user, options: { faction_page: 'default' } }), client);
      assert.ok(rulesCardJson().includes(`"url":"${rules.FACTION_RULES_PAGE}"`), 'and goes back with "default"');
    } finally {
      fSetup.register(factionClient);
    }
    assert.ok(posted('gangTiers', f.layout.cards.tiers).includes('Tier 1'));
    assert.ok(posted('strikesSystem', f.layout.cards.strikes).includes(`<#${L.strikes}>`));

    // leftovers: the empty ones and the emptied old categories are deleted, the rest stay
    assert.ok(scratch.deleted && communityVoice.deleted, 'empty channels that aren\'t in the layout are deleted');
    for (const c of [vcCat, mgmtCat, appTickets, oldGangs]) assert.ok(c.deleted, `the old ${c.name} category is deleted once it's empty`);
    assert.ok(!memes.deleted && memes.parentId === communityCat.id && rt.includes('old-memes (has messages)'), 'a leftover with messages stays where it is');
    assert.ok(!oldTranscripts.deleted && oldTranscripts.parentId === support.id && rt.includes('Transcripts (has messages)'), 'an old transcripts channel isn\'t in the layout any more, but it has messages: it stays');
    assert.ok(!Object.keys(L).some((key) => /transcripts|completedapps/i.test(key)), 'no log channels in the faction Discord: they\'re in the staff Discord\'s Faction Logs');
    assert.ok(!g27.deleted && g27.parentId === forums.id && !forums.deleted, 'the old gang forums are left as they are');
    assert.ok(!groveCat.deleted && !groveChat.deleted && !grovePlans.deleted && grovePlans.parentId === groveCat.id, 'a gang\'s category and its channels stay');
    assert.ok(!groveCat.edits.length && !groveChat.edits.length, 'and aren\'t changed');
    assert.ok(f.layout.builtAt && f.layout.builtBy === fAdmin.id && f.layout.pending === null);
    assert.ok(await logged('faction_setup', 'Server Layout Built'), 'logged in ⚙️》faction-setup');

    // building again: nothing renamed (Discord allows 2 renames per channel per 10 minutes), panels edited in place
    const renames = () => [...lchannels.values()].reduce((sum, c) => sum + c.edits.filter((x) => x.name !== undefined).length, 0);
    const sends = () => [...lchannels.values()].reduce((sum, c) => sum + c.sent.length, 0);
    const [renamedBefore, sentBefore, count] = [renames(), sends(), lchannels.size];
    const again = asAdmin();
    await run(again, 'build');
    assert.ok(textOf(check(again.edits[0], 'second build')).includes('**Made** 0 • **renamed** 0 • **moved** 0'));
    assert.equal(renames(), renamedBefore);
    assert.equal(sends(), sentBefore, 'the panels are updated, not posted again');
    assert.equal(lchannels.size, count);

    // a build cut off by a restart: finished when the bot starts
    f.layout.pending = { guildId: LG, tidy: false, by: null, at: Date.now() };
    const log = console.log;
    const lines = [];
    console.log = (...a) => lines.push(a.join(' '));
    try {
      await asFaction(() => fLayout.ready(lg.client));
    } finally {
      console.log = log;
    }
    assert.equal(f.layout.pending, null);
    assert.ok(lines.some((l) => l.includes('Server layout built')), 'it says so in the console');

    // a card the layout gained after it was built (the rules card, on the live server) is posted once when the bot starts
    Object.assign(f.layout.cards.rules, { channelId: null, messageId: null });
    const [rulesSent, welcomeSent] = [at('rules').sent.length, at('welcome').sent.length];
    console.log = () => {};
    try {
      await asFaction(() => fLayout.ready(lg.client));
      await asFaction(() => fLayout.ready(lg.client));
    } finally {
      console.log = log;
    }
    assert.equal(at('rules').sent.length, rulesSent + 1, 'posted when the bot starts, and only once');
    assert.equal(f.layout.cards.rules.channelId, L.rules);
    assert.equal(at('welcome').sent.length, welcomeSent, 'cards that are up are left alone');
  } finally {
    db.faction = savedFaction; // the rest of the tests use the faction setup from before
  }
});

await test('faction logs: everything the staff bot posted in 「🔒」Faction Logs is valid Components V2, red, with its own emojis', async () => {
  await settle(200);
  const reds = new Set(Object.values(ui.Red));
  let n = 0;
  let staffRed = 0;
  const plain = []; // logs without the staff bot's red icons + red logo
  for (const type of Object.keys(logs.LOG_TYPES).filter((k) => logs.LOG_TYPES[k].group === 'faction')) {
    const ch = staffChannels.get(db.logs[type]?.channelId);
    assert.ok(ch, `${type} has a channel`);
    assert.equal(staffChannels.get(ch.parentId)?.name, '「🔒」Faction Logs');
    for (const p of ch.sent) {
      const b = check(p, `faction log (${type})`);
      assert.ok(reds.has(b.components[0].accent_color), `${type} logs are red`);
      const s = JSON.stringify(b);
      const wrong = s.match(/<:p_\w+:\d+>|<:r_\w+:6\d+>/);
      assert.ok(!wrong, `${type} logs use the staff bot's red emojis (found ${wrong?.[0]} in "${textOf(b).slice(0, 80)}")`);
      if (/<:r_logo:7\d+>/.test(s) && /<:r_\w+:7\d+>.*<:r_\w+:7\d+>/.test(s)) staffRed++;
      else plain.push(textOf(b).split('\n')[0]);
      n++;
    }
  }
  assert.ok(n >= 20, `only ${n} faction logs`);
  // only the "connected" ones, posted before the faction bot started (its red emojis weren't there yet), may lack them
  assert.ok(plain.every((t) => t.includes(' connected')), `the staff bot's red icons + red logo in ${staffRed}/${n}; without them: ${plain.join(' | ')}`);
  console.log(`        (${n} faction logs checked)`);
});

await test('settings survive a restart (data/db.json is written)', async () => {
  const store = await import('../src/store.js');
  store.flush();
  const saved = JSON.parse(fs.readFileSync(path.join(TMP, 'data', 'db.json'), 'utf8'));
  assert.equal(saved.honeypot.caught, db.honeypot.caught);
  assert.ok(saved.logs.messages.channelId);
  assert.ok(saved.fivem.players['abc123'], 'FiveM player history is saved');
  assert.equal(saved.rules.messageIds.length, 1);
  assert.ok(Object.keys(saved.giveaways).length && Object.keys(saved.invites.joins).length && Object.keys(saved.reactionRoles).length, 'giveaways, invites and reaction roles are saved');
});

await test('every webhook log sent during the run is valid Components V2', async () => {
  await settle(400);
  for (const h of hooks.hits) await checkHit(h);
  console.log(`        (${hooks.hits.length} webhook logs checked)`);
});

// ── Summary ───────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} tests passed${failed.length ? ` — ${failed.length} failed` : ''}\n`);
process.chdir(ROOT);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* temp folder, fine to leave */ }
process.exit(failed.length ? 1 : 0);
