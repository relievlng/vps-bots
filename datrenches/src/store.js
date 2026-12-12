// Tiny JSON-file database (data/db.json). Settings changed with slash commands are saved here.
import fs from 'node:fs';
import path from 'node:path';

const DIR = path.resolve('data');
const FILE = path.join(DIR, 'db.json');

// The unusual-activity flags (🚩》unusual-activity, /logs flags): a "new player" has played less than newPlayerHours;
// bigMoney / hugeMoney: money a new player / anyone may gain within 30 minutes; richBalance: cash + bank + dirty money a
// new player may log in with; gunBurst / killStreak: guns received / kills within 10 minutes; combatLogSeconds: leaving
// this soon after a fight; alertRoleId: pinged on high-severity flags. 0 turns a rule off.
export const FLAG_DEFAULTS = Object.freeze({
  enabled: true, newPlayerHours: 5, bigMoney: 1_000_000, hugeMoney: 1_000_000, richBalance: 1_000_000, gunBurst: 4, killStreak: 4,
  combatLogSeconds: 90, alertRoleId: null,
});

const defaults = () => ({
  // log type -> { webhook?, channelId?, webhookChannelId?, webhookGuildId? }
  logs: {},
  // guildId: the staff Discord the log channels were set up in (the staff bot moves the logs there by itself)
  // staffRoleIds: the roles that can read the log channels (staffRoleId: the first of them, what older versions used)
  logSetup: { staffRoleId: null, staffRoleIds: [], categories: {}, guildId: null },
  // rules: the posted rules card; page / factionPage: links set with /setup rules (null = the pages in src/rules.js)
  rules: { channelId: null, messageIds: [], ping: false, updatedAt: null, page: null, factionPage: null },
  // ticket panel + open tickets (channelId -> { userId, type, number, openedAt, claimedBy, messageId, answers, purchase }).
  // dev: the dev ticket panel (src/tickets.js): where it is, the dev team role, its own ticket numbers, and whether the
  // first start already posted it by itself. Open dev tickets are in `open` too (with the roles they were shared with).
  tickets: {
    channelId: null, messageId: null, categoryId: null, staffRoleId: null, counter: 0, open: {},
    dev: { channelId: null, messageId: null, roleId: null, counter: 0, autoPosted: false },
  },
  // FiveM player history, keyed by license (name history, playtime, joins, txAdmin actions)
  fivem: { players: {} },
  // the unusual-activity flag settings (see FLAG_DEFAULTS above)
  flags: { ...FLAG_DEFAULTS },
  // Discord members seen joining and leaving the community server: userId -> { joins, leaves, firstJoin, lastJoin, lastLeave }
  members: {},
  verify: { channelId: null, messageId: null, roleId: null, unverifiedRoleId: null, minAccountAgeDays: 0, verified: 0 },
  // the staff bot's verify panel in your staff Discord: passing the check sends a join request to requestsChannelId,
  // where approverRoleId (management) or a higher role accepts it; then the staff role (roleId) is given.
  // requests: userId -> { n, at, joinedAt, channelId, messageId } (waiting) • denied: userId -> { at, by }
  staffVerify: {
    channelId: null, messageId: null, roleId: null, minAccountAgeDays: 0, verified: 0,
    requestsChannelId: null, approverRoleId: null, requestCounter: 0, requests: {}, denied: {},
  },
  status: { channelId: null, messageId: null },
  // changelogs (/changelog on the staff bot, posted by the main bot in your community server, src/changelog.js): the
  // channel (null = one called changelog or updates), the ping roles the ping menu offers (pingRoleIds; pingRoleId is the
  // one "updates role" older versions kept, moved into the list), the lowest staff role that may post (null = the role
  // called "management"), every changelog (n -> { n, title, version, text, image, pings, channelId, messageId, url, by,
  // byName, at, editedAt, deletedAt, … }) and the draft each person hasn't posted yet (userId -> …).
  // relayed: posts typed in the staff Development channels (staff message id -> { channelId, messageId, url, text,
  // media, files, by, byName, pinged, at, … }, the newest 200) • howto: staff Development channel id -> its how-to message
  changelog: {
    channelId: null, pingRoleId: null, pingRoleIds: [], posterRoleId: null, counter: 0, posts: {}, drafts: {}, relayed: {}, howto: {},
  },
  // the relay to the FiveM server (src/relay.js): its address, when that last changed (unix seconds), and the message
  // the FiveM bridge reads to find a new address: webhook (a link with its token, never shown), messageId, which
  // `at` it shows, and when the bot last made sure it's still there
  relay: { url: null, at: 0, webhook: null, messageId: null, shown: 0, checkedAt: 0 },
  honeypot: { channelId: null, messageId: null, action: 'kick', caught: 0 },
  automod: {
    enabled: true,
    filters: {
      spam: { enabled: true, action: 'timeout' },
      duplicates: { enabled: true, action: 'delete' },
      invites: { enabled: true, action: 'warn' },
      links: { enabled: false, action: 'delete' },
      scam: { enabled: true, action: 'timeout' },
      badwords: { enabled: true, action: 'warn' },
      mentions: { enabled: true, action: 'timeout' },
      caps: { enabled: true, action: 'delete' },
    },
    settings: { spamMessages: 6, spamSeconds: 5, maxMentions: 5, timeoutMinutes: 10, capsPercent: 75, warnThreshold: 3 },
    badWords: [],
    allowedDomains: [
      'discord.gg', 'discord.com', 'discordapp.com', 'discordapp.net', 'youtube.com', 'youtu.be', 'twitch.tv',
      'medal.tv', 'streamable.com', 'imgur.com', 'tenor.com', 'giphy.com', 'gyazo.com', 'prnt.sc',
      'cfx.re', 'fivem.net', 'tiktok.com', 'twitter.com', 'x.com', 'reddit.com', 'spotify.com',
    ],
    exemptRoles: [],
    exemptChannels: [],
  },
  cases: [],
  caseCounter: 0,
  warnings: {},
  // the line under every card: logo + name + tagline + invite link + website (/setup branding)
  // invite: a code you picked ('off' hides it) • autoInvite: the permanent invite the bot made • vanity: your vanity code
  branding: {
    name: null, tagline: null, invite: null, website: null, footer: true,
    autoInvite: null, vanity: null, logoKey: null, logoSource: null, logoHash: null,
  },
  // which copy of the logo emoji each bot has uploaded (so a new logo replaces the old one for every bot)
  emojiUploaded: { main: {}, logs: {}, faction: {} },
  welcome: { enabled: false, channelId: null, dm: true, message: null },
  // joins: memberId -> { inviterId, code, at, fake, left, vanity, uncounted } • bonus: userId -> extra invites
  invites: { joins: {}, bonus: {} },
  // messageId -> giveaway
  giveaways: {},
  // channelId -> { title, text, messageId, by, at }
  sticky: {},
  // messageId -> { guildId, channelId, own, title, description, mode, roles: [{ emoji, emojiText, roleId, label }] }
  reactionRoles: {},
  // ticket feedback: where it's posted, tickets waiting for a rating (by ticket number), the ratings so far
  feedback: { enabled: true, channelId: null, pending: {}, entries: [] },
  // restart announcements: channel (default: the status panel's channel), role to ping, the countdown in progress,
  // and the last restart's final card ({ channelId, messageId }: removed when the next restart starts)
  restarts: { enabled: true, channelId: null, roleId: null, current: null, last: null },
  // whitelist: the vouch channel + panel, the whitelist role, who can vouch (instant whitelist), every vouch
  // (id -> { voucherId, targetId, … }), and applications: where staff review them, the questions (null = the
  // standard ones), how many hours a rejected player waits, every application (id -> { userId, answers, status, … }),
  // and the vouch cards and tips to delete from the vouch channel ({ channelId, messageId, at })
  vouch: {
    enabled: false, channelId: null, messageId: null, banner: null, roleId: null, voucherRoleIds: [], reviewChannelId: null,
    storeUrl: null, counter: 0, list: {}, questions: null, cooldownHours: 24, appCounter: 0, apps: {}, expiring: [],
  },
  // staff applications (src/staffApps.js): whether they're open (and who last opened or closed them, when), the panel
  // in your community server (the first start posts it in the channel called staff-application: autoPosted), the
  // questions (null = the standard ones), the days someone waits after a denial, where they go in your staff Discord
  // (reviewChannelId, with the open/close card controlMessageId at its bottom) and every application (id -> { userId,
  // answers, status: pending | accepted | denied | removed, reviewChannelId, reviewMessageId, reviewedBy, reason, dmed, … })
  staffApps: {
    open: false, changedBy: null, changedAt: null, guildId: null, channelId: null, messageId: null, autoPosted: false,
    questions: null, waitDays: 7, reviewChannelId: null, controlMessageId: null, counter: 0, apps: {},
  },
  // screenshots and clips of FiveM players (src/evidence.js): the newest few of each player (record key -> list), and
  // what each txAdmin or Luxu ban kept from the 24 hours before it (BAN ID -> { at, key, items }), shown in its appeal
  evidence: { players: {}, bans: {} },
  // the faction bot: faction staff roles, the role every gang leader gets (and the one every gang member gets), the gang
  // tiers (how many members each tier may have), strikes (limit, days until they expire, the channel they're posted in),
  // every gang (id -> { name, roleId, categoryId, channels, voiceId, leaderId, members, level, strikes, blocks, … }; gangs
  // made before channels had forumId + posts, then oldForumId), the faction
  // tickets, the verify panel and the server layout (src/faction/layout.js: which channel is which, its info cards, and
  // a build that a restart interrupted)
  faction: {
    staffRoleIds: [], leaderRoleId: null, memberRoleId: null, voice: true, gangCategoryIds: [], setupCategoryId: null,
    levels: [
      { name: 'Tier 1', cap: 6 }, { name: 'Tier 2', cap: 10 }, { name: 'Tier 3', cap: 15 }, { name: 'Tier 4', cap: 20 }, { name: 'Tier 5', cap: 25 },
    ],
    strikeLimit: 3, strikeDays: 0, strikesChannelId: null,
    blockLimit: 9, // how many map blocks (150 m each, src/faction/blocks.js) a gang may hold; 0 = no limit
    counter: 0, gangs: {},
    tickets: {
      counter: 0, open: {}, typeCategories: {}, apply: { channelId: null, messageId: null }, support: { channelId: null, messageId: null },
    },
    verify: { channelId: null, messageId: null, roleId: null, nickname: true, verified: 0 },
    layout: {
      channels: {}, categories: {}, builtAt: null, builtBy: null, pending: null,
      cards: {
        welcome: { channelId: null, messageId: null }, tiers: { channelId: null, messageId: null }, strikes: { channelId: null, messageId: null },
        blocks: { channelId: null, messageId: null }, // the live map of every gang's blocks
      },
    },
    avatarHash: null,
  },
});

