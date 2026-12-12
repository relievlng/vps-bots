require('dotenv').config();
const { Client, GatewayIntentBits, Partials, Events, MessageFlags } = require('discord.js');
const commands = require('./commands');
const verify = require('./verify');
const modactions = require('./modactions');
const verifycopy = require('./verifycopy');
const emojis = require('./emojis');
const invites = require('./invites');
const autosetup = require('./autosetup');
const store = require('./store');
const { log } = require('./logger');
const webserver = require('./webserver');

const { DISCORD_TOKEN, GUILD_ID } = process.env;
if (!DISCORD_TOKEN || DISCORD_TOKEN === 'your-bot-token-here') {
  console.error('Missing DISCORD_TOKEN. Copy .env.example to .env and paste your bot token in it.');
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers, // privileged: "Server Members Intent" in the Developer Portal
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent, // privileged: "Message Content Intent" in the Developer Portal
    GatewayIntentBits.GuildModeration, // bans + audit log entries
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildInvites,
    GatewayIntentBits.GuildExpressions,
    GatewayIntentBits.GuildWebhooks,
    GatewayIntentBits.GuildScheduledEvents,
    GatewayIntentBits.AutoModerationExecution,
  ],
  partials: [Partials.Message, Partials.Channel, Partials.GuildMember, Partials.User],
});

// Caches members and invites, and creates the log channels if this server has none yet.
async function prepareGuild(guild) {
  await guild.members.fetch().catch((err) => console.warn(`[${guild.name}] couldn't cache members: ${err.message}`));
  const invitesOk = await invites.cacheGuild(guild);
  if (!invitesOk) console.warn(`[${guild.name}] can't read invites — give the bot "Manage Server" to track which invite people use.`);

  const cfg = store.get(guild.id);
  if (cfg.logChannels || cfg.logChannelId) return;

  try {
    const result = await autosetup.ensureLogChannels(guild);
    if (result.error) {
      console.warn(`[${guild.name}] log channels not created: ${result.error.replace(/\*/g, '')}`);
      return;
    }
    console.log(`[${guild.name}] created ${result.created.length} log channels.`);
    await log(guild, 'server', {
      icon: 'logs',
      title: 'Logging is set up',
      color: 'green',
      description: `I created **${result.created.length}** private log channels in **${result.category.name}**.\nOnly admins can see them. Run \`/setup logs staff_role:@YourStaffRole\` to let staff read them too.`,
    });
  } catch (err) {
    console.warn(`[${guild.name}] log setup failed: ${err.message}`);
  }
}

webserver.start(client);

client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user.tag} — in ${c.guilds.cache.size} server(s).`);
  await emojis.sync(c);
  try {
    if (GUILD_ID) {
      await c.application.commands.set(commands.definitions, GUILD_ID);
      console.log(`Slash commands registered in server ${GUILD_ID}.`);
    } else {
      await c.application.commands.set(commands.definitions);
      console.log('Slash commands registered globally (may take a few minutes to show up).');
    }
  } catch (err) {
    console.error('Failed to register slash commands:', err.message);
  }
  for (const guild of c.guilds.cache.values()) await prepareGuild(guild);
  console.log('Ready.');
});

client.on(Events.GuildCreate, (guild) => prepareGuild(guild));

// When the bot's own role gets new permissions (e.g. after re-inviting it), retry setup straight away.
client.on(Events.GuildRoleUpdate, (before, after) => {
  if (after.id === after.guild.members.me?.roles.botRole?.id && before.permissions.bitfield !== after.permissions.bitfield) {
    prepareGuild(after.guild);
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.inGuild()) return;
  try {
    if (interaction.isChatInputCommand()) return await commands.handle(interaction);
    if (interaction.isButton()) {
      if (interaction.customId === verify.BUTTON_ID) return await verify.handleButton(interaction);
      if (interaction.customId.startsWith('vinfo:')) return await verifycopy.handleButton(interaction);
      if (interaction.customId.startsWith('mod:')) return await modactions.handleButton(interaction);
    }
    if (interaction.isModalSubmit()) {
      if (interaction.customId === verify.MODAL_ID) return await verify.handleModal(interaction);
      if (interaction.customId.startsWith('modact:')) return await modactions.handleModal(interaction);
    }
  } catch (err) {
    console.error('Interaction error:', err);
    const payload = { content: 'Something went wrong. Check the bot log.', flags: MessageFlags.Ephemeral };
    if (interaction.replied || interaction.deferred) await interaction.followUp(payload).catch(() => {});
    else await interaction.reply(payload).catch(() => {});
  }
});

require('./autopost').resume(client);
require('./audit').register(client);
require('./members').register(client);
require('./messages').register(client);
require('./voice').register(client);
require('./automod').register(client);
invites.register(client);

process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));

client.login(DISCORD_TOKEN);
