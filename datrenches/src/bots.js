// Starts every bot from one program (index.js runs this, or payment.js while payment mode is on):
//  • main bot    (DISCORD_TOKEN)     — your community server: tickets, rules, verification, AutoMod, honeypot, status, moderation
//  • staff bot   (LOGS_BOT_TOKEN)    — your staff Discord: posts every log, /logs setup, /lookup, /fivem, /changelog and
//                                      the 「🛠️」Development channels (posted in your community server by the main bot)
//  • faction bot (FACTION_BOT_TOKEN) — your community server, in red: gangs, tiers, strikes, gang applications, faction tickets
// After payment mode, each bot first puts back the cards payment mode swapped for its notice (paymentHold.js).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ActivityType, Client, Events, GatewayIntentBits, Partials, PermissionFlagsBits, PermissionsBitField,
} from 'discord.js';
import { config } from './config.js';
import { db, flush, save } from './store.js';
import { syncEmojis, withEmojiSet } from './emojis.js';
import {
  flushAllDigests, logsBotConnecting, logsBotOff, logsBotReady, moveLogsToStaffServer, staffServers, updateLogChannels,
} from './logs.js';
import { factionModules, mainModules, staffModules } from './modules.js';
import { watchPaymentMode } from './paymentFlag.js';
import { onGiveUp, trackBot } from './botControl.js';
import { restoreHold } from './paymentHold.js';
import { putAllBack } from './paymentSweep.js';
import { relayReady } from './relay.js';
import { notice, v2 } from './ui.js';
import { trunc } from './util.js';

