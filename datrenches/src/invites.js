// Invite tracking (main bot): remembers which invite every member joined with and who made it, and counts
// everyone's invites (joined, left, fake, bonus). /invites shows them, and the join log + welcome message say who
// invited the new member. The bot needs Manage Server to see your server's invites.
//   fake = the account is younger than 7 days, or someone rejoined with their own invite (doesn't count)
//   left = joined, then left the server (doesn't count)
import {
  ButtonStyle, Events, InteractionContextType, LabelBuilder, ModalBuilder, PermissionFlagsBits, SlashCommandBuilder,
  TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { config } from './config.js';
import { db, save } from './store.js';
import { e } from './emojis.js';
import { logCard, sendLog } from './logs.js';
import {
  btn, Card, Colors, notice, reply, v2,
} from './ui.js';
import { avatar, clean, ts, userLine } from './util.js';

const FAKE_ACCOUNT_DAYS = 7;
const I = () => db.invites;
const cache = new Map(); // guildId -> Map(code -> { uses, inviterId, maxUses, vanity })
const inMainGuild = (guild) => !config.guildId || guild?.id === config.guildId;
const s = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** Load the server's invites (and vanity URL uses) so the next join can be compared against them */
export async function cacheInvites(guild) {
  try {
    const invites = await guild.invites.fetch();
    const map = new Map(invites.map((i) => [i.code, { uses: i.uses ?? 0, inviterId: i.inviterId ?? i.inviter?.id ?? null, maxUses: i.maxUses ?? 0 }]));
    if (guild.vanityURLCode) {
      const vanity = await guild.fetchVanityData().catch(() => null);
      if (vanity) map.set(`vanity:${vanity.code}`, { uses: vanity.uses ?? 0, vanity: true });
    }
    cache.set(guild.id, map);
    return true;
  } catch {
    return false; // the bot doesn't have Manage Server
  }
}

// Joins are worked out one at a time per server (so two people joining together don't compare against the same
// list), and each join only once even though the logs, the welcome message and invite tracking all ask.
const chains = new Map();
const memo = new Map();

/** How a member joined: { kind: 'invite' | 'vanity' | 'bot' | 'unknown', code, inviterId, uses, total, noAccess } */
export function joinInfo(member) {
  const key = `${member.guild.id}:${member.id}:${member.joinedTimestamp ?? ''}`;
  if (!memo.has(key)) {
    const job = (chains.get(member.guild.id) ?? Promise.resolve()).then(() => resolveJoin(member)).catch(() => ({ kind: 'unknown' }));
    chains.set(member.guild.id, job);
    memo.set(key, job);
    setTimeout(() => memo.delete(key), 120_000);
  }
  return memo.get(key);
}

async function resolveJoin(member) {
  if (member.user.bot) return { kind: 'bot' };
  const guild = member.guild;
  const before = cache.get(guild.id);
  const ok = await cacheInvites(guild);
  const after = cache.get(guild.id);
  let info = { kind: 'unknown', noAccess: !ok };
  if (ok && before) {
    for (const [code, d] of after) {
      if (d.uses > (before.get(code)?.uses ?? 0)) {
        info = d.vanity ? { kind: 'vanity', code: code.slice(7), uses: d.uses } : { kind: 'invite', code, inviterId: d.inviterId, uses: d.uses };
        break;
      }
    }
    if (info.kind === 'unknown') {
      // an invite with a use limit disappears the moment its last use is taken
      for (const [code, d] of before) {
        if (!after.has(code) && !d.vanity && d.maxUses && d.uses + 1 >= d.maxUses) {
          info = { kind: 'invite', code, inviterId: d.inviterId, uses: d.uses + 1, usedUp: true };
          break;
        }
      }
    }
  }
  const age = Date.now() - member.user.createdTimestamp;
  const inviterId = info.inviterId ?? null;
  I().joins[member.id] = {
    inviterId,
    code: info.code ?? null,
    vanity: info.kind === 'vanity' || undefined,
    at: Date.now(),
    fake: !!inviterId && (age < FAKE_ACCOUNT_DAYS * 864e5 || inviterId === member.id),
  };
  save();
  return { ...info, total: inviterId ? countFor(inviterId).total : null };
}

/** Someone left: their join no longer counts for whoever invited them */
export function trackLeave(member) {
  const r = I().joins[member.id];
  if (!r || r.left) return;
  r.left = true;
  r.leftAt = Date.now();
  save();
}

/** A person's invites: { joined, left, fake, bonus, total } (total = still here + bonus) */
export function countFor(userId) {
  let joined = 0;
  let left = 0;
  let fake = 0;
  for (const r of Object.values(I().joins)) {
    if (r.inviterId !== userId || r.uncounted) continue;
    if (r.fake) fake++;
    else if (r.left) left++;
    else joined++;
  }
  const bonus = I().bonus[userId] ?? 0;
  return { joined, left, fake, bonus, total: Math.max(0, joined + bonus) };
}

/** One line for the join log: which invite, who made it, how many invites they have now */
export function inviteLine(info) {
  switch (info?.kind) {
    case 'invite':
      return `\`${info.code}\` by ${info.inviterId ? `<@${info.inviterId}>` : '*unknown*'} • ${s(info.uses, 'use')}${info.usedUp ? ' (now used up)' : ''}`
        + `${info.inviterId ? ` • they have **${s(info.total ?? 0, 'invite')}**` : ''}`;
    case 'vanity':
      return `Vanity URL \`${info.code}\` • ${s(info.uses, 'use')}`;
    case 'bot':
      return 'Added by someone with Manage Server (bots don\'t use invites)';
    default:
      return info?.noAccess ? '*Unknown — give the bot **Manage Server** to track invites*' : '*Unknown (a one-time invite, Server Discovery, or I was offline)*';
  }
}

export function register(client) {
  client.on(Events.InviteCreate, (invite) => {
    if (!invite.guild) return;
    cache.get(invite.guild.id)?.set(invite.code, { uses: invite.uses ?? 0, inviterId: invite.inviterId ?? invite.inviter?.id ?? null, maxUses: invite.maxUses ?? 0 });
  });
  // (deleted invites stay in the list until the next join: a used-up invite is recognised that way)
  client.on(Events.GuildMemberAdd, (member) => {
    if (inMainGuild(member.guild)) joinInfo(member).catch(() => null);
  });
  client.on(Events.GuildMemberRemove, (member) => {
    if (inMainGuild(member.guild)) trackLeave(member);
  });
  client.on(Events.GuildCreate, (guild) => {
    if (inMainGuild(guild)) cacheInvites(guild).catch(() => null);
  });
}

export async function ready(client) {
  for (const guild of client.guilds.cache.values()) {
    if (!inMainGuild(guild)) continue;
    if (!await cacheInvites(guild)) console.warn(`[invites] I can't see the invites of ${guild.name}: give me Manage Server to track who invited who.`);
  }
}

// ── /invites ──────────────────────────────────────────────────
/** staff: show the Add/remove + Reset buttons (people with Manage Server) */
function userCard(guildId, user, member, { staff = false } = {}) {
  const c = countFor(user.id);
  const joinedWith = I().joins[user.id];
  const links = [...(cache.get(guildId)?.entries() ?? [])].filter(([, d]) => !d.vanity && d.inviterId === user.id).sort((a, b) => b[1].uses - a[1].uses);
  const by = joinedWith && (joinedWith.inviterId ? `<@${joinedWith.inviterId}>` : joinedWith.vanity ? 'the vanity link' : null);
  const card = new Card(Colors.primary).section([
    `## ${e('invite')} ${clean(member?.displayName ?? user.username)}'s invites`,
    `# ${c.total}`,
    `${e('check')} ${c.joined} still here • ${e('leave')} ${c.left} left • ${e('warning')} ${c.fake} fake${c.bonus ? ` • ${e('plus')} ${c.bonus} bonus` : ''}`,
  ], { thumbnail: avatar(user) });
  const extra = [
    by ? `${e('join')} **Invited by:** ${by}${joinedWith.code ? ` with \`${joinedWith.code}\`` : ''} ${ts(joinedWith.at)}` : null,
    links.length ? `${e('link')} **Their invite links:** ${links.slice(0, 6).map(([code, d]) => `\`${code}\` (${s(d.uses, 'use')})`).join(' • ')}` : null,
  ];
  if (extra.some(Boolean)) card.sep().text(extra);
  card.text(`-# Fake = account younger than ${FAKE_ACCOUNT_DAYS} days or rejoined with their own invite • Left = joined, then left`);
  if (staff) {
    card.buttons(
      btn(`inv:bonus:${user.id}`, 'Add or remove invites', { emoji: 'plus' }),
      btn(`inv:reset:${user.id}`, 'Reset to 0', { emoji: 'restart' }),
    );
  }
  return card;
}

function leaderboardCard(guildName) {
  const totals = new Map();
  for (const r of Object.values(I().joins)) if (r.inviterId) totals.set(r.inviterId, null);
  for (const id of Object.keys(I().bonus)) totals.set(id, null);
  const rows = [...totals.keys()].map((id) => ({ id, ...countFor(id) })).filter((r) => r.total > 0)
    .sort((a, b) => b.total - a.total || b.joined - a.joined).slice(0, 10);
  const medal = ['🥇', '🥈', '🥉'];
  return new Card(Colors.primary).title('Invite Leaderboard', 'trophy', `Top inviters in ${clean(guildName)}`).sep()
    .text(rows.length
      ? rows.map((r, i) => `${medal[i] ?? `\`#${i + 1}\``} <@${r.id}> — **${s(r.total, 'invite')}**\n-# ${r.joined} still here • ${r.left} left • ${r.fake} fake${r.bonus ? ` • +${r.bonus} bonus` : ''}`).join('\n')
      : 'Nobody has invited anyone yet. Make an invite link and share it!');
}

const isStaff = (interaction) => interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);

