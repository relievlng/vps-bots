// Logs. Every log is posted by the STAFF bot (LOGS_BOT_TOKEN), which lives in your staff Discord —
// the main bot never posts logs. Features call sendLog(); logs wait in a queue until the staff bot is
// online, then it posts them in the right channel (or to a webhook, if you point a type at one).
// As soon as the staff bot is in a server the main bot isn't in (your staff Discord), it creates every
// log channel there and moves all logs over by itself. /logs setup can change the channels afterwards.
import {
  ButtonStyle, ChannelSelectMenuBuilder, ChannelType, InteractionContextType, MessageFlags, PermissionFlagsBits,
  RoleSelectMenuBuilder, SlashCommandBuilder, StringSelectMenuBuilder,
} from 'discord.js';
import { config } from './config.js';
import { db, FLAG_DEFAULTS, save } from './store.js';
import { e, eObj, eUrl, retarget, withEmojiSet } from './emojis.js';
import {
  brandMark, btn, Card, Colors, notice, Red, reply, v2,
} from './ui.js';
import { clean, sleep, trunc, ts } from './util.js';

// Channel names use the "emoji》name" style, one channel per kind of event (like JD_logs), and every channel sits in a
// category with the ones that belong with it (「🔒」Member Logs, 「🔒」Message Logs, 「🔒」Voice Logs, …).
// from: the log type it was split off from. Until its own channel exists (or if making it failed), it posts there.
export const LOG_TYPES = {
  // ── your main Discord server: members ──
  members: { group: 'discord', label: 'Member Joins', icon: 'join', color: Colors.light, channel: '📥》member-joins', desc: 'Members joining: the invite they used, account age, rejoins and their history here' },
  member_leaves: { group: 'discord', label: 'Member Leaves', icon: 'leave', color: Colors.lavender, channel: '📤》member-leaves', desc: 'Members leaving or kicked: the roles they had and how long they stayed', from: 'members' },
  member_roles: { group: 'discord', label: 'Member Roles', icon: 'tag', color: Colors.royal, channel: '🏷️》member-roles', desc: 'Roles given to and taken from members, and who did it', from: 'members' },
  member_names: { group: 'discord', label: 'Names & Avatars', icon: 'pencil', color: Colors.light, channel: '👤》names-and-avatars', desc: 'Nicknames, usernames, display names and avatars changed', from: 'members' },
  boosts: { group: 'discord', label: 'Boosts', icon: 'sparkle', color: Colors.orchid, channel: '💎》boosts', desc: 'Members boosting the server, and boosts ending', from: 'members' },
  verification: { group: 'discord', label: 'Verification', icon: 'shieldcheck', color: Colors.lavender, channel: '✅》verification', desc: 'Passed and failed verifications, blocked new accounts' },
  // ── messages ──
  messages: { group: 'messages', label: 'Deleted Messages', icon: 'trash', color: Colors.primary, channel: '🗑️》deleted-messages', desc: 'Deleted messages: what they said, their files, and who deleted them' },
  message_edits: { group: 'messages', label: 'Edited Messages', icon: 'pencil', color: Colors.light, channel: '✏️》edited-messages', desc: 'Edited messages, before and after', from: 'messages' },
  message_bulk: { group: 'messages', label: 'Bulk Deletes', icon: 'list', color: Colors.deep, channel: '🧹》bulk-deletes', desc: 'Many messages deleted at once (purges, bans), with a full transcript', from: 'messages' },
  ghost_pings: { group: 'messages', label: 'Ghost Pings', icon: 'ping', color: Colors.magenta, channel: '👻》ghost-pings', desc: 'Pings deleted or edited away right after they were sent, so people got a notification for nothing', from: 'messages' },
  // ── voice ──
  voice: { group: 'voice', label: 'Voice Joins & Leaves', icon: 'voice', color: Colors.royal, channel: '🔊》voice-activity', desc: 'Members joining and leaving voice channels, and how long they stayed' },
  voice_moves: { group: 'voice', label: 'Voice Moves', icon: 'arrow', color: Colors.light, channel: '🔀》voice-moves', desc: 'Members switching voice channels themselves', from: 'voice' },
  voice_mod: { group: 'voice', label: 'Voice Moderation', icon: 'noentry', color: Colors.magenta, channel: '🔇》voice-moderation', desc: 'Server mutes and deafens, and members moved by staff', from: 'voice' },
  voice_streams: { group: 'voice', label: 'Streams & Cameras', icon: 'camera', color: Colors.orchid, channel: '📹》streams-and-cameras', desc: 'Members going live (screen share) and turning their camera on or off', from: 'voice' },
  // ── moderation ──
  mod_bans: { group: 'moderation', label: 'Discord Bans', icon: 'hammer', color: Colors.fuchsia, channel: '🔨》discord-bans', desc: 'Bans and unbans: from the bot\'s commands and from Discord itself', from: 'moderation' },
  mod_kicks: { group: 'moderation', label: 'Discord Kicks', icon: 'kick', color: Colors.orchid, channel: '👢》discord-kicks', desc: 'Kicks: from the bot\'s commands and from Discord itself', from: 'moderation' },
  mod_timeouts: { group: 'moderation', label: 'Discord Timeouts', icon: 'timeout', color: Colors.orchid, channel: '⏳》discord-timeouts', desc: 'Timeouts given and taken away', from: 'moderation' },
  mod_warns: { group: 'moderation', label: 'Discord Warnings', icon: 'warning', color: Colors.orchid, channel: '⚠️》discord-warnings', desc: 'Warnings given and cleared', from: 'moderation' },
  moderation: { group: 'moderation', label: 'Other Mod Actions', icon: 'shield', color: Colors.magenta, channel: '🛡️》mod-actions', desc: 'Purges, channel locks and other moderator actions' },
  automod: { group: 'moderation', label: 'AutoMod', icon: 'bolt', color: Colors.orchid, channel: '⚡》automod', desc: 'Spam, scams, invites, links, blocked words, mass mentions, caps' },
  honeypot: { group: 'moderation', label: 'Honeypot', icon: 'trap', color: Colors.fuchsia, channel: '🍯》honeypot', desc: 'Compromised / spam accounts caught by the honeypot channel' },
  // ── changes to the Discord server ──
  server: { group: 'changes', label: 'Server Settings', icon: 'sliders', color: Colors.deep, channel: '⚙️》server-settings', desc: 'The server\'s name, icon, banner, vanity link, verification level and owner' },
  server_channels: { group: 'changes', label: 'Channels', icon: 'hash', color: Colors.deep, channel: '📁》channels', desc: 'Channels created, deleted and changed, with their permission overrides', from: 'server' },
  server_roles: { group: 'changes', label: 'Roles', icon: 'tag', color: Colors.royal, channel: '🎭》roles', desc: 'Roles created, deleted and changed, with their permissions', from: 'server' },
  server_invites: { group: 'changes', label: 'Invites', icon: 'link', color: Colors.light, channel: '🔗》invites', desc: 'Invites created and deleted, and invite counts staff changed', from: 'server' },
  server_emojis: { group: 'changes', label: 'Emojis', icon: 'smile', color: Colors.orchid, channel: '😀》emojis', desc: 'Emojis added and removed', from: 'server' },
  server_threads: { group: 'changes', label: 'Threads', icon: 'chat', color: Colors.lavender, channel: '🧵》threads', desc: 'Threads created and deleted', from: 'server' },
  server_webhooks: { group: 'changes', label: 'Webhooks & Bots', icon: 'robot', color: Colors.fuchsia, channel: '🤖》webhooks-and-bots', desc: 'Webhooks made, changed and deleted, and bots added to the server', from: 'server' },
  bot_settings: { group: 'changes', label: 'Bot Settings', icon: 'wrench', color: Colors.grape, channel: '🔧》bot-settings', desc: 'Reaction roles and sticky messages set up or removed with the bot', from: 'server' },
  // ── tickets ──
  tickets: { group: 'tickets', label: 'Tickets', icon: 'ticket', color: Colors.light, channel: '🎫》tickets', desc: 'Tickets opened, claimed and closed — with full transcripts' },
  dev_tickets: { group: 'tickets', label: 'Dev Tickets', icon: 'wrench', color: Colors.royal, channel: '🛠️》dev-tickets', desc: 'Dev tickets (clothing, cars, guns, mapping, bots, server) opened, claimed and closed — with full transcripts' },
  feedback: { group: 'tickets', label: 'Ticket Feedback', icon: 'star', color: Colors.lavender, channel: '⭐》ticket-feedback', desc: 'Star ratings and comments members leave after their ticket is closed' },
  // ── community ──
  vouches: { group: 'community', label: 'Whitelist', icon: 'shieldcheck', color: Colors.light, channel: '🤝》whitelist', desc: 'Vouches (who vouched for who) and whitelist applications: sent, approved or rejected, by who' },
  giveaways: { group: 'community', label: 'Giveaways', icon: 'gift', color: Colors.orchid, channel: '🎉》giveaways', desc: 'Giveaways started, ended, rerolled and cancelled, with every winner' },
  changelogs: { group: 'community', label: 'Changelogs', icon: 'megaphone', color: Colors.primary, channel: '📣》changelogs', desc: 'Changelogs (/changelog) and posts from the Development channels: posted, edited and deleted, by who, and who got pinged' },
  // ── the faction bot (red, like the bot): gangs, blocks, strikes, gang applications, faction tickets and verify ──
  faction_gangs: { group: 'faction', label: 'Gangs', icon: 'flag', color: Red.primary, channel: '🏴》gangs', desc: 'Gangs created, renamed, promoted, demoted and disbanded, and leader changes' },
  faction_blocks: { group: 'faction', label: 'Gang Blocks', icon: 'map', color: Red.deep, channel: '🗺️》gang-blocks', desc: 'The blocks gangs claim on the map: picked, drawn, changed and freed, with the map', from: 'faction_gangs' },
  faction_members: { group: 'faction', label: 'Gang Members', icon: 'users', color: Red.light, channel: '👥》gang-members', desc: 'Members added to and removed from gangs, members leaving, and roles changed by hand' },
  faction_strikes: { group: 'faction', label: 'Gang Strikes', icon: 'warning', color: Red.blood, channel: '⚠️》gang-strikes', desc: 'Strikes given and taken back, and gangs reaching the strike limit' },
  faction_applications: { group: 'faction', label: 'Gang Applications', icon: 'file', color: Red.rose, channel: '📝》gang-applications', desc: 'Gang applications: sent, accepted or denied, with transcripts' },
  faction_tickets: { group: 'faction', label: 'Faction Tickets', icon: 'ticket', color: Red.crimson, channel: '🎫》faction-tickets', desc: 'Player reports, gang reports, management and support tickets, with transcripts' },
  faction_appeals: { group: 'faction', label: 'Strike Appeals', icon: 'scale', color: Red.scarlet, channel: '⚖️》strike-appeals', desc: 'Strike appeal tickets: opened, accepted and closed, with transcripts', from: 'faction_tickets' },
  faction_verify: { group: 'faction', label: 'Faction Verify', icon: 'shieldcheck', color: Red.light, channel: '✅》faction-verify', desc: 'Members verified with the faction bot, with their character name' },
  faction_setup: { group: 'faction', label: 'Faction Setup', icon: 'sliders', color: Red.dark, channel: '⚙️》faction-setup', desc: 'The faction server\'s layout and quick setup, gang channels made, and gang channels or roles deleted by hand', from: 'faction_gangs' },
  // ── your FiveM server: players ──
  fivem_reports: { group: 'players', label: 'In-Game Reports', icon: 'megaphone', color: Colors.orchid, channel: '📢》reports', desc: 'Reports players send with /report in-game, with the players nearby' },
  fivem_connecting: { group: 'players', label: 'Connecting', icon: 'globe', color: Colors.deep, channel: '📡》connecting', desc: 'Players connecting, with every identifier, before they load in', from: 'fivem_joins' },
  fivem_joins: { group: 'players', label: 'Joins', icon: 'join', color: Colors.light, channel: '🛬》joins', desc: 'Players joining: how long they were away, their playtime and history' },
  fivem_first_joins: { group: 'players', label: 'New Players', icon: 'sparkle', color: Colors.orchid, channel: '✨》new-players', desc: 'Players joining for the very first time, with every identifier and the accounts they share them with', from: 'fivem_joins' },
  fivem_leaves: { group: 'players', label: 'Leaving', icon: 'leave', color: Colors.lavender, channel: '🛫》leaving', desc: 'Players leaving: reason, session length, last postal' },
  fivem_chat: { group: 'players', label: 'Game Chat', icon: 'chat', color: Colors.lavender, channel: '💬》game-chat', desc: 'In-game chat messages' },
  fivem_commands: { group: 'players', label: 'Player Commands', icon: 'terminal', color: Colors.deep, channel: '⌨️》player-commands', desc: 'Commands players run in-game' },
  fivem_vehicles: { group: 'players', label: 'Vehicles', icon: 'car', color: Colors.royal, channel: '🚗》vehicles', desc: 'Players getting in and out of vehicles (model, plate, seat)' },
  // ── economy ──
  fivem_economy: { group: 'economy', label: 'Money', icon: 'money', color: Colors.orchid, channel: '💵》money', desc: 'Cash, bank and dirty money coming in and going out (bundled every few seconds)' },
  fivem_items: { group: 'economy', label: 'Items', icon: 'cube', color: Colors.light, channel: '📦》items', desc: 'Items players get and lose, and how: bought, crafted, given, picked up, taken', from: 'fivem_economy' },
  fivem_characters: { group: 'economy', label: 'Characters', icon: 'id', color: Colors.lavender, channel: '🪪》characters', desc: 'Characters loaded and created, with their job, gang and money', from: 'fivem_economy' },
  fivem_jobs: { group: 'economy', label: 'Jobs & Gangs', icon: 'briefcase', color: Colors.royal, channel: '💼》jobs-and-gangs', desc: 'Job and gang changes (QBCore / ESX), on and off duty', from: 'fivem_economy' },
  // ── combat ──
  fivem_kills: { group: 'combat', label: 'Kills', icon: 'skull', color: Colors.magenta, channel: '🔪》kills', desc: 'Players killed by other players: killer, victim, weapon, distance, kill streaks, map', from: 'fivem_deaths' },
  fivem_deaths: { group: 'combat', label: 'Deaths', icon: 'skull', color: Colors.magenta, channel: '💀》deaths', desc: 'Deaths with no other player involved: falls, drowning, NPCs, cars' },
  fivem_damage: { group: 'combat', label: 'Damage', icon: 'blood', color: Colors.magenta, channel: '🩸》damage', desc: 'Who hurt who: health and armour lost, weapon, distance' },
  fivem_explosions: { group: 'combat', label: 'Explosions', icon: 'boom', color: Colors.magenta, channel: '💥》explosions', desc: 'Every explosion a player causes: type and postal' },
  // ── weapons ──
  fivem_shooting: { group: 'weapons', label: 'Shots Fired', icon: 'gun', color: Colors.royal, channel: '🔫》shots-fired', desc: 'Shots fired: weapon, how many, postal (bundled every few seconds)' },
  fivem_weapons_drawn: { group: 'weapons', label: 'Weapons Drawn', icon: 'gun', color: Colors.deep, channel: '🎯》weapons-drawn', desc: 'Players pulling out a gun (bundled every few seconds)', from: 'fivem_shooting' },
  fivem_guns: { group: 'weapons', label: 'Guns Received', icon: 'gun', color: Colors.orchid, channel: '🎒》guns-received', desc: 'Guns entering a player\'s inventory, and how: bought, crafted, given, picked up', from: 'fivem_shooting' },
  // ── anticheat ──
  fivem_anticheat: { group: 'anticheat', label: 'Anticheat', icon: 'shield', color: Colors.fuchsia, channel: '🛡️》anticheat', desc: 'Mod menu signs: giving or taking weapons, freezing players, invisible explosions, spam, refused txAdmin menu use' },
  fivem_cheat_checks: { group: 'anticheat', label: 'Cheat Checks', icon: 'shield', color: Colors.magenta, channel: '🔍》cheat-checks', desc: 'What the cheat checks every 15 seconds found: super jump, damage boosts, health or armour over the maximum, injected or stopped resources', from: 'fivem_anticheat' },
  fivem_flags: { group: 'anticheat', label: 'Unusual Activity', icon: 'flag', color: Colors.fuchsia, channel: '🚩》unusual-activity', desc: 'Flags: new players with guns, lots of guns at once, kill streaks' },
  fivem_money_flags: { group: 'anticheat', label: 'Money Flags', icon: 'coins', color: Colors.fuchsia, channel: '💸》money-flags', desc: 'Flags: big money gains, and new players loading in with a lot of money', from: 'fivem_flags' },
  fivem_combat_logging: { group: 'anticheat', label: 'Combat Logging', icon: 'leave', color: Colors.fuchsia, channel: '🏃》combat-logging', desc: 'Flags: players leaving right after a fight', from: 'fivem_flags' },
  fivem_ban_evasion: { group: 'anticheat', label: 'Ban Evasion', icon: 'hammer', color: Colors.fuchsia, channel: '🕵️》ban-evasion', desc: 'Flags: players joining with an account that shares a Discord, Steam or licence with a banned player', from: 'fivem_flags' },
  fivem_screenshots: { group: 'anticheat', label: 'Screenshots', icon: 'camera', color: Colors.primary, channel: '📸》screenshots', desc: 'Screenshots of players\' screens: taken by themselves on anticheat flags and cheat checks, or with /fivem screenshot' },
  fivem_clips: { group: 'anticheat', label: 'Screen Clips', icon: 'camera', color: Colors.royal, channel: '🎥》screen-clips', desc: 'Videos of players\' screens (up to 1 minute): recorded by themselves on anticheat flags and cheat checks, or with /fivem clip and the clip buttons', from: 'fivem_screenshots' },
  // ── the FiveM server itself ──
  fivem_server: { group: 'server', label: 'Server Events', icon: 'server', color: Colors.deep, channel: '🖥️》server-events', desc: 'Server up and down, the bridge connecting, the relay address' },
  fivem_resources: { group: 'server', label: 'Resources', icon: 'cube', color: Colors.deep, channel: '🔌》resources', desc: 'Resources started, stopped and refreshed', from: 'fivem_server' },
  fivem_staff: { group: 'server', label: 'Staff Actions', icon: 'crown', color: Colors.grape, channel: '👮》staff-actions', desc: 'What staff do from Discord: /fivem announce, dm, kick, console, screenshot and /server restart' },
  fivem_custom: { group: 'server', label: 'Script Logs', icon: 'cube', color: Colors.primary, channel: '🧩》script-logs', desc: 'Anything your own scripts send with the datrenches_bridge log API' },
  // ── txAdmin: everything txAdmin reports, in its own 「🔒」txAdmin Logs category ──
  tx_menu: { group: 'txadmin', label: 'txAdmin Menu', icon: 'crown', color: Colors.grape, channel: '👑》tx-admin-menu', desc: 'The in-game txAdmin menu: noclip, godmode, super jump, spectate, teleport, bring, freeze, clear area, player IDs' },
  tx_vehicles: { group: 'txadmin', label: 'txAdmin Vehicles', icon: 'car', color: Colors.royal, channel: '🚙》tx-vehicles', desc: 'Vehicles spawned, deleted, repaired and boosted from the txAdmin menu', from: 'tx_menu' },
  tx_trolls: { group: 'txadmin', label: 'txAdmin Trolls', icon: 'skull', color: Colors.magenta, channel: '🤡》tx-trolls', desc: 'Troll actions from the txAdmin menu: drunk effect, set on fire, wild animal attacks', from: 'tx_menu' },
  tx_heals: { group: 'txadmin', label: 'txAdmin Heals', icon: 'heart', color: Colors.light, channel: '💗》tx-heals', desc: 'Players (or the whole server) healed from txAdmin', from: 'tx_menu' },
  tx_bans: { group: 'txadmin', label: 'txAdmin Bans', icon: 'hammer', color: Colors.fuchsia, channel: '🔨》tx-bans', desc: 'Bans from txAdmin: reason, duration, every identifier' },
  tx_kicks: { group: 'txadmin', label: 'txAdmin Kicks', icon: 'kick', color: Colors.orchid, channel: '🥾》tx-kicks', desc: 'Kicks from txAdmin (one player or everyone)' },
  tx_warns: { group: 'txadmin', label: 'txAdmin Warnings', icon: 'warning', color: Colors.orchid, channel: '⚠️》tx-warnings', desc: 'Warnings from txAdmin' },
  tx_revoked: { group: 'txadmin', label: 'Revoked Actions', icon: 'unlock', color: Colors.light, channel: '🔓》tx-revoked', desc: 'Bans and warnings taken back in txAdmin (unbans)' },
  tx_announcements: { group: 'txadmin', label: 'Announcements', icon: 'megaphone', color: Colors.primary, channel: '📢》tx-announcements', desc: 'Announcements sent from txAdmin' },
  tx_dms: { group: 'txadmin', label: 'Admin DMs', icon: 'mail', color: Colors.lavender, channel: '✉️》tx-dms', desc: 'Direct messages admins send players from txAdmin' },
  tx_admins: { group: 'txadmin', label: 'Admin Logins', icon: 'key', color: Colors.deep, channel: '🔑》tx-admin-logins', desc: 'Admins getting (or losing) their txAdmin permissions in-game' },
  tx_console: { group: 'txadmin', label: 'Live Console', icon: 'terminal', color: Colors.deep, channel: '⌨️》tx-live-console', desc: 'Commands run in txAdmin\'s live console' },
  tx_whitelist: { group: 'txadmin', label: 'Whitelist', icon: 'list', color: Colors.light, channel: '📋》tx-whitelist', desc: 'Whitelist adds, removals, pre-approvals and requests' },
  txadmin: { group: 'txadmin', label: 'Restarts', icon: 'restart', color: Colors.grape, channel: '🔄》tx-restarts', desc: 'Scheduled restarts, skipped restarts, shutdowns and /server restart from Discord' },
  tx_system: { group: 'txadmin', label: 'txAdmin System', icon: 'tx', color: Colors.grape, channel: '⚙️》tx-system', desc: 'txAdmin settings changes and anything else txAdmin reports' },
  // ── Luxu Admin: everything Luxu Admin reports, in its own 「🔒」Luxu Admin Logs category ──
  luxu_bans: { group: 'luxu', label: 'Luxu Bans', icon: 'hammer', color: Colors.fuchsia, channel: '🔨》luxu-bans', desc: 'Bans from Luxu Admin: reason, duration, ban ID, every identifier' },
  luxu_unbans: { group: 'luxu', label: 'Luxu Unbans', icon: 'unlock', color: Colors.light, channel: '🔓》luxu-unbans', desc: 'Bans lifted in Luxu Admin' },
  luxu_kicks: { group: 'luxu', label: 'Luxu Kicks', icon: 'kick', color: Colors.orchid, channel: '🥾》luxu-kicks', desc: 'Kicks from Luxu Admin' },
  luxu_warns: { group: 'luxu', label: 'Luxu Warnings', icon: 'warning', color: Colors.orchid, channel: '⚠️》luxu-warnings', desc: 'Warnings from Luxu Admin' },
  luxu_jail: { group: 'luxu', label: 'Luxu Jail', icon: 'lock', color: Colors.grape, channel: '⛓️》luxu-jail', desc: 'Players jailed and let out in Luxu Admin' },
  luxu_reports: { group: 'luxu', label: 'Luxu Reports', icon: 'megaphone', color: Colors.orchid, channel: '📢》luxu-reports', desc: 'Reports opened and closed in Luxu Admin' },
  luxu_duty: { group: 'luxu', label: 'Luxu Staff Duty', icon: 'crown', color: Colors.deep, channel: '🛡️》luxu-duty', desc: 'Staff going on and off duty in Luxu Admin' },
  // ── Reaper AntiCheat v4: everything Reaper catches, in its own 「🔒」Reaper AC Logs category ──
  reaper_detections: { group: 'reaper', label: 'Reaper Detections', icon: 'shield', color: Colors.magenta, channel: '🚨》reaper-detections', desc: 'Every Reaper detection: what it caught, the player, Reaper\'s screenshot + screen recording, how often they were flagged' },
  reaper_bans: { group: 'reaper', label: 'Reaper Bans', icon: 'hammer', color: Colors.fuchsia, channel: '🔨》reaper-bans', desc: 'Players Reaper banned, with the detection and evidence behind it' },
  reaper_kicks: { group: 'reaper', label: 'Reaper Kicks', icon: 'kick', color: Colors.orchid, channel: '🥾》reaper-kicks', desc: 'Players Reaper kicked' },
  reaper_evidence: { group: 'reaper', label: 'Reaper Evidence', icon: 'camera', color: Colors.primary, channel: '📸》reaper-evidence', desc: 'Reaper\'s screenshots and screen recordings: from detections, and from /fivem reaper' },
  reaper_console: { group: 'reaper', label: 'Reaper Console', icon: 'terminal', color: Colors.deep, channel: '🖥️》reaper-console', desc: 'Everything else Reaper prints in the server console (warnings, blocked events…)' },
  reaper_reports: { group: 'reaper', label: 'Reaper Daily Report', icon: 'list', color: Colors.light, channel: '📊》reaper-daily-report', desc: 'Every day: yesterday\'s detections, bans, top cheat types and the most flagged players' },
};
// One category per group, in this order: the Discord ones, the faction bot's, the FiveM server's, then the admin menus
export const GROUPS = ['discord', 'messages', 'voice', 'moderation', 'changes', 'tickets', 'community', 'faction',
  'players', 'economy', 'combat', 'weapons', 'anticheat', 'server', 'txadmin', 'luxu', 'reaper'];
