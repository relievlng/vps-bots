// The faction bot's info cards, posted by the server layout (src/faction/layout.js) and kept up to date: the welcome
// card (getting started, gangs, help), the rules card (buttons to the faction rules page and the server rules page),
// the gang tiers (how many members each tier allows) and the strike system.
import { config } from '../config.js';
import { e } from '../emojis.js';
import { factionRulesPage, rulesPage } from '../rules.js';
import { Card, linkBtn } from '../ui.js';
import { clean } from '../util.js';
import { channelLink, F, levels } from './common.js';

const link = (key, guild) => channelLink(key, guild);

/** 📋︱rules: the faction rules are on their own page (src/rules.js FACTION_RULES_PAGE, or /setup rules faction_page:) */
export function rulesCard(guild = null) {
  const card = new Card().banner();
  card.title('Faction Rules', 'file', 'Read them before you verify, and before any beef or robbery');
  card.sep();
  card.text([
    `> ${e('flag')} Every faction rule is on one page: interactions and beef, sliding, robberies and CK, the crutch rule, green zones, police and EMS, allies, POV clips and cheating.`,
    `> ${e('warning')} Not knowing a rule won't excuse breaking it. Ask faction staff in ${link('support', guild) ?? 'faction support'} if one isn't clear.`,
  ]);
  card.buttons(linkBtn(factionRulesPage(), 'Read the faction rules', 'file'), linkBtn(rulesPage(), 'Server rules', 'globe'));
  return card;
}

export function welcomeCard(guild = null) {
  const card = new Card().banner();
  card.title(`Welcome to ${config.brand} Factions`, 'flag', 'The home of every gang in the city');
  card.sep();
  card.text([
    '### Getting started',
    `**1.** Read the rules${link('rules', guild) ? ` in ${link('rules', guild)}` : ''}`,
    `**2.** Verify${link('verify', guild) ? ` in ${link('verify', guild)}` : ''}: click the icon it asks for, then type your character's name`,
    `**3.** Ask for your roles${link('roleRequest', guild) ? ` in ${link('roleRequest', guild)}` : ''}`,
  ]);
  card.text([
    '### Gangs',
    `${e('flag')} Want to run a gang? Apply${link('applications', guild) ? ` in ${link('applications', guild)}` : ''}. Accepted gangs get their own role, their own channels and a voice channel.`,
    `${e('levelup')} Gangs move up tiers for more members${link('gangTiers', guild) ? `: see ${link('gangTiers', guild)}` : ''}.`,
    `${e('warning')} Strikes are posted in ${link('strikes', guild) ?? 'the strikes channel'}${link('strikesSystem', guild) ? `. How they work: ${link('strikesSystem', guild)}` : ''}.`,
    `${e('users')} In a gang? \`/gang\` shows your roster, your strikes and every gang.`,
  ]);
  card.text([
    '### Need help?',
    `${e('ticket')} Open a ticket in ${link('support', guild) ?? 'faction support'}: player and gang reports, strike appeals and questions.`,
  ]);
  return card;
}

export function tiersCard() {
  const tiers = levels();
  const card = new Card().title('Gang Tiers', 'levelup', 'How many members a gang can have');
  card.sep();
  card.text(tiers.map((t, n) => `**${clean(t.name)}** ${e('arrow')} up to **${t.cap}** members${n === 0 ? ' • every new gang starts here' : ''}`));
  card.text([
    `${e('levelup')} Faction staff move a gang up a tier for good RP and activity, and down for strikes or inactivity.`,
    `${e('users')} A full gang can't add anyone until it moves up a tier or someone leaves.`,
  ]);
  return card;
}

export function strikesInfoCard() {
  const f = F();
  const card = new Card().title('Strike System', 'warning', `At ${f.strikeLimit} strikes faction staff decide what happens to a gang`);
  card.sep();
  card.text([
    `${e('warning')} Faction staff give a gang a strike for breaking the faction rules. It's posted in ${link('strikes') ?? 'the strikes channel'} and in the gang's own Strike post.`,
    `${e('stop')} At **${f.strikeLimit}** active strikes a gang is at the limit: it can be moved down a tier or disbanded.`,
    f.strikeDays ? `${e('clock')} A strike counts for **${f.strikeDays} days**, then it expires.` : `${e('clock')} Strikes don't expire, but faction staff can take one back.`,
    `${e('scale')} Think a strike is wrong? Open a **Strike appeal** in ${link('support') ?? 'faction support'}.`,
    `${e('users')} See any gang's strikes with \`/gang\` → **Strikes**.`,
  ]);
  return card;
}
