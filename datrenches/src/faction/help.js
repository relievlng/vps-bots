// /help for the faction bot. Built from the bot's own commands like the other bots' /help, in red. Members who aren't
// faction staff don't see the staff panel (/faction).
import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { config } from '../config.js';
import { helpCard } from '../help.js';
import { reply, v2 } from '../ui.js';
import { allGangs, F, isFactionStaff } from './common.js';

export const commands = [
  new SlashCommandBuilder().setName('help').setDescription('Every faction command you can use, and what it does').setContexts(InteractionContextType.Guild),
];

const SECTIONS = [
  {
    key: 'gangs', title: 'Gangs', icon: 'flag', about: 'Your gang: members, strikes, adding and removing people, leaving, and every gang', commands: ['gang'],
    tip: 'Everything is buttons. Leaders: **Add members** picks several people at once, **Hand over** makes someone else the leader, **Draw turf** gives you a link to draw your gang\'s turf on the map (it shows on the live map).',
  },
  {
    key: 'staff', title: 'Faction staff', icon: 'staff', about: 'Create and manage gangs and strikes, the setup and the server layout', commands: ['faction'], staff: true,
    tip: 'Pick a gang in /faction to promote, demote, rename, strike, change its blocks or disband it. Accepting a gang application creates the gang too. Setup and the server layout need Manage Server.',
  },
];

async function factionHelp(i, pick = null) {
  const { factionModules } = await import('../modules.js'); // loaded here: modules.js imports this file
  const staff = isFactionStaff(i.member);
  const data = factionModules.flatMap((m) => m.commands ?? []).map((c) => c.toJSON()).filter((c) => staff || c.name !== 'faction');
  return helpCard({
    data, perms: i.memberPermissions, guild: i.guild, sections: SECTIONS.filter((s) => staff || !s.staff), pick,
    title: `${config.brand} Factions`, about: 'Gangs, tiers, strikes, gang applications and faction support',
    footer: `${allGangs().length} gang(s) • strike limit ${F().strikeLimit}`,
  });
}

export const onCommand = {
  help: async (i) => i.reply(v2(await factionHelp(i), { ephemeral: true })),
};

export const onComponent = {
  help: async (i, _client, [what]) => {
    if (what !== 'pick') return null;
    const pick = i.values?.[0];
    if (pick === 'staff' && !isFactionStaff(i.member)) return reply(i, 'error', 'Faction staff only', 'Those commands are for faction staff.');
    return i.update(v2(await factionHelp(i, pick === 'home' ? null : pick)));
  },
};
