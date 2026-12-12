// Server rules (main bot). The rules themselves are on the Da Trenches rules pages (web pages in the bots' theme), so
// the card /setup rules posts is short: the banner, the welcome, and buttons to the server rules page and the faction
// rules page. /rules shows the same card privately. The welcome message and the verify panel's rules buttons open the
// server rules page too, and the faction bot's rules card (faction/cards.js) opens the faction rules page.
// /setup rules page: and faction_page: change the links (the posted card, the verify panel and the faction bot's rules
// card update themselves; "default" goes back).
import {
  ChannelType, InteractionContextType, MessageFlags, SlashCommandBuilder,
} from 'discord.js';
import { db, save } from './store.js';
import { e } from './emojis.js';
import {
  Card, Colors, linkBtn, notice, v2,
} from './ui.js';
import { isWebLink, ts } from './util.js';

export const SERVER_NAME = 'DTRZ';

// The rules pages: one website on Cloudflare Pages (project "datrenches-rules", uploaded 2026-12-08), the server rules at
// the address and the faction rules at /faction/. Their source is rules-site/ (server.mjs, faction.mjs; see its build.mjs).
export const RULES_PAGE = 'https://datrenches-rules.pages.dev/';
export const FACTION_RULES_PAGE = 'https://datrenches-rules.pages.dev/faction/';
// When the rules on the pages last changed: shown at the bottom of the card. Change it together with the pages.
export const RULES_UPDATED = Date.UTC(2026, 11, 8);

/** The server rules page: /setup rules page:, else RULES_PAGE */
export const rulesPage = () => db.rules.page || RULES_PAGE;
/** The faction rules page: /setup rules faction_page:, else FACTION_RULES_PAGE */
export const factionRulesPage = () => db.rules.factionPage || FACTION_RULES_PAGE;

/** The rules card (a list, because the posted rules are a list of messages; it's one card now) */
export function rulesCards({ ping = false } = {}) {
  const card = new Card(Colors.primary);
  card.banner();
  card.text([
    `# ${e('heart')} WELCOME TO ${SERVER_NAME}`,
    `Welcome to **${SERVER_NAME}**! By entering the city, you agree to follow __**all**__ rules.`,
    '```diff\n- Violations may result in: COMSERV • KICK • BAN • BLACKLIST\n```',
  ]);
  card.sep({ large: true });
  card.text([
    `### ${e('file')} THE RULES`,
    '> Every server rule is on our rules page: RDM, VDM, metagaming, combat logging, scamming, robberies, EMS, police, green zones and more. Search it or jump to any section.',
    `> ${e('flag')} In a gang? The **faction rules** cover beef, sliding, robberies, the crutch rule and POV clips.`,
  ]);
  card.buttons(linkBtn(rulesPage(), 'Read the rules', 'file'), linkBtn(factionRulesPage(), 'Faction rules', 'flag'));
  card.sep({ large: true });
  card.text([
    `## ${e('heart')} THANK YOU FOR PLAYING ${SERVER_NAME}!`,
    `Respect everyone and follow the rules. **Don’t say you weren’t warned!**${ping ? ' @everyone' : ''}`,
    `-# ${e('shieldcheck')} Rules last updated ${ts(RULES_UPDATED, 'D')}`,
  ]);
  return [card];
}

/**
 * Where the welcome message and the verify panel send people, or null if the rules card isn't posted: channelId for
 * the text ("read the rules in #rules"), url (the rules page) for their buttons
 */
export function rulesLink(guildId) {
  const r = db.rules;
  if (!r.channelId) return null;
  return {
    channelId: r.channelId,
    url: rulesPage(),
    messageUrl: `https://discord.com/channels/${guildId}/${r.channelId}${r.messageIds?.[0] ? `/${r.messageIds[0]}` : ''}`,
  };
}

async function postRules(client, channel, { ping = false } = {}) {
  const r = db.rules;
  if (r.channelId && r.messageIds?.length) {
    const old = await client.channels.fetch(r.channelId).catch(() => null);
    for (const id of r.messageIds) await old?.messages.delete(id).catch(() => null);
  }
  r.updatedAt = Date.now();
  const cards = rulesCards({ ping });
  const ids = [];
  for (let i = 0; i < cards.length; i++) {
    const last = i === cards.length - 1; // only the last card carries the @everyone ping
    const msg = await channel.send({ ...v2(cards[i]), allowedMentions: { parse: ping && last ? ['everyone'] : [] } });
    ids.push(msg.id);
  }
  Object.assign(r, { channelId: channel.id, messageIds: ids, ping });
  save();
}

