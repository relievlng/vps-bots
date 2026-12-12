// Faction verification (faction bot). The same "click the right icon" check as the main server (src/verification.js),
// then members type their character's name. They get the verified role picked in /faction → Setup, and with nicknames on
// (the default) their nickname becomes their character's name, so everyone in the faction scene knows who is who.
// Until then they only see the channels open to everyone (welcome, rules and verify, when the server layout is built).
// Once a verified role is set, gang applications need it. Every verification is logged in 「🔒」Faction Logs.
import {
  ButtonStyle, LabelBuilder, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { save } from '../store.js';
import { e } from '../emojis.js';
import { logCard } from '../logs.js';
import {
  btn, Card, notice, theme, v2,
} from '../ui.js';
import {
  avatar, clean, dur, ts, userLine,
} from '../util.js';
import { makeVerification } from '../verification.js';
import { secs } from '../verifyLog.js';
import {
  channelLink, F, field, flog,
} from './common.js';

const V = () => F().verify;
const NAME_WINDOW = 15 * 60_000; // after the check, this long to type their name (the form can be opened again)

// ── The panel and the check ───────────────────────────────────
const check = makeVerification({
  prefix: 'fverify',
  state: V,
  logType: 'faction_verify',
  look: (v, guild) => {
    const rules = channelLink('rules', guild);
    return {
      title: 'Faction Verification',
      subtitle: 'Two quick steps • takes about 20 seconds',
      lines: [
        'Press **Verify**, click the icon it asks for, then type your character\'s name.',
        `-# ${e('shield')} The check keeps raid bots and spam accounts out of the faction scene.`,
      ],
      steps: [
        `**1.** Read the rules${rules ? ` in ${rules}` : ''}`,
        '**2.** Press **Verify** and click the icon it names',
        `**3.** Type your character's first and last name${v.nickname ? '. It becomes your nickname here' : ''}`,
        `-# ${e('warning')} Use your real character name. Fake names get removed.`,
      ],
      after: [
        `${e('chat')} The faction chats, announcements and events`,
        `${e('flag')} Gang applications, recruiting and role requests`,
        `${e('ticket')} Faction support: reports, strike appeals and questions`,
      ],
      buttonStyle: ButtonStyle.Danger,
      counted: (n) => `${n} member${n === 1 ? '' : 's'} verified`,
      welcome: (role) => `Welcome to the faction scene ${e('sparkle')} You now have ${role}.`,
      tip: () => '',
    };
  },
  pass: (i, _client, ctx) => askName(i, ctx),
});

/** The verify panel (setup.js posts it) */
export const verifyPanel = (guild = null) => check.panel(guild);

// ── Step two: their character's name ──────────────────────────
const passed = new Map(); // userId -> { until, solveMs, wrong, asked }

const stillPassed = (userId) => {
  const p = passed.get(userId);
  if (p && p.until > Date.now()) return p;
  passed.delete(userId);
  return null;
};

function nameForm() {
  return new ModalBuilder().setCustomId('fverify:form').setTitle('Your character').addLabelComponents(
    new LabelBuilder().setLabel('Your character\'s name').setDescription('First and last name, like in the city')
      .setTextInputComponent(new TextInputBuilder().setCustomId('name').setStyle(TextInputStyle.Short).setRequired(true).setMinLength(3)
        .setMaxLength(32).setPlaceholder('e.g. Tony Marino')),
    new LabelBuilder().setLabel('Your FiveM name (optional)').setDescription('Helps faction staff find you in the city')
      .setTextInputComponent(new TextInputBuilder().setCustomId('fivem').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(60)),
  );
}

/** Passed the check: open the name form (and remember it, so pressing again reopens it without a new check) */
function askName(i, ctx = {}) {
  passed.set(i.user.id, {
    until: Date.now() + NAME_WINDOW, solveMs: ctx.solveMs ?? null, wrong: ctx.wrong ?? 0, asked: ctx.asked ?? null,
  });
  return i.showModal(nameForm());
}

// The check's message is only theirs (ephemeral): answers replace it. The form can also come from the panel itself
// (pressing Verify again after closing the form): then the answer is a new message only they see.
const fromEphemeral = (i) => !!i.message?.flags?.has?.(MessageFlags.Ephemeral);
const answer = (i, card) => (fromEphemeral(i) ? i.update(v2(card)) : i.reply(v2(card, { ephemeral: true })));

const notSetUp = (i) => answer(i, notice('error', 'Not set up yet', 'Faction staff need to pick the verified role: `/faction` → **Setup**.'));

// Letters (any language), spaces, apostrophes, dots and dashes
const NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M}' .-]*$/u;
const NICK_NOTES = {
  set: (name) => `${e('id')} Your nickname is now **${clean(name)}**.`,
  owner: () => `${e('info')} You own the server, so I can't change your nickname. Set it to your character's name yourself.`,
  high: () => `${e('info')} Your role is above mine, so I couldn't change your nickname. Set it to your character's name yourself.`,
  failed: () => `${e('info')} I couldn't change your nickname. Set it to your character's name yourself.`,
};
const NICK_LOG = {
  set: 'set to their character\'s name', owner: 'not changed (server owner)', high: 'not changed (their role is above mine)', failed: 'could not be changed',
};

