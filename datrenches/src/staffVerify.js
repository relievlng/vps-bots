// Staff verification (staff bot, in your staff Discord): the same quick one-click check as the main bot's panel,
// then a join request that management (the approver role) or anyone with a higher role accepts or denies in the
// requests channel. Accepting gives the staff role (the role called "staff" unless /setup verify picks another), which
// opens the staff chats and voice channels. People with the approver role or higher get it right after the check.
// The log channels are not part of it: /logs setup picks who reads those.
// The staff bot has no Server Members Intent, so there's no "unverified" role on join here.
// The staff bot's /setup also has staffapps: where staff applications from your community server go (src/staffApps.js).
import { ChannelType, InteractionContextType, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { config } from './config.js';
import { db } from './store.js';
import { e } from './emojis.js';
import { setupStaffAppsReviewOptions } from './staffApps.js';
import { makeVerification } from './verification.js';

const named = (name) => (guild) => guild.roles.cache.find((r) => !r.managed && r.id !== guild.id && String(r.name ?? '').trim().toLowerCase() === name) ?? null;

/** The role called "staff" (not a bot's own role): what verifying gives when /setup verify has no role: */
export const staffRoleIn = named('staff');
/** The role called "management": it and every role above it accept join requests, unless /setup verify picks another */
export const managementRoleIn = named('management');

const staffVerify = makeVerification({
  prefix: 'sverify',
  state: () => db.staffVerify,
  look: (v) => ({
    title: `${config.brand} Staff`,
    subtitle: 'Staff verification',
    lines: [
      `Press **Verify** and complete a quick one-click check. Then a member of ${v.approverRoleId ? `<@&${v.approverRoleId}> or higher` : 'management'} accepts your request, and you get ${v.roleId ? `<@&${v.roleId}>` : 'the staff role'}.`,
      '',
      `${e('staff')} Only verify if you're on the ${config.brand} staff team`,
      `${e('chat')} Opens the staff chats and the staff voice channels`,
      `${e('shield')} Keeps bots and strangers out of the staff Discord`,
    ],
    counted: (n) => `${n} staff member${n === 1 ? '' : 's'} let in`,
    welcome: (role) => `Welcome to the **${config.brand}** staff team ${e('sparkle')} You now have ${role}: the staff chats and voice channels are open.`,
    tip: (role) => `Tip: hide your staff channels from @everyone and show them to ${role}. Everyone already here presses Verify once too.`,
  }),
  titles: {
    verified: 'Staff Member Verified', failed: 'Staff Verification Failed', locked: 'Staff Verification Locked Out',
    young: 'Staff Verification Blocked: Account Too New', error: 'Staff Verification Error',
    requested: 'Staff Join Request', accepted: 'Staff Join Request Accepted', denied: 'Staff Join Request Denied',
  },
  defaultRole: staffRoleIn,
  repost: true, // the panel comes back by itself if someone deletes it
  approval: { defaultApprover: managementRoleIn },
});

export const commands = [
  new SlashCommandBuilder()
    .setName('setup')
    .setDescription('Set up the staff bot')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) => s.setName('verify').setDescription('Post the staff verification panel: management accepts each request, then the staff role is given')
      .addChannelOption((o) => o.setName('channel').setDescription('Where to post it (everyone should see this channel)').setRequired(true).addChannelTypes(ChannelType.GuildText))
      .addRoleOption((o) => o.setName('role').setDescription('Role given once accepted (default: the role called "staff")'))
      .addChannelOption((o) => o.setName('requests_channel').setDescription('Where join requests go to be accepted (a channel only management can see)').addChannelTypes(ChannelType.GuildText))
      .addRoleOption((o) => o.setName('approver_role').setDescription('Lowest role that may accept (default: "management"; every role above it can too)'))
      .addIntegerOption((o) => o.setName('min_account_age_days').setDescription('Block Discord accounts younger than this (0 = off)').setMinValue(0).setMaxValue(365)))
    .addSubcommand(setupStaffAppsReviewOptions),
];

export const { panel, ready } = staffVerify;
export const onCommand = { 'setup.verify': staffVerify.setup };
export const onComponent = staffVerify.onComponent;