// "「🔒」<name> Logs", and the icon that goes with it in /logs setup
const GROUP_NAMES = {
  discord: 'Member', messages: 'Message', voice: 'Voice', moderation: 'Moderation', changes: 'Discord Server', tickets: 'Ticket',
  community: 'Community', faction: 'Faction', players: 'Player', economy: 'Economy', combat: 'Combat', weapons: 'Weapon',
  anticheat: 'Anticheat', server: 'FiveM Server', txadmin: 'txAdmin', luxu: 'Luxu Admin', reaper: 'Reaper AC',
};
const GROUP_ICONS = {
  discord: 'users', messages: 'chat', voice: 'voice', moderation: 'hammer', changes: 'sliders', tickets: 'ticket', community: 'heart',
  faction: 'flag', players: 'gamepad', economy: 'money', combat: 'skull', weapons: 'gun', anticheat: 'shield', server: 'server',
  txadmin: 'tx', luxu: 'crown', reaper: 'shield',
};
// Groups that had another name: the FiveM Logs category kept the server logs and became 「🔒」Server Logs, then
// 「🔒」FiveM Server Logs; 「🔒」Discord Logs kept the member logs and became 「🔒」Member Logs
const RENAMED_GROUPS = { fivem: 'server' };
const OLD_GROUP_NAMES = { discord: ['Discord'], server: ['FiveM', 'Server'] };
const entries = (group) => Object.entries(LOG_TYPES).filter(([, t]) => t.group === group);
// The /logs setup panel: one heading per section. Picking a category there shows a menu with its log types.
const SECTIONS = [
  { icon: 'chat', title: 'Discord server', groups: ['discord', 'messages', 'voice', 'moderation', 'changes', 'tickets', 'community'] },
  { icon: 'flag', title: 'Factions', groups: ['faction'] },
  { icon: 'gamepad', title: 'FiveM server', groups: ['players', 'economy', 'combat', 'weapons', 'anticheat', 'server'] },
  { icon: 'tx', title: 'txAdmin', groups: ['txadmin'] },
  { icon: 'crown', title: 'Luxu Admin', groups: ['luxu'] },
  { icon: 'shield', title: 'Reaper AntiCheat', groups: ['reaper'] },
];