function merge(base, over) {
  if (over === undefined) return base;
  if (!base || typeof base !== 'object' || Array.isArray(base)) return over;
  const out = { ...base };
  for (const [key, value] of Object.entries(over ?? {})) out[key] = key in base ? merge(base[key], value) : value;
  return out;
}

function load() {
  try {
    return merge(defaults(), JSON.parse(fs.readFileSync(FILE, 'utf8')));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      const backup = path.join(DIR, `db.corrupt-${Date.now()}.json`);
      try { fs.copyFileSync(FILE, backup); } catch { /* ignore */ }
      console.error(`[db] data/db.json could not be read (${err.message}). A copy was saved to ${backup}; starting fresh.`);
    }
    return defaults();
  }
}

export const db = load();

let timer = null;
export function save() {
  clearTimeout(timer);
  timer = setTimeout(flush, 300);
}

export function flush() {
  clearTimeout(timer);
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(db, null, 2));
    fs.renameSync(`${FILE}.tmp`, FILE);
  } catch (err) {
    // e.g. antivirus/backup software holding the file open on Windows — try again shortly
    console.warn(`[db] Could not save data/db.json (${err.message}), retrying in 5s`);
    timer = setTimeout(flush, 5000);
  }
}

export function addCase(data) {
  const id = ++db.caseCounter;
  db.cases.push({ id, at: Date.now(), ...data });
  if (db.cases.length > 5000) db.cases.splice(0, db.cases.length - 5000);
  save();
  return id;
}

export function addWarning(userId, data) {
  (db.warnings[userId] ??= []).push({ at: Date.now(), ...data });
  save();
  return db.warnings[userId].length;
}