/** "You're verified" with where to go next (the layout's channels, when it's built) */
function doneCard(i, name, roleId, nick) {
  const guild = i.guild;
  const next = [
    channelLink('roleRequest', guild) ? `${e('star')} Ask for your roles in ${channelLink('roleRequest', guild)}` : null,
    channelLink('applications', guild) ? `${e('flag')} Want to run a gang? Apply in ${channelLink('applications', guild)}` : null,
    channelLink('genChat', guild) ? `${e('chat')} Say hi in ${channelLink('genChat', guild)}` : null,
    channelLink('support', guild) ? `${e('ticket')} Need faction staff? Open a ticket in ${channelLink('support', guild)}` : null,
  ].filter(Boolean);
  const card = new Card(theme().ok).section([
    `## ${e('check')} You're verified!`,
    `Welcome to the faction scene, **${clean(name)}** ${e('sparkle')} You now have <@&${roleId}>.`,
    nick ? NICK_NOTES[nick](name) : null,
  ], { thumbnail: avatar(i.user) });
  if (next.length) card.sep().text(['### What\'s next', ...next]);
  return card;
}

async function submit(i, client) {
  const v = V();
  if (!v.roleId || !i.guild.roles.cache.has(v.roleId)) return notSetUp(i);
  const p = stillPassed(i.user.id);
  if (!p) return answer(i, notice('warn', 'Check expired', 'Press **Verify** on the panel and click the icon again.'));
  const name = (field(i, 'name') ?? '').replace(/\s+/g, ' ').trim();
  if (name.length < 3 || !NAME_RE.test(name)) {
    return answer(i, notice('error', 'Check the name', 'Type your character\'s first and last name (letters, spaces, \' . and - only).')
      .buttons(btn('fverify:name', 'Type it again', { style: ButtonStyle.Danger, emoji: 'pencil' })));
  }
  const fivem = field(i, 'fivem');
  const member = i.member;
  await (fromEphemeral(i) ? i.deferUpdate() : i.deferReply({ flags: MessageFlags.Ephemeral }));
  try {
    await member.roles.add(v.roleId, `Faction verification: ${name}`);
  } catch {
    flog('faction_verify', logCard('faction_verify', 'Verification Error', 'warning')
      .text(`${e('staff')} ${userLine(i.user)} verified as **${clean(name)}**, but I couldn't give them <@&${v.roleId}>. Move my role above it.`));
    return i.editReply(v2(notice('error', 'Couldn\'t give you the role', 'Please tell faction staff: my role has to be above the verified role.')));
  }
  passed.delete(i.user.id);
  let nick = null;
  if (v.nickname) {
    if (i.guild.ownerId === i.user.id) nick = 'owner';
    else if (member.manageable === false) nick = 'high';
    else nick = await member.setNickname(name, 'Faction verification').then(() => 'set', () => 'failed');
  }
  v.verified += 1;
  save();
  check.refresh(client);
  await i.editReply(v2(doneCard(i, name, v.roleId, nick)));
  flog('faction_verify', logCard('faction_verify', 'Member Verified', 'shieldcheck').section([
    `${e('staff')} ${userLine(i.user)}`,
    `${e('id')} **Character:** ${clean(name)}${fivem ? ` • **FiveM:** ${clean(fivem)}` : ''}`,
    `${e('shield')} **The check:** ${p.solveMs != null ? `right in ${secs(p.solveMs)}` : 'passed'}${p.wrong ? ` after ${p.wrong} wrong answer${p.wrong === 1 ? '' : 's'}` : ''}`,
    `${e('calendar')} **Account age:** ${dur(Date.now() - i.user.createdTimestamp)} • **joined** ${member.joinedAt ? ts(member.joinedAt) : '?'} • verified #${v.verified}`,
    nick ? `${e('pencil')} **Nickname:** ${NICK_LOG[nick]}` : null,
  ], { thumbnail: avatar(i.user) }));
  return null;
}

export const onComponent = {
  fverify: (i, client, args) => {
    const [what] = args;
    if (what === 'form' || what === 'submit') return submit(i, client); // 'submit': a form opened before this version
    const v = V();
    if (!v.roleId || !i.guild?.roles?.cache?.has(v.roleId)) return notSetUp(i);
    const verified = i.member?.roles?.cache?.has(v.roleId);
    // passed the check but closed the form: Verify (or an icon) opens it again
    if (!verified && (what === 'name' || what === 'start' || what === 'pick') && stillPassed(i.user.id)) return i.showModal(nameForm());
    if (what === 'name') return answer(i, notice('warn', 'Check expired', 'Press **Verify** on the panel and click the icon again.'));
    return check.onComponent.fverify(i, client, args);
  },
};