// Older versions had other log types: their channels carry over to the type that replaced them. The FiveM
// bans / kicks / warnings channels only held Luxu Admin logs once txAdmin got its own, so they became Luxu's.
const RENAMED_TYPES = {
  fivem_connections: 'fivem_joins', fivem_combat: 'fivem_deaths', fivem_bans: 'luxu_bans', fivem_kicks: 'luxu_kicks', fivem_warnings: 'luxu_warns',
};
// The log types of the first version (a setup from then gets the newer channels added by itself)
const FIRST_TYPES = ['messages', 'members', 'moderation', 'automod', 'honeypot', 'verification', 'voice', 'server', 'fivem_joins',
  'fivem_chat', 'fivem_deaths', 'fivem_anticheat', 'fivem_vehicles', 'fivem_economy', 'fivem_server', 'txadmin', 'fivem_custom'];
// Channel names older versions created (renamed to the new style when found). The txAdmin channel moved into the
// txAdmin category and became the restarts channel; bans / kicks / warnings moved into the Luxu Admin category.
// When the busy channels were split up (layout 7), each kept its channel, and its history, under a clearer name.
const OLD_CHANNEL_NAMES = {
  fivem_joins: ['📥・connections'], fivem_deaths: ['💀・kills-and-damage'], txadmin: ['🛠️》txadmin'],
  luxu_bans: ['🔨》bans'], luxu_kicks: ['🥾》kicks'], luxu_warns: ['⚠️》warnings'], vouches: ['🤝》vouches'],
  members: ['👥》members'], messages: ['💬》messages'], voice: ['🔊》voice'], moderation: ['🔨》moderation'],
  server: ['⚙️》server-changes'], fivem_economy: ['💰》economy-and-jobs'], fivem_shooting: ['🔫》shooting'],
};
// 2 = JD-style "emoji》name" channels, 3 = txAdmin category, 4 = Luxu Admin category,
// 5 = FiveM Logs split into Player, Combat and Server Logs, 6 = 🤝》vouches became 🤝》whitelist (it has applications too),
// 7 = the busy channels split up further, in 17 categories (Member, Message, Voice, Moderation, Discord Server, Ticket,
//     Community, Faction, Player, Economy, Combat, Weapon, Anticheat, FiveM Server, txAdmin, Luxu Admin, Reaper AC)
const LAYOUT = 7;

