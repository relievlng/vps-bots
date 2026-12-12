// Branding (main bot): the line under every message the bots send — your logo, name, tagline, Discord invite
// link and website. /setup branding changes it; with no options it shows what it looks like right now.
//  • Logo: your Discord server's icon (or SERVER_LOGO_URL, or an image uploaded with /setup branding logo), turned
//    into a custom emoji for both bots. It follows your server icon when you change it.
//  • Invite link: your vanity URL, your own link, or a permanent invite the bot makes to your rules channel.
import {
  ChannelType, Events, MessageFlags, PermissionFlagsBits,
} from 'discord.js';
import { config, mainGuild } from './config.js';
import { db, save } from './store.js';
import {
  e, emojiImageType, hasLogo, setLogo,
} from './emojis.js';
import * as rules from './rules.js';
import * as tickets from './tickets.js';
import * as verification from './verification.js';
import {
  brandInvite, brandMark, brandName, Card, Colors, notice, v2,
} from './ui.js';
import { clean } from './util.js';

const B = () => db.branding;

/** Your community server: GUILD_ID, or the first server the main bot is in (it lives in config.js now) */
export { mainGuild };

// Discord-hosted images can be shrunk by Discord itself (emojis must be under 256 KB)
function small(url) {
  try {
    const u = new URL(url);
    if (u.hostname === 'cdn.discordapp.com' && u.pathname.startsWith('/attachments/')) u.hostname = 'media.discordapp.net';
    if (u.hostname === 'media.discordapp.net') {
      u.searchParams.set('width', '128');
      u.searchParams.set('height', '128');
    } else if (u.hostname === 'cdn.discordapp.com') {
      u.searchParams.set('size', '128');
    }
    return u.toString();
  } catch {
    return url;
  }
}

async function download(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { 'User-Agent': 'DaTrenchesBot/1.0' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} from the image link`);
  if (Number(res.headers.get('content-length') || 0) > 256 * 1024) throw new Error('the image is bigger than 256 KB');
  const data = Buffer.from(await res.arrayBuffer());
  if (!emojiImageType(data)) throw new Error('the logo must be a PNG, JPG, GIF or WebP image under 256 KB');
  return data;
}

/** Keep the logo emoji in step with your server icon (or SERVER_LOGO_URL). A logo uploaded with /setup branding wins. */
export async function refreshLogo(client) {
  const b = B();
  if (b.logoSource === 'upload' && hasLogo()) return;
  const guild = mainGuild(client);
  let key = null;
  let url = null;
  if (/^https?:\/\//.test(config.fivem.logoUrl)) {
    key = `url:${config.fivem.logoUrl}`;
    url = small(config.fivem.logoUrl);
  } else if (guild?.icon) {
    key = `icon:${guild.icon}`;
    url = guild.iconURL({ extension: 'png', size: 128, forceStatic: true });
  }
  if (!key || (key === b.logoKey && hasLogo())) return;
  try {
    await setLogo(await download(url));
    Object.assign(b, { logoKey: key, logoSource: key.startsWith('icon:') ? 'icon' : 'url' });
    save();
    console.log(`[branding] Logo emoji made from your ${key.startsWith('icon:') ? 'server icon' : 'SERVER_LOGO_URL'}`);
  } catch (err) {
    console.warn(`[branding] Could not make the logo emoji: ${err.message}`);
  }
}

/** Make sure the brand line has an invite link: your vanity URL, your own link, or a permanent one the bot makes */
export async function ensureInvite(client) {
  const b = B();
  const guild = mainGuild(client);
  if (!guild) return;
  b.vanity = guild.vanityURLCode ?? null;
  save();
  if (b.invite || b.vanity) return;
  if (b.autoInvite) {
    // still there? (10006 = Unknown Invite; any other error means we just couldn't check, so keep it)
    const alive = await client.fetchInvite(b.autoInvite).then((inv) => inv?.guild?.id === guild.id).catch((err) => err?.code !== 10006);
    if (alive) return;
    b.autoInvite = null;
  }
  const me = guild.members.me;
  const preferred = [db.rules.channelId, db.welcome.channelId, db.verify.channelId, guild.rulesChannelId, guild.systemChannelId]
    .filter(Boolean).map((id) => guild.channels.cache.get(id));
  const others = [...guild.channels.cache.values()].filter((c) => c.type === ChannelType.GuildText)
    .sort((x, y) => (x.rawPosition ?? 0) - (y.rawPosition ?? 0));
  for (const ch of [...preferred, ...others]) {
    if (!ch?.createInvite || !me || !ch.permissionsFor?.(me)?.has(PermissionFlagsBits.CreateInstantInvite)) continue;
    const inv = await ch.createInvite({ maxAge: 0, maxUses: 0, unique: false, reason: 'Permanent invite link for the branding under the bot\'s messages' }).catch(() => null);
    if (inv?.code) {
      b.autoInvite = inv.code;
      save();
      console.log(`[branding] Made a permanent invite for the brand line: discord.gg/${inv.code} (#${ch.name})`);
      return;
    }
  }
}

