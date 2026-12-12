// /setup — one command to set up every part of the main bot. Each subcommand is handled by its own feature:
// status (status.js), verify (verification.js), rules (rules.js), tickets and devtickets (tickets.js), feedback
// (feedback.js), welcome (welcome.js), restarts (restart.js), vouch (vouch.js), staffapps (staffApps.js), branding
// (branding.js) and emojis (general.js). The honeypot has its own command, /honeypot (honeypot.js).
import {
  ChannelType, InteractionContextType, PermissionFlagsBits, SlashCommandBuilder,
} from 'discord.js';
import { setupBrandingOptions } from './branding.js';
import { setupFeedbackOptions } from './feedback.js';
import { setupEmojiOptions } from './general.js';
import { setupRestartOptions } from './restart.js';
import { setupRulesOptions } from './rules.js';
import { setupStaffAppsOptions } from './staffApps.js';
import { setupDevTicketOptions, setupTicketOptions } from './tickets.js';
import { setupVouchOptions } from './vouch.js';
import { setupWelcomeOptions } from './welcome.js';

export const commands = [
  new SlashCommandBuilder()
    .setName('setup')
    .setDescription('Set up the bot: panels, welcome messages, branding and more')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) => s.setName('status').setDescription('Post the live FiveM server status panel')
      .addChannelOption((o) => o.setName('channel').setDescription('Where to post it').setRequired(true).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
    .addSubcommand((s) => s.setName('verify').setDescription('Post the verification panel')
      .addChannelOption((o) => o.setName('channel').setDescription('Where to post it').setRequired(true).addChannelTypes(ChannelType.GuildText))
      .addRoleOption((o) => o.setName('role').setDescription('Role given after verifying').setRequired(true))
      .addRoleOption((o) => o.setName('unverified_role').setDescription('Optional role given on join and removed after verifying'))
      .addIntegerOption((o) => o.setName('min_account_age_days').setDescription('Block Discord accounts younger than this (0 = off)').setMinValue(0).setMaxValue(365)))
    .addSubcommand(setupRulesOptions)
    .addSubcommand(setupTicketOptions)
    .addSubcommand(setupDevTicketOptions)
    .addSubcommand(setupFeedbackOptions)
    .addSubcommand(setupWelcomeOptions)
    .addSubcommand(setupRestartOptions)
    .addSubcommand(setupVouchOptions)
    .addSubcommand(setupStaffAppsOptions)
    .addSubcommand(setupBrandingOptions)
    .addSubcommand(setupEmojiOptions),
];