/** Carries a setup from an older version over (runs once when the bot starts) */
export function migrateLogTypes() {
  let changed = false;
  for (const [from, to] of Object.entries(RENAMED_TYPES)) {
    if (!db.logs[from]) continue;
    db.logs[to] ??= db.logs[from];
    delete db.logs[from];
    changed = true;
  }
  const categories = db.logSetup.categories;
  for (const [from, to] of Object.entries(RENAMED_GROUPS)) {
    if (!categories?.[from]) continue;
    categories[to] ??= categories[from];
    delete categories[from];
    changed = true;
  }
  // "known" = log types this setup already has (or had and turned off). Missing = new in this version.
  if (!Array.isArray(db.logSetup.known)) {
    db.logSetup.known = Object.keys(db.logs).length ? FIRST_TYPES.filter((k) => LOG_TYPES[k]) : [];
    changed = true;
  }
  if (changed) save();
}
migrateLogTypes();
const WEBHOOK_RE = /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[\w-]+\/?$/;

/** New log card in the colour + icon of its log type (colour can be overridden, e.g. for severity) */
export function logCard(type, title, icon, color) {
  const meta = LOG_TYPES[type];
  return new Card(color ?? meta.color).title(title, icon ?? meta.icon);
}

/**
 * Buttons under a FiveM log (logActions.js answers them): the player's whole history, and their screen right now:
 * Reaper's screenshot and a 15-second clip in one press, or a whole minute of video (key: the license their history is
 * kept under, so a server ID that was reused isn't recorded by mistake)
 */
export function playerButtons({ key = null, id = null, online = true } = {}) {
  const out = [];
  if (key && `lg:p:${key}`.length <= 100) out.push(btn(`lg:p:${key}`, 'Player history', { emoji: 'id' }));
  const k = key && key.length <= 80 ? key : '';
  if (id != null && /^\d+$/.test(String(id)) && online) {
    out.push(btn(`lg:s:${id}:${k}`, 'Screenshot + clip', { emoji: 'camera' }));
    out.push(btn(`lg:m:${id}:${k}`, 'Clip 1 min', { emoji: 'clock' }));
  }
  return out;
}

/** A button under a Discord log: everything about that member (account, roles, warnings, cases, joins, FiveM accounts) */
export const userButtons = (userId) => (/^\d{15,21}$/.test(String(userId ?? '')) ? [btn(`lg:u:${userId}`, 'User info', { emoji: 'staff' })] : []);

export function isLogChannel(channelId) {
  return Object.values(db.logs).some((t) => t && (t.channelId === channelId || t.webhookChannelId === channelId));
}

const hasTarget = (t) => Boolean(t && !t.off && (t.webhook || t.channelId));

/**
 * Where a log type goes: its own channel (or webhook); a type that was split off another one (from) posts in that one's
 * channel until it has its own; then the "all" fallback. A type turned off ({ off: true }) goes nowhere.
 */
function targetFor(type) {
  const t = db.logs[type];
  if (t?.off) return null;
  if (hasTarget(t)) return t;
  const from = LOG_TYPES[type]?.from;
  if (from && hasTarget(db.logs[from])) return db.logs[from];
  return hasTarget(db.logs.all) ? db.logs.all : null;
}

/** Where a log type goes: { channelId } or { webhook, … } (its own, else the "all" fallback), or null */
export const logTarget = (type) => targetFor(type);

// ── The staff bot ─────────────────────────────────────────────
const staff = { state: 'off', client: null, main: null, pending: [], warned: false };

export function logsBotConnecting() {
  staff.state = 'connecting';
}

/** main: the main bot's client, so the staff bot can tell your community server from your staff Discord */
export function logsBotReady(client, { main = null } = {}) {
  staff.state = 'ready';
  staff.client = client;
  staff.main = main;
  const waiting = staff.pending.splice(0);
  for (const job of waiting) deliver(job);
}

/** The staff bot's user ID (so the main bot can ignore server changes the staff bot made itself) */
export const logsBotUserId = () => staff.client?.user?.id ?? null;

export function logsBotOff(reason) {
  staff.state = 'off';
  staff.client = null;
  staff.pending = [];
  if (reason) console.warn(`[logs] Staff bot is offline: ${reason}. Logs are paused.`);
}

/** The main bot's client (it sees your community server's members, which the staff bot doesn't) */
export const mainClient = () => staff.main;

/** The staff bot's client once it's online, else null (the main bot posts staff applications through it) */
export const staffBot = () => staff.client;

// The house style of every log: the title has its icon, and a fact line ("**Reason:** …", "**By:** …") has no emoji in
// front of it, so a card reads as a tidy list. Lines that start with a name or a sentence ("**Bob** joined…",
// "⚠ **Severity: HIGH**") keep theirs: there it says what kind of thing happened.
// (a custom emoji, or the plain one used when the custom set isn't uploaded)
const FACT_EMOJI = /(^|\n)(-# )?(?:<a?:\w+:\d+>|\p{Extended_Pictographic}️?(?:‍\p{Extended_Pictographic}️?)*) (?=\*\*[^*\n]{1,40}:\*\*)/gu;
export function tidyLog(node) {
  if (Array.isArray(node)) return node.map(tidyLog);
  if (!node || typeof node !== 'object') return node;
  const out = { ...node };
  if (typeof out.content === 'string') out.content = out.content.replace(FACT_EMOJI, '$1$2');
  if (out.components) out.components = tidyLog(out.components);
  return out;
}

/**
 * Queue a log card. files: [{ name, data: Buffer }] • ping: a role ID allowed to be pinged (the card mentions it itself).
 * Buttons that run something (not links) only work when the staff bot posts the log itself: a webhook drops them.
 */
export async function sendLog(_client, type, card, { files, ping = null } = {}) {
  const meta = LOG_TYPES[type];
  if (!meta) return;
  // the footer: the logo, which log this is and when (short: the title already says what happened)
  card.footer(`${brandMark()} ${meta.label} • ${ts(Date.now(), 'f')}`);
  const job = { type, json: tidyLog(card.build().toJSON()), files, ping };
  if (staff.state === 'ready') return deliver(job);
  if (staff.state === 'connecting') {
    if (staff.pending.length < 300) staff.pending.push(job);
    return;
  }
  if (!staff.warned) {
    staff.warned = true;
    console.warn('[logs] No staff bot yet (LOGS_BOT_TOKEN in .env), so logs are not being posted.');
  }
}

/**
 * The card without the buttons that run something (webhooks can't post those; link buttons stay). A section whose
 * button goes becomes its plain text.
 */
function withoutActions(container) {
  const components = [];
  for (const c of container.components ?? []) {
    if (c.type === 1) {
      const links = (c.components ?? []).filter((x) => x.type === 2 && x.style === ButtonStyle.Link);
      if (links.length) components.push({ ...c, components: links });
    } else if (c.type === 9 && c.accessory?.type === 2 && c.accessory.style !== ButtonStyle.Link) {
      components.push(...(c.components ?? []));
    } else {
      components.push(c);
    }
  }
  return { ...container, components };
}

async function deliver({ type, json, files, ping }) {
  const target = targetFor(type);
  if (!target || !staff.client) return;
  const meta = LOG_TYPES[type];
  const container = retarget(json, 'logs'); // use the staff bot's copy of the emojis
  const toChannel = async () => {
    const channel = await staff.client.channels.fetch(target.channelId).catch(() => null);
    if (!channel?.isTextBased()) return;
    await channel.send({
      components: [{ toJSON: () => container }],
      flags: MessageFlags.IsComponentsV2,
      allowedMentions: ping ? { roles: [ping] } : { parse: [] },
      files: files?.map((f) => ({ attachment: f.data, name: f.name })),
    });
  };
  try {
    if (target.webhook && !deadHooks.has(target.webhook)) {
      enqueue(target.webhook, {
        payload: {
          username: webhookName(meta.label),
          avatar_url: eUrl(meta.icon) ?? staff.client.user?.displayAvatarURL({ extension: 'png', size: 256 }),
          flags: MessageFlags.IsComponentsV2,
          components: [withoutActions(container)],
          allowed_mentions: ping ? { roles: [ping] } : { parse: [] },
        },
        files,
        fallback: target.channelId ? toChannel : null,
      });
    } else if (target.channelId) {
      await toChannel();
    }
  } catch (err) {
    console.warn(`[logs:${type}] ${err.message}`);
  }
}

// ── Digests: busy logs (chat, vehicles, money…) are bundled into one message every few seconds ──
const digests = new Map();

export function digestLog(type, title, icon, line, { max = 12, delay = 5000 } = {}) {
  if (!LOG_TYPES[type]) return;
  const key = `${type}|${title}`;
  let d = digests.get(key);
  if (!d) digests.set(key, (d = { type, lines: [], timer: null, title, icon }));
  d.lines.push(line);
  if (d.lines.length >= max) flushDigest(key);
  else if (!d.timer) d.timer = setTimeout(() => flushDigest(key), delay);
}

export function flushDigest(key) {
  const d = digests.get(key);
  if (!d) return;
  clearTimeout(d.timer);
  d.timer = null;
  const lines = d.lines.splice(0);
  if (!lines.length) return;
  sendLog(null, d.type, logCard(d.type, `${d.title} • ${lines.length}`, d.icon).text(lines.join('\n')))
    .catch((err) => console.warn(`[logs:${d.type}] ${err.message}`));
}

export const flushAllDigests = () => [...digests.keys()].forEach(flushDigest);

// ── Optional webhooks (only if you point a log type at one with /logs set) ──
const queues = new Map();
const deadHooks = new Set();
const webhookName = (label) => `${config.brand} • ${label}`.replace(/discord|clyde/gi, '').slice(0, 80);

function enqueue(url, job) {
  let q = queues.get(url);
  if (!q) queues.set(url, (q = { running: false, jobs: [] }));
  if (q.jobs.length >= 500) q.jobs.shift();
  q.jobs.push(job);
  if (!q.running) drain(url, q);
}

async function drain(url, q) {
  q.running = true;
  while (q.jobs.length) {
    const job = q.jobs.shift();
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const res = await postWebhook(url, job);
        if (res.status === 429) {
          const body = await res.json().catch(() => ({}));
          await sleep((Number(body.retry_after) || 2) * 1000 + 250);
          continue;
        }
        if (res.status === 401 || res.status === 404) {
          if (!deadHooks.has(url)) console.warn('[logs] A log webhook was deleted or is invalid. Re-run /logs setup.');
          deadHooks.add(url);
          await job.fallback?.().catch((err) => console.warn(`[logs] Fallback channel failed: ${err.message}`));
          break;
        }
        if (res.status >= 500) {
          await sleep(2000);
          continue;
        }
        if (!res.ok) {
          console.warn(`[logs] Webhook rejected a log (${res.status}): ${(await res.text()).slice(0, 400)}`);
          break;
        }
        if (res.headers.get('x-ratelimit-remaining') === '0') {
          await sleep((Number(res.headers.get('x-ratelimit-reset-after')) || 1) * 1000 + 100);
        }
        break;
      } catch (err) {
        console.warn(`[logs] Webhook request failed: ${err.message}`);
        await sleep(2000);
      }
    }
  }
  q.running = false;
}

