// /server — the FiveM server from your community Discord (staff): announce it's live, or restart it.
// live is handled in live.js, restart and cancel-restart in restart.js.
import { InteractionContextType, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { serverLiveOptions } from './live.js';
import { serverCancelOptions, serverRestartOptions } from './restart.js';

export const commands = [
  new SlashCommandBuilder()
    .setName('server')
    .setDescription('Your FiveM server: announce it\'s live, or restart it')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand(serverLiveOptions)
    .addSubcommand(serverRestartOptions)
    .addSubcommand(serverCancelOptions),
];
