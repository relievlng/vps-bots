// /help (main bot) and /setup emojis
import {
  InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder,
} from 'discord.js';
import { config } from './config.js';
import { e, emojiNames, syncEmojis } from './emojis.js';
import { helpCard } from './help.js';
import { Card, Colors, notice, v2 } from './ui.js';
import { canUseVouch } from './vouch.js';

export const commands = [
  new SlashCommandBuilder().setName('help').setDescription('Every command you can use, and what it does').setContexts(InteractionContextType.Guild),
];

// The categories /help shows (only the commands someone can use appear, so members just see the first one)
const SECTIONS = [
  { key: 'everyone', title: 'For everyone', icon: 'users', about: 'Rules, server status, invites and vouches', commands: ['rules', 'status', 'invites', 'vouch'] },
  {
    key: 'moderation', title: 'Moderation', icon: 'hammer', about: 'Warn, time out, kick, ban and clean up', commands: ['Moderate', 'warn', 'warnings', 'timeout', 'kick', 'ban', 'unban', 'purge', 'case', 'channel'],
    notes: { Moderate: 'their warnings and last cases, with Warn, Timeout, Kick and Ban buttons' },
    tip: 'Every action gets a case number, a DM to the member and a log in the staff Discord.',
  },
  { key: 'community', title: 'Community', icon: 'party', about: 'Giveaways, reaction roles, sticky messages and tickets', commands: ['giveaway', 'reactionroles', 'sticky', 'ticket'] },
  {
    key: 'fivem', title: 'FiveM server', icon: 'gamepad', about: 'Announce the server is live, or restart it', commands: ['server'],
    tip: 'Talking to players in-game, kicks and screenshots are on the staff bot (/fivem).',
  },
  { key: 'setup', title: 'Setup', icon: 'sliders', about: 'Panels, welcome messages, branding, honeypot and AutoMod', commands: ['setup', 'honeypot', 'automod'] },
];

async function mainHelp(interaction, pick = null) {
  const { mainModules } = await import('./modules.js'); // loaded here: modules.js imports this file
  // /vouch is only listed for the roles picked in /setup vouch (anyone can see the command, only they can use it)
  const data = mainModules.flatMap((m) => m.commands ?? []).map((c) => c.toJSON())
    .filter((c) => c.name !== 'vouch' || canUseVouch(interaction.member));
  const staff = interaction.memberPermissions?.has(PermissionFlagsBits.ModerateMembers);
  return helpCard({
    data, perms: interaction.memberPermissions, guild: interaction.guild, sections: SECTIONS, pick,
    title: `${config.brand} Bot`, about: 'Everything you can do with me',
    footer: staff ? 'Logs, player lookups and in-game control are on the staff bot in your staff Discord.' : null,
  });
}

export const setupEmojiOptions = (s) => s.setName('emojis').setDescription('See the bot\'s purple emojis, or upload them again after you edit them')
  .addBooleanOption((o) => o.setName('reupload').setDescription('Upload every emoji from assets/emojis again'));

function emojiCard() {
  const names = emojiNames();
  const rows = [];
  for (let i = 0; i < names.length; i += 5) rows.push(names.slice(i, i + 5).map((n) => `${e(n)} \`${n}\``).join('  '));
  return new Card(Colors.primary).title('Custom Emojis', 'sparkle', `${names.length} purple emojis, uploaded as application emojis`).sep().text(rows.join('\n'));
}

export const onCommand = {
  help: async (i) => i.reply(v2(await mainHelp(i), { ephemeral: true })),
  'setup.emojis': async (i, client) => {
    if (!i.options.getBoolean('reupload')) return i.reply(v2(emojiCard(), { ephemeral: true }));
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const res = await syncEmojis(client, { force: true });
    return i.editReply(v2([notice('ok', 'Emojis re-uploaded', `${res.created} uploaded • ${res.failed} failed`), emojiCard()]));
  },
};

export const onComponent = {
  help: async (i, _client, [what]) => {
    if (what !== 'pick') return null;
    const pick = i.values?.[0];
    return i.update(v2(await mainHelp(i, pick === 'home' ? null : pick)));
  },
};
