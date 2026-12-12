// "Server Live" announcement (main bot). /server live posts the connect code card and pings the
// Verified role (the role /setup verify gives out). The /server command is built in server.js.
import { ChannelType, MessageFlags } from 'discord.js';
import { config } from './config.js';
import { db } from './store.js';
import { e } from './emojis.js';
import { liveInfo } from './status.js';
import {
  Card, Colors, linkBtn, notice, reply, v2,
} from './ui.js';
import { clean } from './util.js';

/** The announcement card. roleId = role to ping (or null), note = optional extra line. */
export function liveCard({ roleId = null, note = null } = {}) {
  const code = config.fivem.joinCode;
  const live = liveInfo();
  const card = new Card(Colors.primary).banner();
  card.text([
    `## ${e('car')} __**${config.brand} - Server Live**__ ${e('car')}`,
    '- Connect With F8',
    `\`F8 connect ${code}\``,
  ]);
  if (note) card.text(`> ${clean(note)}`);
  card.text([
    live.online ? `-# ${e('online')} **${live.players}/${live.max}** players in the city right now` : null,
    roleId ? `<@&${roleId}>` : null,
  ]);
  card.buttons(linkBtn(`https://cfx.re/join/${code}`, 'Connect', 'gamepad'));
  return card;
}

/** /server live */
export const serverLiveOptions = (s) => s.setName('live').setDescription('Announce the server is live: connect code + ping the Verified role')
  .addChannelOption((o) => o.setName('channel').setDescription('Where to post it (default: this channel)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
  .addBooleanOption((o) => o.setName('ping').setDescription('Ping the Verified role (default: yes)'))
  .addStringOption((o) => o.setName('message').setDescription('Optional extra line, e.g. "Restart done — new cars added!"').setMaxLength(300));

export const onCommand = {
  'server.live': async (interaction) => {
    if (!config.fivem.joinCode) {
      return reply(interaction, 'error', 'No join code yet', 'Set `FIVEM_JOIN_CODE` in `.env` (the part after cfx.re/join/) and restart the bot.');
    }
    const channel = interaction.options.getChannel('channel') ?? interaction.channel;
    const wantPing = interaction.options.getBoolean('ping') ?? true;
    const roleId = wantPing && db.verify.roleId && interaction.guild.roles.cache.has(db.verify.roleId) ? db.verify.roleId : null;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await channel.send({
      ...v2(liveCard({ roleId, note: interaction.options.getString('message') })),
      allowedMentions: { roles: roleId ? [roleId] : [] },
    });
    const pingNote = roleId ? ` • pinged <@&${roleId}>` : wantPing ? ' • no ping: run `/setup verify` first so I know the Verified role' : ' • no ping';
    return interaction.editReply(v2(notice('ok', 'Server Live posted', `${channel}${pingNote}`)));
  },
};
