import 'dotenv/config';

const str = (v) => (v ?? '').trim();
const list = (v) => str(v).split(',').map((s) => s.trim()).filter(Boolean);

export const config = {
  token: str(process.env.DISCORD_TOKEN),
  // second bot that lives in the staff Discord and posts every log
  logsToken: str(process.env.LOGS_BOT_TOKEN),
  // third bot (red): gangs, strikes, faction tickets and the faction verify panel
  factionToken: str(process.env.FACTION_BOT_TOKEN),
  guildId: str(process.env.GUILD_ID) || null,
  brand: str(process.env.BRAND_NAME) || 'Da Trenches',
  fivem: {
    // empty = find the server's address automatically from FIVEM_JOIN_CODE (when the server is online)
    host: str(process.env.FIVEM_HOST),
    port: Number(process.env.FIVEM_PORT) || 30120,
    joinCode: str(process.env.FIVEM_JOIN_CODE).replace(/^.*cfx\.re\/join\//i, ''),
    txAdminUrl: str(process.env.TXADMIN_URL),
    bannerUrl: str(process.env.SERVER_BANNER_URL),
    logoUrl: str(process.env.SERVER_LOGO_URL), // small logo top-right of the status panel (default: server icon)
    storeUrl: str(process.env.STORE_URL), // "Visit our Store" link + button on the status panel
    restartTimes: list(process.env.RESTART_TIMES).filter((t) => /^\d{1,2}:\d{2}$/.test(t)),
    interval: Math.max(15, Number(process.env.STATUS_INTERVAL) || 30),
  },
  tebex: {
    // Plugin API secret key: creator.tebex.io/game-servers → Edit on your server
    secret: str(process.env.TEBEX_SECRET),
    api: str(process.env.TEBEX_API_URL) || 'https://plugin.tebex.io',
  },
  bridge: {
    secret: str(process.env.BRIDGE_SECRET),
    host: str(process.env.BRIDGE_HOST) || '0.0.0.0',
    port: Number(process.env.BRIDGE_PORT) || 30125,
    resource: str(process.env.BRIDGE_RESOURCE) || 'datrenches_bridge',
  },
};

/**
 * Your community server: GUILD_ID, or the first server the main bot is in. GUILD_ID may be left empty, so use this
 * instead of reading config.guildId (on its own that's null then, and nothing is found).
 */
export function mainGuild(client) {
  const cache = client?.guilds?.cache;
  if (!cache) return null;
  return (config.guildId && cache.get(config.guildId)) || cache.first() || null;
}
