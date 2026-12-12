// Which features run on which bot.
import * as general from './general.js';
import * as rules from './rules.js';
import * as discordLogs from './discordLogs.js';
import * as moderation from './moderation.js';
import * as automod from './automod.js';
import * as honeypot from './honeypot.js';
import * as verification from './verification.js';
import * as status from './status.js';
import * as bridge from './bridge.js';
import * as logs from './logs.js';
import * as staff from './staff.js';
import * as fivem from './fivem.js';
import * as staffVerify from './staffVerify.js';
import * as logActions from './logActions.js';
import * as changelog from './changelog.js';
import * as live from './live.js';
import * as tickets from './tickets.js';
import * as feedback from './feedback.js';
import * as branding from './branding.js';
import * as setup from './setup.js';
import * as invites from './invites.js';
import * as welcome from './welcome.js';
import * as giveaways from './giveaways.js';
import * as sticky from './sticky.js';
import * as reactionRoles from './reactionroles.js';
import * as restart from './restart.js';
import * as server from './server.js';
import * as vouch from './vouch.js';
import { mainSide as staffAppsPanel, staffSide as staffAppsReview } from './staffApps.js';
import * as factionSetup from './faction/setup.js';
import * as factionGangs from './faction/gangs.js';
import * as factionStrikes from './faction/strikes.js';
import * as factionTickets from './faction/tickets.js';
import * as factionVerify from './faction/verify.js';
import * as factionHelp from './faction/help.js';
import * as factionLayout from './faction/layout.js';
import * as factionBlocks from './faction/blocks.js';

// Main bot — your community server. No logs here: it only watches events (Discord + the FiveM bridge)
// and hands them to the staff bot. Branding goes first so its logo + invite link are ready before the
// other features re-render their panels on startup. staffAppsPanel: the staff application panel (its applications are
// answered in your staff Discord, below).
export const mainModules = [
  branding, general, setup, rules, invites, discordLogs, welcome, moderation, automod, honeypot, verification, status, live, tickets,
  feedback, giveaways, sticky, reactionRoles, restart, server, vouch, staffAppsPanel, bridge,
];

// Staff bot — your staff Discord. Posts every log, /logs setup, /lookup, /fivem server control, the staff
// verification panel (/setup verify: verifying gives the staff role), the buttons under the logs (logActions),
// /changelog (written in the staff Discord, posted by the main bot in your community server) and the staff
// applications from your community server (📝》staff-applications: accept, deny, open and close them).
export const staffModules = [logs, staff, fivem, staffVerify, logActions, changelog, staffAppsReview];

// Faction bot (red) — your factions Discord: gangs (role, own channels, voice), tiers, strikes, gang applications, faction
// support tickets, verify, the server layout (layout goes after setup: a build a restart cut off finishes once the
// panels are back) and gang blocks with the live map (last: it posts the map in the layout's channel if it isn't up).
// Its logs are posted by the staff bot in 「🔒」Faction Logs.
export const factionModules = [factionSetup, factionGangs, factionStrikes, factionTickets, factionVerify, factionHelp, factionLayout, factionBlocks];