/** Re-render the posted panels so they show the new branding (the status panel updates by itself) */
async function refreshPanels(client) {
  for (const m of [rules, verification, tickets]) await m.ready(client).catch(() => null);
}

export function register(client) {
  client.on(Events.GuildUpdate, (before, after) => {
    if (after.id !== mainGuild(client)?.id) return;
    if (before.icon !== after.icon) refreshLogo(client).catch(() => null);
    if (before.vanityURLCode !== after.vanityURLCode) ensureInvite(client).catch(() => null);
  });
  client.on(Events.InviteDelete, (invite) => {
    if (!invite.code || invite.code !== B().autoInvite) return;
    B().autoInvite = null; // someone deleted the bot's invite: make a new one
    save();
    setTimeout(() => ensureInvite(client).catch(() => null), 5000);
  });
}

export async function ready(client) {
  await refreshLogo(client);
  await ensureInvite(client);
}

// ── /setup branding ─────────────────────────────────────────────────
const inviteCode = (text) => /(?:discord(?:app)?\.com\/invite|discord\.gg)\/([\w-]{2,32})/i.exec(text)?.[1] ?? (/^[\w-]{2,32}$/.test(text) ? text : null);

function websiteUrl(text) {
  try {
    const u = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    return ['http:', 'https:'].includes(u.protocol) && u.hostname.includes('.') ? u.toString().replace(/\/$/, '') : null;
  } catch {
    return null;
  }
}

function previewCard(saved) {
  const b = B();
  const invite = brandInvite();
  const inviteFrom = b.invite === 'off' ? 'turned off' : b.invite ? 'your link' : b.vanity ? 'your vanity URL' : b.autoInvite ? 'a permanent invite I made' : 'none yet — I need **Create Invite**';
  const logoFrom = !hasLogo() ? 'none yet — give your server an icon, or upload one with `/setup branding logo`'
    : b.logoSource === 'upload' ? 'the image you uploaded' : b.logoSource === 'url' ? 'SERVER_LOGO_URL' : 'your server icon';
  const card = new Card(Colors.primary).title('Branding', 'sparkle', 'The line at the bottom of every message the bots send (logs get the logo + name)');
  if (saved.length) card.text(`${e('check')} Saved: ${saved.join(', ')}`);
  return card.sep().text([
    `${brandMark()} **Logo:** ${logoFrom}`,
    `${e('tag')} **Name:** ${clean(brandName())}`,
    `${e('pencil')} **Tagline:** ${b.tagline ? clean(b.tagline) : '*none*'}`,
    `${e('invite')} **Invite link:** ${invite ? `${invite.replace('https://', '')} (${inviteFrom})` : inviteFrom}`,
    `${e('globe')} **Website:** ${b.website ?? '*none*'}`,
    `${e('sliders')} **Brand line:** ${b.footer === false ? 'off' : 'on'}`,
  ]).sep().text(b.footer === false
    ? '-# The brand line is off. Turn it back on with `/setup branding show:True`.'
    : `-# ${e('arrow')} This is how it looks — it's the line at the very bottom of this message.`);
}