export const commands = [
  new SlashCommandBuilder()
    .setName('invites')
    .setDescription('Who invited who, and how many people everyone invited')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((c) => c.setName('user').setDescription('How many people someone invited (default: you)')
      .addUserOption((o) => o.setName('user').setDescription('Whose invites')))
    .addSubcommand((c) => c.setName('leaderboard').setDescription('The top 10 inviters')),
];

/** Staff tools (on the /invites user card): bonus invites (+ or -) and reset */
async function addBonus(interaction, client, user, amount) {
  I().bonus[user.id] = (I().bonus[user.id] ?? 0) + amount;
  if (!I().bonus[user.id]) delete I().bonus[user.id];
  save();
  const c = countFor(user.id);
  await sendLog(client, 'server_invites', logCard('server_invites', 'Invites Adjusted', 'invite').text([
    `${e('staff')} **Member:** ${userLine(user)}`,
    `${amount > 0 ? e('plus') : e('minus')} **${amount > 0 ? '+' : ''}${amount}** bonus invites → **${s(c.total, 'invite')}** now`,
    `${e('crown')} **By:** ${userLine(interaction.user)}`,
  ]));
  return reply(interaction, 'ok', 'Invites updated', `${user} now has **${s(c.total, 'invite')}** (${c.bonus >= 0 ? '+' : ''}${c.bonus} bonus).`);
}