function postWebhook(url, { payload, files }) {
  const u = new URL(url);
  u.searchParams.set('wait', 'true');
  u.searchParams.set('with_components', 'true'); // required for Components V2 on webhooks
  if (!files?.length) {
    return fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  }
  const form = new FormData();
  form.append('payload_json', JSON.stringify({ ...payload, attachments: files.map((f, i) => ({ id: i, filename: f.name })) }));
  files.forEach((f, i) => form.append(`files[${i}]`, new Blob([f.data]), f.name));
  return fetch(u, { method: 'POST', body: form });
}

// ── /logs (staff bot) ─────────────────────────────────────────
// There are more log types than Discord allows as fixed choices (25), so the type option autocompletes
const typeChoices = [
  { name: 'All (fallback for every type not set)', value: 'all' },
  ...Object.entries(LOG_TYPES).map(([value, t]) => ({ name: `${GROUP_NAMES[t.group]} • ${t.label}`, value })),
];
const typeLabel = (type) => (type === 'all' ? 'All logs (fallback)' : LOG_TYPES[type]?.label ?? type);

export const commands = [
  new SlashCommandBuilder()
    .setName('logs')
    .setDescription('Where every log goes, and who can read them')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) => s.setName('setup').setDescription('The log panel: pick who can read the logs, create or move log channels'))
    .addSubcommand((s) => s.setName('set').setDescription('Send one kind of log to a channel (or a webhook)')
      .addStringOption((o) => o.setName('type').setDescription('Which logs (start typing)').setRequired(true).setAutocomplete(true))
      .addChannelOption((o) => o.setName('channel').setDescription('Channel in this server').addChannelTypes(ChannelType.GuildText))
      .addStringOption((o) => o.setName('webhook').setDescription('…or a webhook URL (for a channel in another server)')))
    .addSubcommand((s) => s.setName('off').setDescription('Stop posting one kind of log')
      .addStringOption((o) => o.setName('type').setDescription('Which logs (start typing)').setRequired(true).setAutocomplete(true)))
    .addSubcommand((s) => s.setName('test').setDescription('Send a test log to every log channel'))
    .addSubcommand((s) => s.setName('flags').setDescription('Unusual-activity flags: what counts as a new player, big money, a kill streak…')
      .addBooleanOption((o) => o.setName('enabled').setDescription('Turn the unusual-activity flags on or off'))
      .addNumberOption((o) => o.setName('new_player_hours').setDescription('Players with less playtime than this count as new (default 5)').setMinValue(0).setMaxValue(1000))
      .addIntegerOption((o) => o.setName('big_money').setDescription('Money a NEW player may gain in 30 min before a flag (default 50000, 0 = off)').setMinValue(0).setMaxValue(1_000_000_000))
      .addIntegerOption((o) => o.setName('huge_money').setDescription('Money ANY player may gain in 30 min before a flag (default 250000, 0 = off)').setMinValue(0).setMaxValue(1_000_000_000))
      .addIntegerOption((o) => o.setName('rich_balance').setDescription('Money a new player may log in with before a flag (default 150000, 0 = off)').setMinValue(0).setMaxValue(1_000_000_000))
      .addIntegerOption((o) => o.setName('gun_burst').setDescription('Guns one player may get in 10 min before a flag (default 4, 0 = off)').setMinValue(0).setMaxValue(100))
      .addIntegerOption((o) => o.setName('kill_streak').setDescription('Kills in 10 min before a flag (default 4, 0 = off)').setMinValue(0).setMaxValue(100))
      .addIntegerOption((o) => o.setName('combat_log_seconds').setDescription('Leaving this many seconds after a fight is flagged (default 90, 0 = off)').setMinValue(0).setMaxValue(3600))
      .addRoleOption((o) => o.setName('alert_role').setDescription('Role to ping on HIGH flags'))
      .addBooleanOption((o) => o.setName('no_alert').setDescription('Stop pinging a role on HIGH flags'))),
];

// ── /logs flags ───────────────────────────────────────────────
const flagSettings = () => ({ ...FLAG_DEFAULTS, ...(db.flags ?? {}) });
const FLAG_OPTIONS = [
  ['enabled', 'enabled', 'getBoolean'], ['newPlayerHours', 'new_player_hours', 'getNumber'], ['bigMoney', 'big_money', 'getInteger'],
  ['hugeMoney', 'huge_money', 'getInteger'], ['richBalance', 'rich_balance', 'getInteger'], ['gunBurst', 'gun_burst', 'getInteger'],
  ['killStreak', 'kill_streak', 'getInteger'], ['combatLogSeconds', 'combat_log_seconds', 'getInteger'],
];
const usd = (n) => `$${Math.round(Number(n) || 0).toLocaleString('en-US')}`;

/** What gets flagged with the current settings, and how many flags the last 24 hours had */
export function flagsCard({ changed = [] } = {}) {
  const f = flagSettings();
  const off = (v) => !(Number(v) > 0);
  const mark = (key) => (changed.includes(key) ? ` ${e('pencil')}` : '');
  const rule = (key, icon, text) => `${off(f[key]) ? e('minus') : e(icon)} ${off(f[key]) ? `~~${text}~~ *(off)*` : text}${mark(key)}`;
  const since = Date.now() - 864e5;
  const recent = Object.values(db.fivem?.players ?? {}).flatMap((r) => (r.flags ?? []).filter((x) => x.at >= since));
  const high = recent.filter((x) => x.severity === 'high').length;
  const firsts = Object.values(db.fivem?.players ?? {}).map((r) => r.firstSeen).filter(Boolean);
  const flagChannels = ['fivem_flags', 'fivem_money_flags', 'fivem_combat_logging', 'fivem_ban_evasion'].map((k) => LOG_TYPES[k].channel);
  const card = new Card(Colors.fuchsia).title('Unusual-Activity Flags', 'flag', `Posted in ${flagChannels.slice(0, -1).join(', ')} and ${flagChannels.at(-1)}`);
  if (changed.length) card.text(`${e('check')} **Saved.** The changes are marked with ${e('pencil')}.`);
  card.text([
    `${f.enabled ? e('online') : e('offline')} **${f.enabled ? 'On' : 'Off'}**${mark('enabled')} • **Last 24 hours:** ${recent.length} flag${recent.length === 1 ? '' : 's'}${high ? ` (${high} high)` : ''}`,
  ]).sep().text([
    '**What gets flagged**',
    rule('newPlayerHours', 'sparkle', `**New player** = under **${f.newPlayerHours}h** played`),
    rule('newPlayerHours', 'gun', 'A new player with a **gun** (got one, pulled one out, shot or hurt someone with one)'),
    rule('gunBurst', 'gun', `Anyone getting **${f.gunBurst}+ guns** within 10 minutes`),
    rule('bigMoney', 'money', `A new player gaining **${usd(f.bigMoney)}+** within 30 minutes`),
    rule('hugeMoney', 'money', `Anyone gaining **${usd(f.hugeMoney)}+** within 30 minutes`),
    rule('richBalance', 'coins', `A new player loading a character with **${usd(f.richBalance)}+**`),
    rule('killStreak', 'skull', `**${f.killStreak}+ kills** within 10 minutes, or the same player killed 3 times in 30 minutes`),
    rule('combatLogSeconds', 'leave', `Leaving within **${f.combatLogSeconds}s** of a fight (combat logging)`),
    `${e('users')} Joining with an account that shares a Discord, Steam or licence with a **banned** player (ban evasion)`,
    `${e('megaphone')} **Ping on HIGH flags:** ${f.alertRoleId ? `<@&${f.alertRoleId}>` : 'nobody'}${mark('alertRoleId')}`,
  ]).sep().text([
    '-# Change any of these with `/logs flags` (0 turns a rule off). Money counts what came in minus what went out, so moving bank → cash is never flagged.',
    firsts.length ? `-# Playtime only counts from ${ts(Math.min(...firsts), 'D')}, when the logs started, so in the first days long-time players can look new.` : null,
  ]);
  return card;
}

function setFlags(interaction) {
  const f = (db.flags ??= { ...FLAG_DEFAULTS });
  const changed = [];
  for (const [key, option, getter] of FLAG_OPTIONS) {
    const value = interaction.options[getter](option);
    if (value == null) continue;
    f[key] = value;
    changed.push(key);
  }
  const role = interaction.options.getRole('alert_role');
  if (role) {
    if (role.id === interaction.guild?.id) return reply(interaction, 'error', 'Pick a role', '@everyone can\'t be the alert role. Pick a staff role.');
    f.alertRoleId = role.id;
    changed.push('alertRoleId');
  }
  if (interaction.options.getBoolean('no_alert')) {
    f.alertRoleId = null;
    changed.push('alertRoleId');
  }
  if (changed.length) save();
  return interaction.reply(v2(flagsCard({ changed }), { ephemeral: true }));
}