/**
 * Re-render the posted rules on startup (new links, branding). Never re-pings. The messages are edited in place, so
 * the rules keep their spot in the channel; when the rules now need fewer messages (the old rules filled two), the
 * extra ones are deleted.
 */
export async function ready(client) {
  const r = db.rules;
  if (!r.channelId || !r.messageIds?.length) return;
  const channel = await client.channels.fetch(r.channelId).catch(() => null);
  if (!channel) return;
  const cards = rulesCards({ ping: r.ping });
  const ids = [];
  for (let i = 0; i < Math.max(cards.length, r.messageIds.length); i++) {
    const id = r.messageIds[i];
    if (i >= cards.length) {
      await channel.messages.delete(id).catch(() => null);
    } else if (id) {
      await channel.messages.edit(id, v2(cards[i])).catch(() => null);
      ids.push(id);
    } else {
      const msg = await channel.send(v2(cards[i])).catch(() => null);
      if (msg) ids.push(msg.id);
    }
  }
  if (ids.join() !== r.messageIds.join()) {
    r.messageIds = ids;
    save();
  }
}

export const commands = [
  new SlashCommandBuilder().setName('rules').setDescription(`Read the ${SERVER_NAME} rules`).setContexts(InteractionContextType.Guild),
];

// option → where it's saved, and what it's called in replies
const PAGE_OPTIONS = [['page', 'page', 'server rules page'], ['faction_page', 'factionPage', 'faction rules page']];

export const onCommand = {
  rules: async (interaction) => interaction.reply(v2(rulesCards()[0], { ephemeral: true })),
  'setup.rules': async (interaction, client) => {
    const o = interaction.options;
    const channel = o.getChannel('channel');
    const ping = o.getBoolean('ping_everyone') ?? false;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const changed = [];
    for (const [option, key, label] of PAGE_OPTIONS) {
      const raw = o.getString(option)?.trim();
      if (!raw) continue;
      if (/^(default|reset)$/i.test(raw)) db.rules[key] = null;
      else if (isWebLink(raw)) db.rules[key] = raw;
      else return interaction.editReply(v2(notice('error', 'Not saved', `That isn't a web link (like \`https://example.com/rules\`). Type \`default\` to go back to the Da Trenches ${label}.`)));
      changed.push(label);
    }
    if (!channel && !changed.length) {
      return interaction.editReply(v2(notice('error', 'Nothing to do', 'Pick a **channel** to post the rules card in, or give a new **page** or **faction_page** link.')));
    }
    if (changed.length) save();

    if (channel) {
      await postRules(client, channel, { ping });
    } else {
      await ready(client); // only the links changed: the posted card is edited in place
    }
    let factionCard = false;
    if (changed.length) { // the verify panel's rules button follows the link (imported here: verification.js imports this file)
      const verification = await import('./verification.js');
      await verification.ready?.(client).catch(() => null);
      const factionSetup = await import('./faction/setup.js'); // and the faction bot's rules card
      factionCard = await factionSetup.refreshRulesCard().catch(() => false);
    }
    const posted = db.rules.channelId ? `<#${db.rules.channelId}>` : null;
    return interaction.editReply(v2(notice('ok', channel ? 'Rules posted' : 'Rules links saved', [
      channel ? `${channel}${ping ? ' • pinged @everyone' : ''}` : null,
      changed.length ? `${e('check')} Changed: ${changed.join(', ')}${factionCard ? ' (the faction bot\'s rules card too)' : ''}` : null,
      `${e('file')} **Server rules:** ${rulesPage()}`,
      `${e('flag')} **Faction rules:** ${factionRulesPage()}`,
      posted
        ? `-# The card in ${posted} has a button to each page. The welcome message and the verify panel open the server rules page.`
        : '-# Post the card with `/setup rules channel:` so the welcome message and the verify panel can send people to the rules.',
    ].filter(Boolean).join('\n'))));
  },
};

// /setup rules is part of the /setup command (see setup.js)
export const setupRulesOptions = (s) => s.setName('rules').setDescription('Post the rules card (buttons to the rules pages), or change the page links')
  .addChannelOption((o) => o.setName('channel').setDescription('Where to post the rules card (leave empty to only change the links)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
  .addBooleanOption((o) => o.setName('ping_everyone').setDescription('Ping @everyone once when posting (default: no)'))
  .addStringOption((o) => o.setName('page').setDescription('Link to the server rules page, or "default"').setMaxLength(300))
  .addStringOption((o) => o.setName('faction_page').setDescription('Link to the faction rules page, or "default"').setMaxLength(300));