if (!config.token) {
  console.error('DISCORD_TOKEN is missing. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

/** Slash command + button/select routing for one bot. emojiSet picks that bot's copy of the emojis. */
function router(modules, emojiSet, who) {
  const commands = new Map();
  const components = new Map();
  const autocompletes = new Map();
  for (const m of modules) {
    for (const [key, fn] of Object.entries(m.onCommand ?? {})) commands.set(key, fn);
    for (const [key, fn] of Object.entries(m.onComponent ?? {})) components.set(key, fn);
    for (const [key, fn] of Object.entries(m.onAutocomplete ?? {})) autocompletes.set(key, fn);
  }
  const data = modules.flatMap((m) => m.commands ?? []).map((c) => c.toJSON());

  async function handle(interaction, client) {
    if (interaction.isAutocomplete()) {
      try {
        await autocompletes.get(interaction.commandName)?.(interaction, client);
      } catch {
        /* the suggestions just don't show */
      }
      return;
    }
    try {
      if (interaction.isChatInputCommand()) {
        // handlers are keyed "command", "command.sub" or "command.group.sub" (e.g. automod.words.add)
        const group = interaction.options.getSubcommandGroup(false);
        const sub = interaction.options.getSubcommand(false);
        const name = interaction.commandName;
        const fn = (group && sub && commands.get(`${name}.${group}.${sub}`)) || (sub && commands.get(`${name}.${sub}`)) || commands.get(name);
        if (fn) await fn(interaction, client);
      } else if (interaction.isContextMenuCommand()) {
        await commands.get(interaction.commandName)?.(interaction, client); // right-click → Apps → …
      } else if (interaction.isButton() || interaction.isAnySelectMenu() || interaction.isModalSubmit()) {
        const [prefix, ...args] = interaction.customId.split(':');
        const fn = components.get(prefix);
        if (fn) await fn(interaction, client, args);
      }
    } catch (err) {
      console.error(`[${who}] ${interaction.isCommand() ? `/${interaction.commandName}` : interaction.customId}:`, err);
      if (!interaction.isRepliable()) return;
      // an error can bring its own card (fivem.js notConnected: the commands that fix it)
      const card = err.card ?? notice('error', 'Something went wrong', `\`${trunc(err.message, 400)}\``);
      if (interaction.isCommand() && interaction.deferred && !interaction.replied) {
        await interaction.editReply(v2(card)).catch(() => null); // replace the "thinking…" message
      } else if (interaction.deferred || interaction.replied) {
        await interaction.followUp(v2(card, { ephemeral: true })).catch(() => null);
      } else {
        await interaction.reply(v2(card, { ephemeral: true })).catch(() => null);
      }
    }
  }
  return { data, handle: (interaction, client) => withEmojiSet(emojiSet, () => handle(interaction, client)) };
}

/**
 * Payment mode was on: put the cards it swapped for its notice back as they were, and take the notices out of the log
 * channels. Runs first when a bot is ready, so the features refresh their panels on top of what was there.
 */
async function putBackAfterPayment(client, key, who) {
  try {
    const res = await restoreHold(client, key, (line) => console.warn(`[${who}] ${line}`));
    if (res) console.log(`[${who}] Payment mode is off: ${res.restored} card(s) put back as they were`
      + `${res.gone ? `, ${res.gone} deleted meanwhile` : ''}${res.failed ? `, ${res.failed} not (see above)` : ''}`
      + `${res.notices ? `, deleting the payment notice in ${res.notices} log channel(s)` : ''}`);
  } catch (err) {
    console.warn(`[${who}] Could not put the cards back after payment mode: ${err.message}`);
  }
  // every other message it posted (log cards, welcome cards…): put back in the background while the bot carries on
  putAllBack(client, key, {
    warn: (line) => console.warn(`[${who}] ${line}`),
    onStart: (total, channels) => total && console.log(`[${who}] Payment mode is off: putting back ${total} message(s) that show the payment notice, `
      + `in ${channels} channel(s), the newest first (in the background, Bot Control shows how far)`),
  }).then((res) => {
    if (res?.total || res?.failed) {
      console.log(`[${who}] ${res.done} message(s) put back as they were${res.failed ? `, ${res.failed} not yet (see above)` : ''}`
        + `${res.skipped ? `, ${res.skipped} in channels it can't reach now (tried again at the next start)` : ''}`);
    }
  }).catch((err) => console.warn(`[${who}] Putting the messages back stopped: ${err.message}. It carries on at the next start.`));
}

async function registerCommands(guild, data, who) {
  try {
    await guild.commands.set(data);
    return true;
  } catch (err) {
    console.warn(`[${who}] Could not register commands in ${guild.name}: ${err.message}`);
    return false;
  }
}

const serverList = (client) => client.guilds.cache.map((g) => `${g.name} (${g.id})`);
const inviteLink = (client, permissions) => `https://discord.com/oauth2/authorize?client_id=${client.application?.id ?? client.user.id}&scope=bot+applications.commands&permissions=${permissions}`;

// What the main bot needs in your community server (moderation, AutoMod, tickets, verification, invite tracking
// needs Manage Server, reaction roles need Add Reactions, the branding invite link needs Create Invite)
const MAIN_BOT_PERMISSIONS = (1100317322422n | PermissionFlagsBits.AddReactions | PermissionFlagsBits.CreateInstantInvite).toString();

// What the staff bot needs in your staff Discord: create the log channels (Manage Channels, plus Manage Roles
// to make them private) and post the logs in them
const STAFF_BOT_PERMISSIONS = new PermissionsBitField([
  PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.UseExternalEmojis, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageRoles,
]).bitfield.toString();

// Resolved once each bot has finished starting up
let markMainReady;
let markStaffReady;
const mainReady = new Promise((resolve) => { markMainReady = resolve; });
const staffReady = new Promise((resolve) => { markStaffReady = resolve; });

// ── Main bot ──────────────────────────────────────────────────
const main = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers, // privileged — enable "Server Members Intent" in the developer portal
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent, // privileged — enable "Message Content Intent"
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildInvites,
    GatewayIntentBits.GuildExpressions ?? GatewayIntentBits.GuildEmojisAndStickers ?? 1 << 3,
    GatewayIntentBits.GuildWebhooks,
    GatewayIntentBits.GuildMessageReactions, // reaction roles
  ],
  // partials: reactions on messages sent before the bot started still count (reaction roles)
  partials: [Partials.Message, Partials.Channel, Partials.GuildMember, Partials.User, Partials.Reaction],
  allowedMentions: { parse: [] },
});
trackBot('main', main); // VPS Manager can restart it on its own (botControl.js)
const mainRouter = router(mainModules, 'main', 'main-bot');
main.on(Events.InteractionCreate, (interaction) => mainRouter.handle(interaction, main));
for (const m of mainModules) m.register?.(main);