/** Suggestions for the "type" option of /logs set and /logs off */
export const onAutocomplete = {
  logs: (interaction) => {
    const q = String(interaction.options.getFocused() ?? '').toLowerCase();
    const hits = typeChoices.filter((c) => !q || c.name.toLowerCase().includes(q) || c.value.includes(q));
    return interaction.respond(hits.slice(0, 25));
  },
};

/** The server (that the staff bot is in) a channel belongs to */
const serverOf = (channelId) => (channelId ? staff.client?.guilds?.cache?.find((g) => g.channels.cache.has(channelId)) ?? null : null);

function describeTarget(t, guild) {
  if (t?.off || (!t?.webhook && !t?.channelId)) return '*off*';
  if (t.webhook) return `${e('link')} webhook${deadHooks.has(t.webhook) ? ` ${e('warning')} **broken**` : ''}`;
  if (guild && !guild.channels.cache.has(t.channelId)) {
    const other = serverOf(t.channelId);
    if (other) return `#${clean(other.channels.cache.get(t.channelId).name)} *(in ${clean(trunc(other.name, 25))})*`;
    return `${e('warning')} *channel was deleted*`;
  }
  return `<#${t.channelId}>`;
}

const channelOk = (guild, id) => !!id && !!guild?.channels.cache.has(id);
const configuredCount = (guild) => Object.keys(LOG_TYPES).filter((k) => db.logs[k]?.webhook || channelOk(guild, db.logs[k]?.channelId)).length;
const connectedAnywhere = () => Object.keys(LOG_TYPES).filter((k) => db.logs[k]?.webhook || serverOf(db.logs[k]?.channelId)).length;

// ── Your staff Discord ────────────────────────────────────────
// A server the staff bot is in and the main bot isn't is your staff Discord: the logs belong there.

/** True for your community server: the main bot is in it (or it's GUILD_ID) */
function sharedWithMain(guild, main = staff.main) {
  return guild.id === config.guildId || !!main?.guilds.cache.has(guild.id);
}

/** Servers only the staff bot is in (your staff Discord), the one it joined first at the top */
export function staffServers(staffClient = staff.client, main = staff.main) {
  if (!staffClient?.guilds?.cache) return [];
  return [...staffClient.guilds.cache.values()]
    .filter((g) => g.available !== false && !sharedWithMain(g, main))
    .sort((a, b) => (a.joinedTimestamp ?? 0) - (b.joinedTimestamp ?? 0));
}

