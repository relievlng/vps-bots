// AutoMod: spam, duplicate messages, scams/phishing, invite links, link filter, blocked words,
// mass mentions and caps. Configurable live from an interactive Components V2 panel.
import {
  ButtonStyle, Events, InteractionContextType, PermissionFlagsBits, SlashCommandBuilder,
} from 'discord.js';
import { config } from './config.js';
import { addWarning, db, save } from './store.js';
import { e } from './emojis.js';
import { logCard, sendLog } from './logs.js';
import { markBotDeleted } from './discordLogs.js';
import { btn, Card, Colors, reply, v2 } from './ui.js';
import { avatar, dur, quote, trunc, ts, userLine } from './util.js';

const FILTERS = {
  spam: { label: 'Anti-Spam', icon: 'bolt', desc: (s) => `${s.spamMessages}+ messages in ${s.spamSeconds}s` },
  duplicates: { label: 'Duplicate Messages', icon: 'list', desc: () => 'Same message 3 times in 30s' },
  scam: { label: 'Scams & Phishing', icon: 'skull', desc: () => 'Fake Nitro / Steam gifts, lookalike domains' },
  invites: { label: 'Invite Links', icon: 'link', desc: () => 'Invites to other servers' },
  links: { label: 'Link Filter', icon: 'link', desc: () => `Only ${db.automod.allowedDomains.length} allowed domains` },
  badwords: { label: 'Blocked Words', icon: 'noentry', desc: () => `${db.automod.badWords.length} blocked word(s)` },
  mentions: { label: 'Mass Mentions', icon: 'users', desc: (s) => `${s.maxMentions}+ mentions in one message` },
  caps: { label: 'Excessive Caps', icon: 'megaphone', desc: (s) => `${s.capsPercent}%+ capital letters` },
};
const ACTIONS = { delete: 'Delete', warn: 'Delete + warn', timeout: 'Delete + timeout' };