main.once(Events.ClientReady, async () => {
  await putBackAfterPayment(main, 'main', 'main-bot');
  const servers = serverList(main);
  console.log(`[main-bot] Logged in as ${main.user.tag} — ${servers.length} server(s)${servers.length ? `: ${servers.join(', ')}` : ''}`);
  if (!servers.length) console.log(`[main-bot] Not in any server yet. Invite me: ${inviteLink(main, MAIN_BOT_PERMISSIONS)}`);
  try {
    const res = await syncEmojis(main, { set: 'main' });
    console.log(`[main-bot] ${res.total} custom emojis ready${res.created ? ` (${res.created} uploaded)` : ''}${res.failed ? `, ${res.failed} failed` : ''}`);
  } catch (err) {
    console.warn(`[main-bot] Emoji sync failed, using normal emojis instead: ${err.message}`);
  }
  for (const guild of main.guilds.cache.values()) await registerCommands(guild, mainRouter.data, 'main-bot');
  console.log(`[main-bot] ${mainRouter.data.length} slash commands registered in ${main.guilds.cache.size} server(s)`);
  for (const m of mainModules) {
    try {
      await m.ready?.(main);
    } catch (err) {
      console.warn('[main-bot] Startup step failed:', err.message);
    }
  }
  if (config.guildId && !main.guilds.cache.has(config.guildId)) console.warn(`[main-bot] GUILD_ID ${config.guildId}: I'm not in that server. Invite me first.`);
  console.log('[main-bot] Ready ✨');
  markMainReady();
});
main.on(Events.GuildCreate, async (guild) => {
  console.log(`[main-bot] Joined ${guild.name} (${guild.id})`);
  if (await registerCommands(guild, mainRouter.data, 'main-bot')) console.log(`[main-bot] ${mainRouter.data.length} slash commands registered in ${guild.name}`);
});

// ── Staff (logs) bot ──────────────────────────────────────────
let staff = null;

/** Every log belongs in your staff Discord (a server the staff bot is in and the main bot isn't): move them there. */
async function sendLogsToStaffServer() {
  await Promise.all([mainReady, staffReady]); // the main bot's server list tells the two servers apart
  try {
    const res = await moveLogsToStaffServer(staff, main);
    if (res?.missingPermissions) {
      console.warn(`[staff-bot] I need Manage Channels and Manage Roles in ${res.guild.name} to create the log channels there.`);
    } else if (res) {
      const reused = res.reused.length ? `, ${res.reused.length} reused` : '';
      console.log(`[staff-bot] Every log now goes to your staff server ${res.guild.name} (${res.created.length} log channels created${reused}) ✨`);
    }
  } catch (err) {
    console.warn(`[staff-bot] Could not move the logs to your staff server: ${err.message}`);
  }
  try {
    const res = await updateLogChannels();
    if (res?.missingPermissions) {
      console.warn(`[staff-bot] I need Manage Channels and Manage Roles in ${res.guild.name} to update the log channels.`);
    } else if (res) {
      if (res.hiddenFrom) console.log(`[staff-bot] The staff role for the logs was a role every member has, so the log channels in ${res.guild.name} are now hidden from it. Pick a staff-only role in /logs setup.`);
      if (res.renamed || res.moved || res.created.length || res.reused.length) {
        console.log(`[staff-bot] Log channels in ${res.guild.name} updated: ${res.renamed} renamed, ${res.moved ? `${res.moved} moved, ` : ''}${res.created.length} new${res.reused.length ? `, ${res.reused.length} reconnected` : ''}`);
      }
    }
  } catch (err) {
    console.warn(`[staff-bot] Could not update the log channels: ${err.message}`);
  }
  if (!staffServers(staff, main).length) {
    console.log(`[staff-bot] Invite me to your STAFF Discord (a server without the main bot) and every log moves there by itself: ${inviteLink(staff, STAFF_BOT_PERMISSIONS)}`);
  }
}

