// Pulls everything Discord exposes about a member into one card (used on verify and by /whois).
// Note: Discord never gives bots anyone's IP, email, phone or location — this is the full public profile
// plus what the bot has tracked itself (joins, invite used, name history, captcha attempts).
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, GuildMemberFlags, PermissionFlagsBits: P,
} = require('discord.js');
const store = require('./store');
const invites = require('./invites');
const emojis = require('./emojis');
const { assess, riskField } = require('./risk');
const { ts, tsBoth, duration, humanize } = require('./util');

const BADGES = {
  Staff: 'Discord Staff', Partner: 'Partnered Server Owner', Hypesquad: 'HypeSquad Events',
  BugHunterLevel1: 'Bug Hunter', BugHunterLevel2: 'Bug Hunter (Gold)', HypeSquadOnlineHouse1: 'HypeSquad Bravery',
  HypeSquadOnlineHouse2: 'HypeSquad Brilliance', HypeSquadOnlineHouse3: 'HypeSquad Balance',
  PremiumEarlySupporter: 'Early Supporter', VerifiedBot: 'Verified Bot', VerifiedDeveloper: 'Early Verified Bot Developer',
  CertifiedModerator: 'Moderator Programs Alumni', ActiveDeveloper: 'Active Developer', BotHTTPInteractions: 'HTTP bot',
  Spammer: '⚠️ Flagged as spammer', Quarantined: '⚠️ Quarantined', TeamPseudoUser: 'Team user',
};

const KEY_PERMS = ['Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'BanMembers', 'KickMembers',
  'ModerateMembers', 'ManageMessages', 'MentionEveryone', 'ManageWebhooks'];

async function buildDossier(guild, userId, { title = 'Member info', icon = 'info', verification } = {}) {
  const user = await guild.client.users.fetch(userId, { force: true });
  const member = await guild.members.fetch(userId).catch(() => null);
  const flags = await user.fetchFlags(true).catch(() => null);
  const rec = store.peekMember(guild.id, userId) ?? {};
  const now = Date.now();

  const secondsToVerify = verification && member?.joinedTimestamp ? (now - member.joinedTimestamp) / 1000 : undefined;
  const risk = assess(user, rec, { flags, secondsToVerify });
  const badges = flags?.toArray().map((f) => BADGES[f] ?? humanize(f)) ?? [];
  const avatarUrl = user.displayAvatarURL({ size: 1024 });

  const identity = [
    `Username: **${user.username}**`,
    `Display name: **${user.globalName ?? '—'}**`,
    member && `Nickname: **${member.nickname ?? '—'}**`,
    `ID: \`${user.id}\``,
    `Type: ${user.bot ? 'Bot' : user.system ? 'System' : 'User'}`,
    user.primaryGuild?.tag && `Server tag: **${user.primaryGuild.tag}**`,
  ];

  const account = [
    `Created: ${tsBoth(user.createdTimestamp)}`,
    `Age: **${duration(now - user.createdTimestamp)}**`,
  ];

  const server = member ? [
    `Joined: ${tsBoth(member.joinedTimestamp)}`,
    secondsToVerify !== undefined && `Verified after: **${duration(secondsToVerify * 1000)}**`,
    `Times joined: ${rec.joins?.length ? `**${rec.joins.length}**${rec.leaves ? ` (left ${rec.leaves}x)` : ''}` : 'not tracked yet'}`,
    `Invite used: ${invites.describe(rec.lastInvite)}`,
    member.flags.has(GuildMemberFlags.DidRejoin) && 'Has left and rejoined before (per Discord)',
    member.flags.has(GuildMemberFlags.CompletedOnboarding) && 'Completed onboarding',
    member.flags.has(GuildMemberFlags.BypassesVerification) && 'Bypasses verification',
    member.pending && 'Membership screening: pending',
    member.communicationDisabledUntilTimestamp > now && `Timed out until ${tsBoth(member.communicationDisabledUntilTimestamp)}`,
    member.premiumSinceTimestamp && `Boosting since ${tsBoth(member.premiumSinceTimestamp)}`,
  ] : ['Not in this server.'];

  const profile = [
    `Avatar: ${user.avatar ? `[open](${avatarUrl})${user.avatar.startsWith('a_') ? ' (animated)' : ''}` : 'default (none set)'}`,
    member?.avatar && `Server avatar: [open](${member.displayAvatarURL({ size: 1024 })})`,
    `Banner: ${user.banner ? `[open](${user.bannerURL({ size: 1024 })})` : 'none'}`,
    `Accent color: ${user.hexAccentColor ? `\`${user.hexAccentColor}\`` : 'none'}`,
    user.avatarDecorationData && 'Avatar decoration: yes',
  ];

  const roles = member?.roles.cache
    .filter((r) => r.id !== guild.id)
    .sort((a, b) => b.position - a.position)
    .map((r) => `${r}`) ?? [];
  const keyPerms = member
    ? (member.permissions.has(P.Administrator) ? ['Administrator (everything)'] : KEY_PERMS.filter((p) => member.permissions.has(P[p])).map(humanize))
    : [];

  const names = (rec.names ?? []).slice(-8).map((n) => `${n.name} · ${ts(n.at, 'd')}`);

  const fields = [
    { icon: 'id', name: 'Identity', value: identity.filter(Boolean).join('\n') },
    { icon: 'calendar', name: 'Account', value: account.join('\n') },
    { icon: 'join', name: 'This server', value: server.filter(Boolean).join('\n') },
    { icon: 'avatar', name: 'Profile', value: profile.filter(Boolean).join('\n') },
    { icon: 'badge', name: `Badges (${badges.length})`, value: badges.length ? badges.join(', ') : 'None' },
    member && { icon: 'roles', name: `Roles (${roles.length})`, value: roles.length ? roles.join(' ') : 'None' },
    keyPerms.length && { icon: 'key', name: 'Key permissions', value: keyPerms.join(', ') },
    { icon: 'history', name: 'Name history', value: names.length ? names.join('\n') : 'No changes seen yet' },
    verification && {
      icon: 'verified',
      name: 'Verification',
      value: [
        `Method: **${verification.method}**`,
        verification.by && `Verified by: ${verification.by}`,
        `Failed captchas: **${rec.captchaFails ?? 0}**`,
      ].filter(Boolean).join('\n'),
    },
    { ...riskField(risk), icon: 'warning' },
  ];

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setLabel('Avatar').setStyle(ButtonStyle.Link).setURL(avatarUrl).setEmoji(emojis.button('avatar')),
    new ButtonBuilder().setCustomId(`mod:unverify:${user.id}`).setLabel('Unverify').setStyle(ButtonStyle.Secondary).setEmoji(emojis.button('failed')),
    new ButtonBuilder().setCustomId(`mod:timeout:${user.id}`).setLabel('Timeout').setStyle(ButtonStyle.Primary).setEmoji(emojis.button('timeout')),
    new ButtonBuilder().setCustomId(`mod:kick:${user.id}`).setLabel('Kick').setStyle(ButtonStyle.Danger).setEmoji(emojis.button('kick')),
    new ButtonBuilder().setCustomId(`mod:ban:${user.id}`).setLabel('Ban').setStyle(ButtonStyle.Danger).setEmoji(emojis.button('ban')),
  );

  return {
    icon,
    title,
    color: risk.color,
    user,
    thumbnail: user.displayAvatarURL({ size: 256 }),
    image: user.banner ? user.bannerURL({ size: 1024 }) : undefined,
    fields,
    components: [row],
  };
}

module.exports = { buildDossier };