/** The server most log channels are in (or null) */
function logsHome() {
  const counts = new Map();
  for (const key of Object.keys(LOG_TYPES)) {
    const g = serverOf(db.logs[key]?.channelId);
    if (g) counts.set(g, (counts.get(g) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/** Where the logs are when they're not in this server; locked = they're in your staff Discord and this is the community server */
function logsElsewhere(guild) {
  const home = logsHome();
  if (!home || home.id === guild.id) return null;
  return { home, locked: sharedWithMain(guild) && !sharedWithMain(home) };
}

export function setupPanel(guild, { pick = null, group: picked = null, note = null } = {}) {
  const s = db.logSetup;
  if (pick && !LOG_TYPES[pick]) pick = null;
  const group = pick ? LOG_TYPES[pick].group : GROUPS.includes(picked) ? picked : null;
  const total = Object.keys(LOG_TYPES).length;
  const done = configuredCount(guild); // log channels in this server
  const away = logsElsewhere(guild);
  const connected = away ? connectedAnywhere() : done;
  const card = new Card(Colors.primary).title(`${config.brand} — Log Setup`, 'sliders', 'Every log from your main server and your FiveM server is posted here by this bot.');
  if (away) {
    card.text(away.locked
      ? `${e('info')} **Your logs are posted in your staff server, ${clean(away.home.name)}.** Run \`/logs setup\` there to change them.`
      : `${e('info')} Your logs are posted in **${clean(away.home.name)}** right now. Creating the log channels here moves them to this server.`);
  }
  if (note) card.text(note);
  card.sep();
  // per category: one line for the log types in their usual place, and a row for each one that isn't (moved, webhook, off…)
  const row = ([key, t]) => {
    const own = db.logs[key];
    const borrowed = !own?.off && !hasTarget(own) && t.from && hasTarget(db.logs[t.from]);
    return `${e(t.icon)} **${t.label}** → ${borrowed
      ? `${describeTarget(db.logs[t.from], guild)} *(with ${LOG_TYPES[t.from].label} until it has its own channel)*`
      : describeTarget(own, guild)}`;
  };
  const channelById = (id) => (id ? guild.channels.cache.get(id) ?? serverOf(id)?.channels.cache.get(id) ?? null : null);
  for (const section of SECTIONS) {
    const lines = [`### ${e(section.icon)} ${section.title}`];
    for (const g of section.groups) {
      const list = entries(g);
      const categoryId = s.categories?.[g];
      const inPlace = ([key]) => !db.logs[key]?.webhook && !db.logs[key]?.off && !!categoryId && channelById(db.logs[key]?.channelId)?.parentId === categoryId;
      const fine = list.filter(inPlace);
      const category = channelById(categoryId);
      const elsewhere = category?.guild && category.guild.id !== guild.id ? ` *(in ${clean(trunc(category.guild.name, 25))})*` : '';
      if (fine.length) lines.push(`${e('check')} **${clean(category?.name ?? categoryName(g))}**${elsewhere}: ${fine.length === list.length ? `all ${list.length}` : `${fine.length} of ${list.length}`} log types`);
      lines.push(...list.filter((x) => !inPlace(x)).map(row));
    }
    card.text(lines);
  }
  card.sep();
  const readers = logRoleIds().filter((id) => guild.roles.cache.has(id)).slice(0, MAX_LOG_ROLES);
  card.text(`${e('staff')} **Who can see the log channels:** ${readers.length ? `${roleList(readers)} (and admins)` : 'only admins — pick your staff roles below'}`);
  const roleMenu = new RoleSelectMenuBuilder().setCustomId('logsetup:role').setPlaceholder('Pick the roles that can read the logs')
    .setMinValues(0).setMaxValues(MAX_LOG_ROLES);
  if (readers.length) roleMenu.setDefaultRoles(...readers);
  card.select(roleMenu);
  const createLabel = away?.locked ? 'Logs live in your staff server'
    : done < total ? `Create ${total - done} log channel${total - done === 1 ? '' : 's'}` : 'All log channels exist';
  card.buttons(
    btn('logsetup:create', createLabel, { style: ButtonStyle.Primary, emoji: 'sparkle', disabled: !!away?.locked || done >= total }),
    btn('logsetup:test', 'Send test logs', { emoji: 'check', disabled: connected === 0 }),
    btn('logsetup:refresh', 'Refresh', { emoji: 'restart' }),
  );
  card.sep();
  card.text(`${e('hash')} **Or choose the channel for one log type yourself:** pick its category, then the log type.`);
  // one menu with every category, then one with the log types of the category picked (a menu holds 25 at most)
  card.select(new StringSelectMenuBuilder()
    .setCustomId('logsetup:group')
    .setPlaceholder('Pick a log category…')
    .addOptions(GROUPS.map((g) => ({
      label: categoryName(g).replace(/^「🔒」/, ''), value: g, emoji: eObj(GROUP_ICONS[g] ?? 'list'), default: g === group,
      description: trunc(entries(g).map(([, t]) => t.label).join(', '), 100),
    }))));
  if (group) {
    card.select(new StringSelectMenuBuilder()
      .setCustomId(`logsetup:type:${group}`)
      .setPlaceholder(`Pick a log type in ${categoryName(group).replace(/^「🔒」/, '')}…`)
      .addOptions(entries(group).slice(0, 25).map(([key, t]) => ({
        label: t.label, value: key, description: trunc(t.desc, 100), emoji: eObj(t.icon), default: key === pick,
      }))));
  }
  if (pick) {
    card.select(new ChannelSelectMenuBuilder()
      .setCustomId(`logsetup:channel:${pick}`)
      .setChannelTypes(ChannelType.GuildText)
      .setPlaceholder(`Channel for ${LOG_TYPES[pick].label}`));
    card.buttons(btn(`logsetup:off:${pick}`, `Turn off ${LOG_TYPES[pick].label}`, { emoji: 'minus' }));
  }
  card.footer(`${connected}/${total} log types connected • only people with Manage Server can change this`);
  return card;
}

/** Roles regular members have (@everyone, the verified role): never allowed to read the staff logs */
const isMemberRole = (guild, roleId) => roleId === guild.id || roleId === db.verify.roleId || roleId === db.verify.unverifiedRoleId;

// ── Who can read the logs: the roles picked in /logs setup (plus admins) ──
const MAX_LOG_ROLES = 10;

/** The roles that can read the log channels (older versions kept only one, in staffRoleId) */
export function logRoleIds() {
  const s = db.logSetup;
  if (Array.isArray(s.staffRoleIds) && s.staffRoleIds.length) return [...s.staffRoleIds];
  return s.staffRoleId ? [s.staffRoleId] : [];
}

function setLogRoles(ids) {
  db.logSetup.staffRoleIds = [...new Set(ids)];
  db.logSetup.staffRoleId = db.logSetup.staffRoleIds[0] ?? null; // what older versions read
}

/** "<@&a>", "<@&a> and <@&b>", "<@&a>, <@&b> and <@&c>" */
function roleList(ids) {
  const tags = ids.map((id) => `<@&${id}>`);
  return tags.length > 1 ? `${tags.slice(0, -1).join(', ')} and ${tags.at(-1)}` : tags[0] ?? '';
}

const READ_LOGS = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];

const overwritesFor = (guild) => {
  const me = guild.members.me;
  const readers = logRoleIds().filter((id) => guild.roles.cache.has(id) && !isMemberRole(guild, id));
  return [
    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
    { id: me.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AttachFiles, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.UseExternalEmojis] },
    ...readers.map((id) => ({ id, allow: READ_LOGS })),
  ];
};

/** Takes a role's access to every log category and channel in this server away */
async function removeRoleAccess(guild, roleId) {
  const ids = [...Object.values(db.logSetup.categories ?? {}), ...Object.values(db.logs).map((t) => t?.channelId)].filter(Boolean);
  for (const id of new Set(ids)) {
    const ch = guild.channels.cache.get(id);
    if (ch) await ch.permissionOverwrites.delete(roleId, 'Log setup: regular members must not read the staff logs').catch(() => null);
  }
}

// Categories are called 「🔒」Member Logs, 「🔒」Player Logs, 「🔒」txAdmin Logs… (the first version: "<brand> • Discord Logs").
// Old names are in OLD_GROUP_NAMES: 「🔒」Discord Logs became 「🔒」Member Logs, 「🔒」FiveM Logs → Server Logs → FiveM Server Logs.
const categoryName = (group) => `「🔒」${GROUP_NAMES[group]} Logs`;
const oldCategoryNames = (group) => [GROUP_NAMES[group], ...(OLD_GROUP_NAMES[group] ?? [])]
  .flatMap((name) => [`「🔒」${name} Logs`, `${config.brand} • ${name} Logs`])
  .filter((name) => name !== categoryName(group));

/** The log category of a group in this server: the one made before, one with its (old) name, or a new one */
async function ensureCategory(guild, group) {
  const s = db.logSetup;
  s.categories ??= {};
  let category = guild.channels.cache.get(s.categories[group])
    ?? guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && [categoryName(group), ...oldCategoryNames(group)].includes(c.name));
  if (!category) {
    category = await guild.channels.create({
      name: categoryName(group), type: ChannelType.GuildCategory, permissionOverwrites: overwritesFor(guild), reason: 'Log setup',
    });
  }
  s.categories[group] = category.id;
  return category;
}
const plainName = (name) => String(name ?? '').toLowerCase().replace(/[^a-z0-9-]/g, ''); // '💬》messages' -> 'messages'
const sameName = (a, b) => String(a ?? '').replace(/️/g, '') === String(b ?? '').replace(/️/g, '');
const defaultNames = (key) => [LOG_TYPES[key].channel, ...(OLD_CHANNEL_NAMES[key] ?? [])].filter(Boolean).map(plainName);

/**
 * Creates the log categories and every missing log channel in this server (only: just these log types).
 * Log channels that already exist here (same name, in the log category) are reused instead of duplicated.
 * Returns the log types it connected: { created, reused }.
 */
export async function createLogChannels(guild, { only = null } = {}) {
  const s = db.logSetup;
  s.categories ??= {};
  const created = [];
  const reused = [];
  for (const group of GROUPS) {
    const missing = entries(group).filter(([key]) => (!only || only.includes(key))
      && !db.logs[key]?.webhook && !channelOk(guild, db.logs[key]?.channelId));
    if (!missing.length) continue;
    const category = await ensureCategory(guild, group);
    for (const [key, t] of missing) {
      const existing = guild.channels.cache.find((c) => c.parentId === category.id && c.type === ChannelType.GuildText
        && defaultNames(key).includes(plainName(c.name)));
      const ch = existing ?? await guild.channels.create({
        name: t.channel, type: ChannelType.GuildText, parent: category.id, topic: t.desc,
        permissionOverwrites: overwritesFor(guild), reason: 'Log setup',
      });
      db.logs[key] = { channelId: ch.id };
      (existing ? reused : created).push(key);
    }
  }
  s.known = [...new Set([...(s.known ?? []), ...(only ?? Object.keys(LOG_TYPES))])];
  save();
  return { created, reused };
}

/** Gives log channels and categories that still have an older default name the current one (names you chose stay). */
async function renameLogChannels(guild) {
  let renamed = 0;
  let failed = 0;
  const rename = (ch, name) => ch.setName(name, 'Log channels: new layout').then(() => { renamed += 1; }, () => { failed += 1; });
  for (const [key, t] of Object.entries(LOG_TYPES)) {
    const ch = guild.channels.cache.get(db.logs[key]?.channelId);
    if (ch && !sameName(ch.name, t.channel) && defaultNames(key).includes(plainName(ch.name))) await rename(ch, t.channel);
  }
  for (const group of GROUPS) {
    const cat = guild.channels.cache.get(db.logSetup.categories?.[group]);
    if (cat && oldCategoryNames(group).includes(cat.name)) await rename(cat, categoryName(group));
  }
  return { renamed, failed };
}

/**
 * Moves log channels that sit in another group's log category into their own (e.g. 💀》deaths from FiveM Logs into
 * Combat Logs), making that category when it's missing. Channels you named or placed yourself stay where they are.
 * Returns how many moved.
 */
async function regroupLogChannels(guild) {
  let moved = 0;
  for (const [key, t] of Object.entries(LOG_TYPES)) {
    const ch = guild.channels.cache.get(db.logs[key]?.channelId);
    if (!ch || ch.parentId === db.logSetup.categories?.[t.group]) continue;
    const inOurCategory = !!ch.parentId && Object.values(db.logSetup.categories ?? {}).includes(ch.parentId);
    if (!inOurCategory || !defaultNames(key).includes(plainName(ch.name))) continue;
    const category = await ensureCategory(guild, t.group).catch(() => null);
    if (!category || ch.parentId === category.id) continue;
    // the channel keeps its own permissions (the same as the category's, unless you changed them)
    const ok = await ch.setParent(category.id, { lockPermissions: false, reason: 'Log channels: new categories' }).then(() => true, () => false);
    if (ok) moved += 1;
  }
  return moved;
}

// how Discord sorts channels: by position, then by ID (older first)
const byPosition = (a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0)
  || String(a.id).length - String(b.id).length || String(a.id).localeCompare(String(b.id));

/**
 * Puts the log categories together in the order of GROUPS (where the first one already is; other categories keep
 * their order), and the channels in each category in the order of LOG_TYPES (reports, joins, leaving, …)
 */
async function orderLogChannels(guild) {
  if (typeof guild.channels.setPositions !== 'function') return;
  const positions = [];
  for (const group of GROUPS) {
    const category = db.logSetup.categories?.[group];
    entries(group)
      .map(([key]) => guild.channels.cache.get(db.logs[key]?.channelId))
      .filter((ch) => ch && ch.parentId === category)
      .forEach((ch, position) => positions.push({ channel: ch.id, position }));
  }
  if (positions.length) await guild.channels.setPositions(positions).catch((err) => console.warn(`[logs] Could not sort the log channels: ${err.message}`));
  // the categories in a second step, so the channels are sorted even if Discord refuses this one
  const ours = [...new Set(GROUPS.map((g) => guild.channels.cache.get(db.logSetup.categories?.[g])).filter(Boolean))];
  const all = [...guild.channels.cache.filter((c) => c.type === ChannelType.GuildCategory).values()].sort(byPosition);
  const first = all.findIndex((c) => ours.includes(c));
  if (first < 0) return;
  const others = all.filter((c) => !ours.includes(c));
  const sorted = [...others.slice(0, first), ...ours, ...others.slice(first)];
  if (sorted.every((c, i) => c === all[i])) return;
  await guild.channels.setPositions(sorted.map((c, position) => ({ channel: c.id, position })))
    .catch((err) => console.warn(`[logs] Could not sort the log categories: ${err.message}`));
}

/** Give these roles access to every log category/channel, and take it away from the roles that had it before. */
async function applyLogRoles(guild, roleIds, previous = []) {
  const ids = [...Object.values(db.logSetup.categories ?? {}), ...Object.values(db.logs).map((t) => t?.channelId)].filter(Boolean);
  const removed = previous.filter((id) => !roleIds.includes(id));
  for (const id of new Set(ids)) {
    const ch = guild.channels.cache.get(id);
    if (!ch) continue;
    for (const roleId of roleIds) {
      if (ch.permissionOverwrites.cache?.get(roleId)?.allow?.has?.(READ_LOGS)) continue; // already can
      await ch.permissionOverwrites.edit(roleId, { ViewChannel: true, ReadMessageHistory: true }, { reason: 'Log setup: staff role' }).catch(() => null);
    }
    for (const roleId of removed) await ch.permissionOverwrites.delete(roleId, 'Log setup: previous staff role').catch(() => null);
  }
}

// Faction logs look like the faction bot (red icons, red logo), even the few the staff bot writes itself
const inLook = (key, fn) => (LOG_TYPES[key].group === 'faction' ? withEmojiSet('faction', fn) : fn());

async function sendTestLogs(user) {
  const keys = Object.keys(LOG_TYPES).filter((k) => targetFor(k));
  for (const key of keys) {
    await inLook(key, () => sendLog(null, key, logCard(key, 'Test log', 'sparkle').text(`${e('check')} **${LOG_TYPES[key].label}** land here.\n-# ${LOG_TYPES[key].desc} • sent by ${user}`)));
  }
  return keys.length;
}

const welcome = (key) => inLook(key, () => sendLog(null, key, logCard(key, `${LOG_TYPES[key].label} connected`, 'sparkle')
  .text(`${e('check')} This channel now receives **${LOG_TYPES[key].label}**.\n-# ${LOG_TYPES[key].desc}`)));

const CREATE_PERMS = [PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageRoles];

/**
 * Sends every log to your staff Discord. When the staff bot is in a server the main bot isn't in, and the
 * logs don't live in such a server yet, it creates all the log channels there and points every log type
 * at them. Runs when the bots start and whenever the staff bot joins or leaves a server.
 * Returns { guild, created, reused } after a move, { guild, missingPermissions: true } if it can't, else null.
 * Calls run one after another, so two at once can't create the channels twice.
 */
let moveChain = Promise.resolve();
export function moveLogsToStaffServer(staffClient = staff.client, main = staff.main) {
  const next = moveChain.then(() => moveLogsNow(staffClient, main));
  moveChain = next.catch(() => null);
  return next;
}

async function moveLogsNow(staffClient, main) {
  const servers = staffServers(staffClient, main);
  if (!servers.length) return null;
  const s = db.logSetup;
  const alreadyThere = servers.some((g) => g.id === s.guildId
    || Object.keys(LOG_TYPES).some((key) => channelOk(g, db.logs[key]?.channelId)));
  if (alreadyThere) return null;
  const guild = servers[0];
  if (!guild.members.me?.permissions.has(CREATE_PERMS)) return { guild, missingPermissions: true };
  const readers = logRoleIds().filter((id) => guild.roles.cache.has(id)); // roles from the old server don't exist here
  if (readers.length !== logRoleIds().length) setLogRoles(readers);
  const { created, reused } = await createLogChannels(guild);
  if (db.logs.all?.channelId && !db.logs.all.webhook && !channelOk(guild, db.logs.all.channelId)) delete db.logs.all;
  s.guildId = guild.id;
  await regroupLogChannels(guild);
  if (!(await renameLogChannels(guild)).failed) s.style = LAYOUT;
  await orderLogChannels(guild);
  save();
  for (const key of [...created, ...reused]) await welcome(key);
  await sendLog(null, 'bot_settings', logCard('bot_settings', 'Every log now comes here', 'sparkle')
    .text(`${e('check')} **${clean(guild.name)}** is your staff server now. Every log from your Discord server and your FiveM server is posted in these channels.`)
    .text(readers.length
      ? `${e('staff')} ${roleList(readers)} can read them.`
      : `${e('staff')} Only admins can see these channels for now. Run \`/logs setup\` here and pick your **staff role** so your staff can read them.`));
  return { guild, created, reused };
}

/**
 * Keeps the log channels up to date in the server the logs live in: adds channels (and categories) for log types
 * that are new in this version, moves channels into their category, renames channels that still have an older
 * default name, and sorts them.
 * Returns { guild, renamed, moved, created, reused }, { guild, missingPermissions: true }, or null (nothing to do).
 */
export function updateLogChannels() {
  const next = moveChain.then(() => updateLogChannelsNow());
  moveChain = next.catch(() => null);
  return next;
}

async function updateLogChannelsNow() {
  const guild = logsHome();
  if (!guild) return null;
  const s = db.logSetup;
  const fresh = Object.keys(LOG_TYPES).filter((key) => !(s.known ?? []).includes(key));
  // an older version let you pick the verified role as the staff role: every member could read the logs
  const exposed = logRoleIds().filter((id) => isMemberRole(guild, id));
  if (s.style === LAYOUT && !fresh.length && !exposed.length) return null;
  if (!guild.members.me?.permissions.has(CREATE_PERMS)) return { guild, missingPermissions: true };
  if (exposed.length) {
    for (const id of exposed) await removeRoleAccess(guild, id);
    setLogRoles(logRoleIds().filter((id) => !exposed.includes(id)));
  }
  // new log types first (that also makes a new category, like 「🔒」txAdmin Logs), then move + rename the old channels
  const { created, reused } = fresh.length ? await createLogChannels(guild, { only: fresh }) : { created: [], reused: [] };
  let renamed = 0;
  let moved = 0;
  if (s.style !== LAYOUT) {
    moved = await regroupLogChannels(guild);
    const res = await renameLogChannels(guild);
    renamed = res.renamed;
    if (!res.failed) s.style = LAYOUT;
  }
  if (renamed || moved || created.length || reused.length) await orderLogChannels(guild);
  save();
  for (const key of [...created, ...reused]) await welcome(key);
  return { guild, renamed, moved, created, reused, hiddenFrom: exposed[0] ?? null };
}

async function onSetupComponent(interaction, client, [what, arg]) {
  const guild = interaction.guild;
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    return reply(interaction, 'error', 'No permission', 'You need **Manage Server** to change the log setup.');
  }
  switch (what) {
    case 'role': {
      const picked = [...new Set(interaction.values ?? [])].slice(0, MAX_LOG_ROLES);
      const memberRole = picked.find((id) => isMemberRole(guild, id));
      if (memberRole) {
        return interaction.update(v2(setupPanel(guild, {
          note: `${e('warning')} <@&${memberRole}> is a role regular members get${memberRole === db.verify.roleId ? ' from verification' : ''}, so everyone with it could read the staff logs. Pick staff-only roles.`,
        })));
      }
      const previous = logRoleIds();
      const removed = previous.filter((id) => !picked.includes(id));
      setLogRoles(picked);
      save();
      await interaction.deferUpdate();
      await applyLogRoles(guild, picked, previous);
      return interaction.editReply(v2(setupPanel(guild, {
        note: `${e('check')} ${picked.length ? `${roleList(picked)} can now read the log channels.` : 'Only admins can read the log channels now.'}${removed.length ? ` ${roleList(removed)} no longer can.` : ''}`,
      })));
    }
    case 'create': {
      const away = logsElsewhere(guild);
      if (away?.locked) {
        return interaction.update(v2(setupPanel(guild, { note: `${e('info')} Nothing changed: the logs stay in your staff server, **${clean(away.home.name)}**.` })));
      }
      if (!guild.members.me.permissions.has(CREATE_PERMS)) {
        return interaction.update(v2(setupPanel(guild, { note: `${e('warning')} I need **Manage Channels** and **Manage Roles** in this server to create the log channels.` })));
      }
      await interaction.deferUpdate();
      const { created, reused } = await createLogChannels(guild);
      await orderLogChannels(guild);
      if (!sharedWithMain(guild)) {
        db.logSetup.guildId = guild.id; // this is the staff server now
        save();
      }
      const plural = (n) => (n === 1 ? '' : 's');
      await interaction.editReply(v2(setupPanel(guild, {
        note: `${e('sparkle')} Created **${created.length}** log channel${plural(created.length)}${reused.length ? ` and reconnected **${reused.length}** that already existed` : ''}. Logs start arriving right away.`,
      })));
      for (const key of [...created, ...reused]) await welcome(key);
      return null;
    }
    case 'test': {
      await interaction.deferUpdate();
      const n = await sendTestLogs(interaction.user);
      return interaction.editReply(v2(setupPanel(guild, { note: `${e('check')} Sent a test log to **${n}** log channel${n === 1 ? '' : 's'}.` })));
    }
    case 'group':
      return interaction.update(v2(setupPanel(guild, { group: interaction.values[0] })));
    case 'type':
      return interaction.update(v2(setupPanel(guild, { pick: interaction.values[0] })));
    case 'channel': {
      const channelId = interaction.values[0];
      const channel = guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId).catch(() => null));
      const perms = channel?.permissionsFor(guild.members.me);
      if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
        return interaction.update(v2(setupPanel(guild, { pick: arg, note: `${e('warning')} I can't send messages in <#${channelId}> — give me access first.` })));
      }
      db.logs[arg] = { channelId };
      save();
      await interaction.update(v2(setupPanel(guild, { note: `${e('check')} **${LOG_TYPES[arg].label}** now go to <#${channelId}>.` })));
      return welcome(arg);
    }
    case 'off':
      turnOff(arg);
      save();
      return interaction.update(v2(setupPanel(guild, { note: `${e('minus')} **${LOG_TYPES[arg]?.label ?? arg}** turned off.` })));
    default:
      return interaction.update(v2(setupPanel(guild)));
  }
}