const SCAM_PATTERNS = [
  /free\s*(discord\s*)?nitro/i,
  /nitro\s*(for\s*)?free/i,
  // lookalike domains: dlscord-gift.ru, disc0rd.com, discord-nitro.site, steamcommunlty.com ...
  /\b(?:dlscord|disc0rd|discorcl|dicsord|discrod|d1scord|disocrd|dlsc0rd)[\w-]*\.[a-z]{2,}/i,
  /\bdiscord[-_]?(?:nitro|gifts?|airdrop|promo|drop)[\w-]*\.[a-z]{2,}/i,
  /\b(?:steamcommunlty|stearncommunity|steamcommnunity|steancommunity|steamcomunity|steamcommunitty|stemcommunity|steamcommuniity|steamcommunity[\w-]+\.[a-z]{2,}|steamcommunity\.(?!com\b)[a-z]{2,})/i,
  /(?:i'?m|im)\s+(?:leaving|quitting)\s+(?:cs2?|csgo|steam)/i,
  /(?:gift|giving\s+away|giveaway).{0,40}(?:steam|nitro|skins?)\b.{0,80}https?:\/\//i,
  /@everyone[\s\S]{0,200}https?:\/\//i,
  /(?:nudes|leaks?|onlyfans)[\s\S]{0,80}(?:discord\.gg|https?:\/\/)/i,
  /\$\s?\d{2,}\s*(?:steam|gift)\s*card/i,
];
const INVITE_RE = /(?:discord(?:app)?\.com\/invite|discord\.(?:gg|io|me|li|link)|dsc\.gg)\/([\w-]{2,32})/gi;
const URL_RE = /https?:\/\/([^\s/?#<>]+)/gi;

const history = new Map(); // userId -> [{ t, id, channelId, content }]
const cooldown = new Map(); // userId -> last punish time
const inviteGuilds = new Map(); // invite code -> guildId | null

const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '!': 'i' };
const normalize = (s) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[013457@$!]/g, (c) => LEET[c]);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const commands = [
  new SlashCommandBuilder()
    .setName('automod')
    .setDescription('AutoMod: spam, scams, links and blocked words')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) => s.setName('panel').setDescription('Turn AutoMod and each filter on or off with buttons'))
    .addSubcommand((s) => s.setName('filter').setDescription('Choose what a filter does when it catches something')
      .addStringOption((o) => o.setName('filter').setDescription('Which filter').setRequired(true).addChoices(...Object.entries(FILTERS).map(([value, f]) => ({ name: f.label, value }))))
      .addStringOption((o) => o.setName('action').setDescription('What it does').setRequired(true).addChoices(...Object.entries(ACTIONS).map(([value, name]) => ({ name, value })))))
    .addSubcommandGroup((g) => g.setName('words').setDescription('Blocked words')
      .addSubcommand((s) => s.setName('add').setDescription('Block a word or phrase')
        .addStringOption((o) => o.setName('word').setDescription('Word or phrase').setRequired(true).setMaxLength(60)))
      .addSubcommand((s) => s.setName('remove').setDescription('Unblock a word or phrase')
        .addStringOption((o) => o.setName('word').setDescription('Start typing to pick one').setRequired(true).setAutocomplete(true)))
      .addSubcommand((s) => s.setName('list').setDescription('Every blocked word')))
    .addSubcommandGroup((g) => g.setName('links').setDescription('Websites the link filter allows')
      .addSubcommand((s) => s.setName('allow').setDescription('Allow a website')
        .addStringOption((o) => o.setName('website').setDescription('e.g. youtube.com').setRequired(true).setMaxLength(100)))
      .addSubcommand((s) => s.setName('remove').setDescription('Stop allowing a website')
        .addStringOption((o) => o.setName('website').setDescription('Start typing to pick one').setRequired(true).setAutocomplete(true)))
      .addSubcommand((s) => s.setName('list').setDescription('Every allowed website')))
    .addSubcommand((s) => s.setName('ignore').setDescription('Make AutoMod ignore a role or channel (run it again to undo)')
      .addRoleOption((o) => o.setName('role').setDescription('Role'))
      .addChannelOption((o) => o.setName('channel').setDescription('Channel or category')))
    .addSubcommand((s) => s.setName('limits').setDescription('Tune when the filters kick in')
      .addIntegerOption((o) => o.setName('spam_messages').setDescription('Messages that count as spam').setMinValue(3).setMaxValue(30))
      .addIntegerOption((o) => o.setName('spam_seconds').setDescription('…within this many seconds').setMinValue(2).setMaxValue(60))
      .addIntegerOption((o) => o.setName('max_mentions').setDescription('Mentions allowed in one message').setMinValue(2).setMaxValue(50))
      .addIntegerOption((o) => o.setName('timeout_minutes').setDescription('Timeout length').setMinValue(1).setMaxValue(10080))
      .addIntegerOption((o) => o.setName('caps_percent').setDescription('Caps percentage that triggers').setMinValue(50).setMaxValue(100))
      .addIntegerOption((o) => o.setName('warn_threshold').setDescription('AutoMod warnings in 24h before an automatic timeout').setMinValue(2).setMaxValue(20))),
];

export function register(client) {
  client.on(Events.MessageCreate, (msg) => onMessage(client, msg).catch((err) => console.warn('[automod]', err.message)));
}

function isExempt(member, channel) {
  if (member.permissions.has(PermissionFlagsBits.ManageMessages)) return true;
  const a = db.automod;
  if (a.exemptChannels.includes(channel.id) || (channel.parentId && a.exemptChannels.includes(channel.parentId))) return true;
  return member.roles.cache.some((r) => a.exemptRoles.includes(r.id));
}