async function resetInvites(interaction, client, user) {
  const before = countFor(user.id).total;
  for (const r of Object.values(I().joins)) if (r.inviterId === user.id) r.uncounted = true; // "invited by" stays known
  delete I().bonus[user.id];
  save();
  await sendLog(client, 'server_invites', logCard('server_invites', 'Invites Reset', 'invite').text([
    `${e('staff')} **Member:** ${userLine(user)} • had **${s(before, 'invite')}**`,
    `${e('crown')} **By:** ${userLine(interaction.user)}`,
  ]));
  return interaction.update(v2(notice('ok', 'Invites reset', `${user} is back to **0** invites. People they invited before still show who invited them.`)));
}

const bonusForm = (user) => new ModalBuilder().setCustomId(`inv:bonusset:${user.id}`).setTitle(`Invites for ${user.username}`.slice(0, 45))
  .addLabelComponents(new LabelBuilder().setLabel('How many').setDescription('A number: 5 adds five, -5 takes five away')
    .setTextInputComponent(new TextInputBuilder().setCustomId('amount').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(6).setPlaceholder('5')));

export const onCommand = {
  'invites.user': async (interaction) => {
    const user = interaction.options.getUser('user') ?? interaction.user;
    const member = interaction.options.getMember?.('user') ?? (user.id === interaction.user.id ? interaction.member : null);
    return interaction.reply(v2(userCard(interaction.guildId, user, member, { staff: isStaff(interaction) })));
  },
  'invites.leaderboard': (interaction) => interaction.reply(v2(leaderboardCard(interaction.guild?.name ?? config.brand))),
};

export const onComponent = {
  inv: async (interaction, client, [what, userId]) => {
    if (!isStaff(interaction)) return reply(interaction, 'error', 'Staff only', 'You need **Manage Server** to change invites.');
    const user = await client.users.fetch(userId).catch(() => null);
    if (!user) return reply(interaction, 'error', 'Unknown user', 'I can\'t find that user any more.');
    if (what === 'bonus') return interaction.showModal(bonusForm(user));
    if (what === 'bonusset') {
      const amount = Number.parseInt(interaction.fields.getTextInputValue('amount').replace(/\s/g, ''), 10);
      if (!Number.isInteger(amount) || !amount || Math.abs(amount) > 1000) return reply(interaction, 'error', 'Check the number', 'Type a number between -1000 and 1000, like `5` or `-3`.');
      return addBonus(interaction, client, user, amount);
    }
    if (what === 'reset') {
      return interaction.reply(v2(new Card(Colors.orchid).title(`Reset ${clean(user.username)}'s invites?`, 'warning', `They have ${s(countFor(user.id).total, 'invite')} now`)
        .buttons(btn(`inv:resetyes:${user.id}`, 'Yes, reset to 0', { style: ButtonStyle.Danger })), { ephemeral: true }));
    }
    if (what === 'resetyes') return resetInvites(interaction, client, user);
    return null;
  },
};