/**
 * Starts the staff bot. It reads what's typed in its 「🛠️」Development channels (changelog.js posts it in your community
 * server), which needs "Message Content Intent". When that's switched off in the developer portal, Discord refuses the
 * login, so it starts again without it: the logs, every command and the how-to in those channels work, typed posts
 * don't (the bot says so there, and /changelog post still works in them).
 */
function startStaff({ messages = true } = {}) {
  const client = new Client({
    // GuildMessages isn't privileged: it lets the bot see that someone posted (the how-to goes back to the bottom)
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, ...(messages ? [GatewayIntentBits.MessageContent] : [])],
    partials: [Partials.Message], // a post from before a restart can still be edited or deleted
    allowedMentions: { parse: [] },
  });
  staff = client;
  // Restarted on its own from VPS Manager: logs wait in the queue while it logs in again, then go out
  trackBot('staff', client, { before: () => logsBotConnecting(), after: (c) => logsBotReady(c, { main }) });
  const staffRouter = router(staffModules, 'logs', 'staff-bot');
  client.on(Events.InteractionCreate, (interaction) => staffRouter.handle(interaction, client));
  for (const m of staffModules) m.register?.(client);
  client.once(Events.ClientReady, async () => {
    await putBackAfterPayment(client, 'staff', 'staff-bot');
    const servers = serverList(client);
    console.log(`[staff-bot] Logged in as ${client.user.tag} — ${servers.length} server(s)${servers.length ? `: ${servers.join(', ')}` : ''}`);
    try {
      const res = await syncEmojis(client, { set: 'logs' });
      console.log(`[staff-bot] ${res.total} custom emojis ready${res.created ? ` (${res.created} uploaded)` : ''}${res.failed ? `, ${res.failed} failed` : ''}`);
    } catch (err) {
      console.warn(`[staff-bot] Emoji sync failed, using normal emojis instead: ${err.message}`);
    }
    for (const guild of client.guilds.cache.values()) await registerCommands(guild, staffRouter.data, 'staff-bot');
    client.user.setPresence({ activities: [{ type: ActivityType.Watching, name: 'the logs' }] });
    logsBotReady(client, { main });
    relayReady(client); // posts the relay's address for the FiveM server, and keeps it up to date
    for (const m of staffModules) {
      try {
        await withEmojiSet('logs', () => m.ready?.(client)); // e.g. the staff verify panel (posted again if it was deleted)
      } catch (err) {
        console.warn('[staff-bot] Startup step failed:', err.message);
      }
    }
    console.log(`[staff-bot] Ready — ${staffRouter.data.length} commands, posting logs${messages ? '' : ', without Message Content Intent'} ✨`);
    markStaffReady();
    if (config.factionToken) {
      // faction logs keep their red icons: the staff bot gets its own copy of the red emojis too (in the background)
      syncEmojis(client, { set: 'logs', palettes: ['red'] })
        .then((res) => console.log(`[staff-bot] ${res.total} red emojis ready for the faction logs${res.created ? ` (${res.created} uploaded)` : ''}${res.failed ? `, ${res.failed} failed` : ''}`))
        .catch((err) => console.warn(`[staff-bot] Red emoji sync failed, faction logs use the purple ones: ${err.message}`));
    }
    await sendLogsToStaffServer();
  });
  client.on(Events.GuildCreate, async (guild) => {
    console.log(`[staff-bot] Joined ${guild.name} (${guild.id})`);
    await registerCommands(guild, staffRouter.data, 'staff-bot');
    await sendLogsToStaffServer();
  });
  client.on(Events.GuildDelete, (guild) => {
    console.log(`[staff-bot] Removed from ${guild.name ?? guild.id}`);
    sendLogsToStaffServer();
  });
  client.login(config.logsToken).catch((err) => {
    if (messages && /disallowed intents|privileged intent/i.test(err.message)) {
      console.warn('[staff-bot] Discord refused "Message Content Intent" (it\'s off for the staff bot in the developer portal, Bot tab). '
        + 'Starting without it: the logs and every command work, but posts typed in the Development channels can\'t be read '
        + '(/changelog post works there). Turn it on, press Save Changes, then restart the bots.');
      startStaff({ messages: false });
      return;
    }
    logsBotOff(`login failed (${err.message})`);
    console.error(`[staff-bot] Login failed: ${err.message} — check LOGS_BOT_TOKEN in .env.`);
  });
}