const unknownType = (interaction) => reply(interaction, 'error', 'Unknown log type', 'Pick a log type from the list that pops up while you type.');

/** Stops a log type (it's remembered as off, so a type split off another one doesn't post in that one's channel instead) */
function turnOff(type) {
  if (type === 'all' || !LOG_TYPES[type]) delete db.logs[type];
  else db.logs[type] = { off: true };
}

async function set(interaction) {
  const type = interaction.options.getString('type', true);
  if (type !== 'all' && !LOG_TYPES[type]) return unknownType(interaction);
  const webhook = interaction.options.getString('webhook')?.trim();
  const channel = interaction.options.getChannel('channel');
  if (!!webhook === !!channel) return reply(interaction, 'error', 'Pick one', 'Give **either** a `channel` **or** a `webhook` URL.');
  if (webhook) {
    if (!WEBHOOK_RE.test(webhook)) return reply(interaction, 'error', 'Invalid webhook', 'That doesn\'t look like a Discord webhook URL.');
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const info = await fetch(webhook, { signal: AbortSignal.timeout(8000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (!info?.id) return interaction.editReply(v2(notice('error', 'Webhook not found', 'Discord says that webhook doesn\'t exist. Copy the URL again.')));
    deadHooks.delete(webhook);
    db.logs[type] = { webhook, webhookChannelId: info.channel_id, webhookGuildId: info.guild_id };
  } else {
    const perms = channel.permissionsFor(interaction.guild.members.me);
    if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
      return reply(interaction, 'error', 'Missing access', `I can't send messages in ${channel}.`);
    }
    db.logs[type] = { channelId: channel.id };
  }
  save();
  const done = notice('ok', 'Log destination saved', `**${typeLabel(type)}** → ${describeTarget(db.logs[type], interaction.guild)}`);
  if (interaction.deferred) await interaction.editReply(v2(done));
  else await interaction.reply(v2(done, { ephemeral: true }));
  if (type !== 'all') await welcome(type);
}

export const onCommand = {
  'logs.setup': (i) => i.reply(v2(setupPanel(i.guild), { ephemeral: true })),
  'logs.set': set,
  'logs.flags': setFlags,
  'logs.off': (i) => {
    const type = i.options.getString('type', true);
    if (type !== 'all' && !LOG_TYPES[type]) return unknownType(i);
    turnOff(type);
    save();
    return reply(i, 'ok', 'Turned off', `**${typeLabel(type)}** will no longer be posted.`);
  },
  'logs.test': async (i) => {
    const keys = Object.keys(LOG_TYPES).filter((k) => targetFor(k));
    if (!keys.length) return reply(i, 'warn', 'Nothing set up yet', 'Run `/logs setup` and press **Create log channels** first.');
    await reply(i, 'ok', 'Sending test logs', `One test log is on its way to each of the ${keys.length} log channel(s).`);
    return sendTestLogs(i.user);
  },
};

export const onComponent = { logsetup: onSetupComponent };