async function foreignInvite(client, guild, codes) {
  for (const code of codes) {
    if (!inviteGuilds.has(code)) {
      const inv = await client.fetchInvite(code).catch(() => null);
      inviteGuilds.set(code, inv?.guild?.id ?? null);
      setTimeout(() => inviteGuilds.delete(code), 3_600_000);
    }
    if (inviteGuilds.get(code) !== guild.id) return code;
  }
  return null;
}

function blockedDomain(content) {
  for (const m of content.matchAll(URL_RE)) {
    const host = m[1].toLowerCase().replace(/^www\./, '').split(':')[0].split('@').pop();
    if (!db.automod.allowedDomains.some((d) => host === d || host.endsWith(`.${d}`))) return host;
  }
  return null;
}

function badWord(content) {
  const text = normalize(content);
  const squashed = text.replace(/[^a-z]/g, '');
  for (const word of db.automod.badWords) {
    const w = normalize(word);
    if (new RegExp(`(^|[^a-z])${escapeRe(w)}($|[^a-z])`).test(text)) return word;
    const ws = w.replace(/[^a-z]/g, '');
    if (ws.length >= 5 && squashed.includes(ws)) return word; // catches s.p.a.c.e.d out words
  }
  return null;
}

async function onMessage(client, msg) {
  if (!msg.guild || msg.author.bot || msg.webhookId || !db.automod.enabled) return;
  if (config.guildId && msg.guild.id !== config.guildId) return;
  if (msg.channelId === db.honeypot.channelId) return; // the honeypot handles its own channel
  const member = msg.member;
  if (!member || isExempt(member, msg.channel)) return;

  const now = Date.now();
  const f = db.automod.filters;
  const s = db.automod.settings;
  const content = msg.content ?? '';
  const hist = (history.get(msg.author.id) ?? []).filter((h) => now - h.t < 30_000);
  hist.push({ t: now, id: msg.id, channelId: msg.channelId, content: content.trim().toLowerCase() });
  history.set(msg.author.id, hist.slice(-50));

  let hit = null;
  if (f.spam.enabled) {
    const recent = hist.filter((h) => now - h.t < s.spamSeconds * 1000);
    if (recent.length >= s.spamMessages) hit = { filter: 'spam', detail: `${recent.length} messages in ${s.spamSeconds}s`, messages: recent };
  }
  if (!hit && f.duplicates.enabled && content.trim()) {
    const same = hist.filter((h) => h.content === hist.at(-1).content);
    if (same.length >= 3) hit = { filter: 'duplicates', detail: `Same message sent ${same.length} times`, messages: same };
  }
  if (!hit && f.scam.enabled) {
    const pattern = SCAM_PATTERNS.find((re) => re.test(content));
    if (pattern) hit = { filter: 'scam', detail: `Matched scam pattern \`${trunc(pattern.source, 70)}\`` };
  }
  if (!hit && f.invites.enabled) {
    const codes = [...content.matchAll(INVITE_RE)].map((m) => m[1]);
    if (codes.length) {
      const code = await foreignInvite(client, msg.guild, codes);
      if (code) hit = { filter: 'invites', detail: `Invite \`${code}\`` };
    }
  }
  if (!hit && f.links.enabled) {
    const host = blockedDomain(content);
    if (host) hit = { filter: 'links', detail: `Link to \`${host}\`` };
  }
  if (!hit && f.badwords.enabled && db.automod.badWords.length) {
    const word = badWord(content);
    if (word) hit = { filter: 'badwords', detail: `Blocked word \`${word}\`` };
  }
  if (!hit && f.mentions.enabled) {
    const n = msg.mentions.users.filter((u) => !u.bot && u.id !== msg.author.id).size + msg.mentions.roles.size;
    if (n >= s.maxMentions) hit = { filter: 'mentions', detail: `${n} mentions` };
  }
  if (!hit && f.caps.enabled) {
    const letters = content.replace(/<a?:\w+:\d+>|<[@#&!]+\d+>|https?:\/\/\S+/g, '').replace(/[^a-zA-Z]/g, '');
    if (letters.length >= 15) {
      const pct = Math.round((letters.replace(/[^A-Z]/g, '').length / letters.length) * 100);
      if (pct >= s.capsPercent) hit = { filter: 'caps', detail: `${pct}% capitals` };
    }
  }
  if (hit) await punish(client, msg, hit);
}

async function punish(client, msg, hit) {
  const userId = msg.author.id;
  const filter = FILTERS[hit.filter];
  const label = `AutoMod • ${filter.label}`;
  markBotDeleted(msg.id, label);

  // Already punished a moment ago (e.g. spam burst): just clean up quietly
  const last = cooldown.get(userId);
  if (last && Date.now() - last < 8000) {
    await msg.delete().catch(() => null);
    return;
  }
  cooldown.set(userId, Date.now());

  const action = db.automod.filters[hit.filter].action;
  const s = db.automod.settings;
  const steps = [];

  if (hit.messages?.length > 1) {
    const byChannel = new Map();
    for (const h of hit.messages) byChannel.set(h.channelId, [...(byChannel.get(h.channelId) ?? []), h.id]);
    let removed = 0;
    for (const [channelId, ids] of byChannel) {
      ids.forEach((id) => markBotDeleted(id, label));
      const channel = msg.guild.channels.cache.get(channelId);
      const res = await channel?.bulkDelete(ids, true).catch(() => null);
      removed += res?.size ?? 0;
    }
    history.delete(userId);
    steps.push(`deleted ${removed} messages`);
  } else {
    await msg.delete().catch(() => null);
    steps.push('message deleted');
  }

  let strikes = 0;
  if (action === 'warn' || action === 'timeout') {
    addWarning(userId, { reason: `[AutoMod] ${filter.label}: ${hit.detail}`, modId: client.user.id, auto: true });
    strikes = (db.warnings[userId] ?? []).filter((w) => w.auto && Date.now() - w.at < 864e5).length;
    steps.push(`warning added (${strikes} AutoMod strike${strikes === 1 ? '' : 's'} in 24h)`);
  }
  let minutes = 0;
  if (action === 'timeout') minutes = s.timeoutMinutes;
  else if (action === 'warn' && strikes >= s.warnThreshold) minutes = s.timeoutMinutes * 3; // escalation
  if (minutes && msg.member?.moderatable) {
    const ok = await msg.member.timeout(minutes * 60_000, label).then(() => true).catch(() => false);
    if (ok) steps.push(`timed out for ${dur(minutes * 60_000)}${action === 'warn' ? ' (too many strikes)' : ''}`);
  }

  const warnCard = new Card(Colors.orchid).text(
    `${e('bolt')} ${msg.author}, your message was removed by **AutoMod** (${filter.label.toLowerCase()}).${minutes ? ` You've been timed out for **${dur(minutes * 60_000)}**.` : ''}`,
  );
  const sent = await msg.channel.send({ ...v2(warnCard), allowedMentions: { users: [userId] } }).catch(() => null);
  if (sent) setTimeout(() => sent.delete().catch(() => null), 8000);

  await sendLog(client, 'automod', logCard('automod', label, filter.icon)
    .section([
      `${e('staff')} **User:** ${userLine(msg.author)}`,
      `${e('hash')} **Channel:** ${msg.channel}`,
      `${e('bolt')} **Trigger:** ${hit.detail}`,
    ], { thumbnail: avatar(msg.author) })
    .sep()
    .text(`**Message**\n${quote(msg.content || '(no text)', 1200)}`)
    .sep()
    .text([
      `${e('check')} **Actions:** ${steps.join(' • ')}`,
      `${e('calendar')} **Account age:** ${dur(Date.now() - msg.author.createdTimestamp)} • **Joined:** ${msg.member?.joinedAt ? ts(msg.member.joinedAt) : '?'}`,
      `${e('warning')} **Total warnings:** ${(db.warnings[userId] ?? []).length}`,
      `-# User ID ${userId} • Message ID ${msg.id}`,
    ]));
}

// ── Panel ─────────────────────────────────────────────────────
function panel() {
  const a = db.automod;
  const card = new Card(Colors.orchid).title('AutoMod Control Panel', 'bolt', `AutoMod is ${a.enabled ? 'ON' : 'OFF'} • click a button to toggle a filter`);
  card.sep();
  for (const [key, f] of Object.entries(FILTERS)) {
    const st = a.filters[key];
    card.section(
      `${e(f.icon)} **${f.label}** — ${f.desc(a.settings)}\n-# ${st.enabled ? `${e('online')} On` : `${e('offline')} Off`} • action: ${ACTIONS[st.action]}`,
      { button: btn(`am:toggle:${key}`, st.enabled ? 'On' : 'Off', { style: st.enabled ? ButtonStyle.Primary : ButtonStyle.Secondary }) },
    );
  }
  card.sep().text(`${e('shield')} **Ignored:** ${a.exemptRoles.map((r) => `<@&${r}>`).join(' ') || 'no roles'} • ${a.exemptChannels.map((c) => `<#${c}>`).join(' ') || 'no channels'}\n-# Staff with Manage Messages are always ignored. Change what a filter does with /automod filter.`);
  card.buttons(
    btn('am:master', a.enabled ? 'Turn AutoMod off' : 'Turn AutoMod on', { style: a.enabled ? ButtonStyle.Secondary : ButtonStyle.Primary, emoji: a.enabled ? 'lock' : 'unlock' }),
    btn('am:refresh', 'Refresh', { emoji: 'restart' }),
  );
  return card;
}

async function onPanelButton(interaction, client, [what, key]) {
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    return reply(interaction, 'error', 'No permission', 'You need **Manage Server** to change AutoMod.');
  }
  if (what === 'toggle' && db.automod.filters[key]) db.automod.filters[key].enabled = !db.automod.filters[key].enabled;
  if (what === 'master') db.automod.enabled = !db.automod.enabled;
  await interaction.update(v2(panel()));
  if (what !== 'refresh') {
    save();
    await sendLog(client, 'automod', logCard('automod', 'AutoMod Settings Changed', 'sliders').text(
      `${e('staff')} ${userLine(interaction.user)} ${what === 'master' ? `turned AutoMod **${db.automod.enabled ? 'on' : 'off'}**` : `turned **${FILTERS[key]?.label}** ${db.automod.filters[key]?.enabled ? 'on' : 'off'}`}`,
    ));
  }
}

const ok = (interaction, title, body) => reply(interaction, 'ok', title, body);
const website = (i) => i.options.getString('website', true).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];

export const onCommand = {
  'automod.panel': (i) => i.reply(v2(panel(), { ephemeral: true })),
  'automod.filter': (i) => {
    const filter = i.options.getString('filter', true);
    const action = i.options.getString('action', true);
    db.automod.filters[filter].action = action;
    save();
    return ok(i, 'Filter updated', `**${FILTERS[filter].label}** will now **${ACTIONS[action].toLowerCase()}**.`);
  },
  'automod.words.add': (i) => {
    const word = i.options.getString('word', true).trim().toLowerCase();
    if (!db.automod.badWords.includes(word)) db.automod.badWords.push(word);
    save();
    return ok(i, 'Word blocked', `||${word}|| is now blocked. (${db.automod.badWords.length} total)`);
  },
  'automod.words.remove': (i) => {
    const word = i.options.getString('word', true).trim().toLowerCase();
    if (!db.automod.badWords.includes(word)) return reply(i, 'warn', 'Not blocked', `||${word}|| isn't on the list. Pick one from the suggestions while you type.`);
    db.automod.badWords = db.automod.badWords.filter((w) => w !== word);
    save();
    return ok(i, 'Word unblocked', `||${word}|| is no longer blocked.`);
  },
  'automod.words.list': (i) => reply(i, 'info', `Blocked words (${db.automod.badWords.length})`, db.automod.badWords.map((w) => `||${w}||`).join(', ') || '*none yet — add some with /automod words add*'),
  'automod.links.allow': (i) => {
    const domain = website(i);
    if (!domain) return reply(i, 'error', 'Check the website', 'Type a website like `youtube.com`.');
    if (!db.automod.allowedDomains.includes(domain)) db.automod.allowedDomains.push(domain);
    save();
    return ok(i, 'Website allowed', `\`${domain}\` (and its subdomains) can be posted.`);
  },
  'automod.links.remove': (i) => {
    const domain = website(i);
    if (!db.automod.allowedDomains.includes(domain)) return reply(i, 'warn', 'Not on the list', `\`${domain}\` isn't allowed now. Pick one from the suggestions while you type.`);
    db.automod.allowedDomains = db.automod.allowedDomains.filter((d) => d !== domain);
    save();
    return ok(i, 'Website removed', `\`${domain}\` is no longer allowed.`);
  },
  'automod.links.list': (i) => reply(i, 'info', `Allowed websites (${db.automod.allowedDomains.length})`,
    `${db.automod.allowedDomains.map((d) => `\`${d}\``).join(', ') || '*none — every link is blocked while the Link Filter is on*'}\n-# The Link Filter is ${db.automod.filters.links?.enabled ? 'on' : 'off'}.`),
  'automod.ignore': (i) => {
    const role = i.options.getRole('role');
    const channel = i.options.getChannel('channel');
    if (!role && !channel) return reply(i, 'error', 'Pick something', 'Give a `role` or a `channel`.');
    const toggle = (list, id) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
    if (role) db.automod.exemptRoles = toggle(db.automod.exemptRoles, role.id);
    if (channel) db.automod.exemptChannels = toggle(db.automod.exemptChannels, channel.id);
    save();
    return ok(i, 'AutoMod updated', [
      role ? `${role}: ${db.automod.exemptRoles.includes(role.id) ? 'now **ignored**' : 'now **moderated**'}` : null,
      channel ? `${channel}: ${db.automod.exemptChannels.includes(channel.id) ? 'now **ignored**' : 'now **moderated**'}` : null,
    ].filter(Boolean).join('\n'));
  },
  'automod.limits': (i) => {
    const s = db.automod.settings;
    const map = { spam_messages: 'spamMessages', spam_seconds: 'spamSeconds', max_mentions: 'maxMentions', timeout_minutes: 'timeoutMinutes', caps_percent: 'capsPercent', warn_threshold: 'warnThreshold' };
    for (const [opt, key] of Object.entries(map)) {
      const v = i.options.getInteger(opt);
      if (v !== null) s[key] = v;
    }
    save();
    return ok(i, 'AutoMod settings', [
      `${e('bolt')} Spam: **${s.spamMessages}** messages in **${s.spamSeconds}s**`,
      `${e('users')} Max mentions: **${s.maxMentions}**`,
      `${e('timeout')} Timeout: **${dur(s.timeoutMinutes * 60_000)}**`,
      `${e('megaphone')} Caps: **${s.capsPercent}%**`,
      `${e('warning')} Auto-timeout after **${s.warnThreshold}** AutoMod warnings in 24h`,
    ].join('\n'));
  },
};

/** /automod words remove and /automod links remove suggest what's on the list */
export const onAutocomplete = {
  automod: (i) => {
    const group = i.options.getSubcommandGroup(false);
    const q = String(i.options.getFocused() ?? '').toLowerCase().trim();
    const list = group === 'words' ? db.automod.badWords : group === 'links' ? db.automod.allowedDomains : [];
    return i.respond(list.filter((x) => !q || x.includes(q)).slice(0, 25).map((x) => ({ name: x.slice(0, 100), value: x.slice(0, 100) })));
  },
};

export const onComponent = { am: onPanelButton };