if (config.logsToken && config.logsToken === config.token) {
  console.error('[staff-bot] LOGS_BOT_TOKEN is the same as DISCORD_TOKEN — the staff bot must be a separate bot. Logs are off.');
} else if (config.logsToken) {
  logsBotConnecting(); // logs wait in a queue until the staff bot is online
  startStaff();
} else {
  console.log('[logs] LOGS_BOT_TOKEN is empty — logs are off until you add the staff bot (see README, "Staff bot").');
}

// ── Faction bot (red) ─────────────────────────────────────────
// It makes gang roles, gang categories with their channels, voice and ticket channels, gives roles, sets nicknames and
// pings gang roles: Administrator.
const FACTION_BOT_PERMISSIONS = PermissionFlagsBits.Administrator.toString();
const FACTION_AVATAR = path.resolve('assets', 'faction-logo.png'); // the red Da Trenches logo
let faction = null;

/** Sets the faction bot's profile picture to the red logo (again only when the file changes) */
async function setFactionAvatar() {
  try {
    const data = fs.readFileSync(FACTION_AVATAR);
    const hash = crypto.createHash('sha1').update(data).digest('hex');
    if (db.faction.avatarHash === hash) return;
    await faction.user.setAvatar(data);
    db.faction.avatarHash = hash;
    save();
    console.log('[faction-bot] Profile picture set to the red logo');
  } catch (err) {
    console.warn(`[faction-bot] Could not set the profile picture: ${err.message}`);
  }
}

/**
 * Starts the faction bot. It asks for Server Members Intent, so it notices members leaving and gang roles changed by
 * hand. When that's switched off in the developer portal, Discord refuses the login, so it starts again without it:
 * everything else works, and /faction → Setup says what's missing.
 */