/** /setup branding (the /setup command is built in setup.js) */
export const setupBrandingOptions = (s) => s.setName('branding').setDescription('Your logo, name and links under every message (run it empty to see it)')
  .addStringOption((o) => o.setName('name').setDescription('Name in the brand line (default: BRAND_NAME from .env)').setMaxLength(40))
  .addStringOption((o) => o.setName('tagline').setDescription('Short slogan after the name, or "off"').setMaxLength(60))
  .addStringOption((o) => o.setName('invite').setDescription('Your Discord invite link, "auto" (I make a permanent one) or "off"').setMaxLength(100))
  .addStringOption((o) => o.setName('website').setDescription('Your website, e.g. datrenches.com — or "off"').setMaxLength(200))
  .addAttachmentOption((o) => o.setName('logo').setDescription('Logo image (PNG/JPG/GIF, square, under 256 KB). Default: your server icon'))
  .addBooleanOption((o) => o.setName('server_icon_logo').setDescription('Use your server icon as the logo again'))
  .addBooleanOption((o) => o.setName('show').setDescription('Show the brand line under every message (default: on)'));

export const onCommand = {
  'setup.branding': async (interaction, client) => {
    const o = interaction.options;
    const b = B();
    const saved = [];
    const fail = (text) => interaction.editReply(v2(notice('error', 'Not saved', text)));
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const name = o.getString('name');
    if (name !== null) {
      b.name = name.trim() || null;
      saved.push('name');
    }
    const tagline = o.getString('tagline');
    if (tagline !== null) {
      b.tagline = /^off$/i.test(tagline.trim()) ? null : tagline.trim() || null;
      saved.push('tagline');
    }
    const invite = o.getString('invite');
    if (invite !== null) {
      const v = invite.trim();
      if (/^off$/i.test(v)) {
        b.invite = 'off';
      } else if (/^auto$/i.test(v)) {
        b.invite = null;
        await ensureInvite(client);
      } else {
        const code = inviteCode(v);
        if (!code) return fail('That doesn\'t look like a Discord invite link (like `discord.gg/abc123`).');
        const inv = await client.fetchInvite(code).catch(() => null);
        if (!inv) return fail('That invite doesn\'t work. It may have expired or been deleted. Make one that never expires.');
        if (inv.guild?.id !== interaction.guildId) return fail('That invite is for a different server.');
        b.invite = code;
      }
      saved.push('invite link');
    }
    const website = o.getString('website');
    if (website !== null) {
      const v = website.trim();
      const url = /^off$/i.test(v) ? null : websiteUrl(v);
      if (!/^off$/i.test(v) && !url) return fail('That isn\'t a website link (like `https://datrenches.com`).');
      b.website = url;
      saved.push('website');
    }
    const show = o.getBoolean('show');
    if (show !== null) {
      b.footer = show;
      saved.push(show ? 'brand line on' : 'brand line off');
    }
    const logo = o.getAttachment?.('logo');
    if (logo) {
      try {
        await setLogo(await download(small(logo.url)));
        Object.assign(b, { logoSource: 'upload', logoKey: `upload:${logo.id}` });
        saved.push('logo');
      } catch (err) {
        return fail(`I couldn't use that logo: ${err.message}.`);
      }
    } else if (o.getBoolean('server_icon_logo')) {
      if (!interaction.guild?.icon && !config.fivem.logoUrl) return fail('Your server has no icon yet. Add one in Server Settings → Overview, or upload a logo with `/setup branding logo`.');
      Object.assign(b, { logoSource: null, logoKey: null });
      await refreshLogo(client);
      saved.push('logo (server icon)');
    }
    save();
    if (saved.length) await refreshPanels(client);
    return interaction.editReply(v2(previewCard(saved)));
  },
};