function startFaction({ members = true } = {}) {
  const client = new Client({
    intents: members ? [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] : [GatewayIntentBits.Guilds],
    partials: [Partials.GuildMember], // members leaving who weren't loaded still leave their gang
    allowedMentions: { parse: [] },
  });
  faction = client;
  trackBot('faction', client);
  const factionRouter = router(factionModules, 'faction', 'faction-bot');
  client.on(Events.InteractionCreate, (interaction) => factionRouter.handle(interaction, client));
  for (const m of factionModules) m.register?.(client);
  client.once(Events.ClientReady, () => withEmojiSet('faction', async () => {
    await putBackAfterPayment(client, 'faction', 'faction-bot');
    const servers = serverList(client);
    console.log(`[faction-bot] Logged in as ${client.user.tag} — ${servers.length} server(s)${servers.length ? `: ${servers.join(', ')}` : ''}`);
    if (!servers.length) console.log(`[faction-bot] Not in any server yet. Invite me to your community server: ${inviteLink(client, FACTION_BOT_PERMISSIONS)}`);
    try {
      const res = await syncEmojis(client, { set: 'faction' });
      console.log(`[faction-bot] ${res.total} red emojis ready${res.created ? ` (${res.created} uploaded)` : ''}${res.failed ? `, ${res.failed} failed` : ''}`);
    } catch (err) {
      console.warn(`[faction-bot] Emoji sync failed, using normal emojis instead: ${err.message}`);
    }
    await setFactionAvatar();
    for (const guild of client.guilds.cache.values()) await registerCommands(guild, factionRouter.data, 'faction-bot');
    client.user.setPresence({ activities: [{ type: ActivityType.Watching, name: 'the gangs' }] });
    for (const m of factionModules) {
      try {
        await m.ready?.(client);
      } catch (err) {
        console.warn('[faction-bot] Startup step failed:', err.message);
      }
    }
    console.log(`[faction-bot] Ready — ${factionRouter.data.length} commands in ${client.guilds.cache.size} server(s)${members ? '' : ', without Server Members Intent'} ✨`);
  }));
  client.on(Events.GuildCreate, (guild) => withEmojiSet('faction', async () => {
    console.log(`[faction-bot] Joined ${guild.name} (${guild.id})`);
    if (await registerCommands(guild, factionRouter.data, 'faction-bot')) console.log(`[faction-bot] ${factionRouter.data.length} slash commands registered in ${guild.name}`);
    if (members) await guild.members.fetch().catch(() => null); // so gang roles given or taken away by hand are noticed (see gangs.js)
  }));
  client.login(config.factionToken).catch((err) => {
    if (members && /disallowed intents/i.test(err.message)) {
      console.warn('[faction-bot] Discord refused "Server Members Intent" (it\'s off for this bot in the developer portal, Bot tab). '
        + 'Starting without it: everything works except noticing members who leave the server or gang roles changed by hand. '
        + 'Turn it on, press Save Changes, then restart the bots.');
      startFaction({ members: false });
      return;
    }
    // only the faction bot stays off: the main and staff bots keep running
    console.error(`[faction-bot] Login failed: ${err.message} — check FACTION_BOT_TOKEN in .env.`);
  });
}

if (config.factionToken && [config.token, config.logsToken].includes(config.factionToken)) {
  console.error('[faction-bot] FACTION_BOT_TOKEN is the same as another bot\'s token — the faction bot must be its own bot. It stays off.');
} else if (config.factionToken) {
  startFaction();
} else {
  console.log('[faction-bot] FACTION_BOT_TOKEN is empty — the faction bot is off until you add it (see README, "Faction bot").');
}

process.on('unhandledRejection', (err) => console.error('[unhandled]', err));
process.on('uncaughtException', (err) => console.error('[uncaught]', err)); // log it, keep the bots online

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  flushAllDigests();
  flush();
  Promise.allSettled([main.destroy(), staff?.destroy(), faction?.destroy()]).finally(() => process.exit(0));
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, shutdown);
onGiveUp(shutdown); // one bot didn't come back after its own restart: restart them all (run-bot.ps1 starts them again)

// Payment mode turned on (Bot Control or PAYMENT-MODE.bat): stop, and run-bot.ps1 starts the bots in payment mode
watchPaymentMode(false, () => {
  console.log('[payment] Payment mode was turned on: restarting the bots in payment mode');
  shutdown();
});

main.login(config.token).catch((err) => {
  console.error(`[main-bot] Login failed: ${err.message}`);
  if (/disallowed intents/i.test(err.message)) {
    console.error('-> Turn on "Server Members Intent" and "Message Content Intent" in the developer portal (Bot tab), then start the bot again.');
  }
  process.exit(1);
});
