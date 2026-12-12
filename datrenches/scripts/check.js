// Quick self-test without logging in: loads every module, validates all slash commands for the three
// bots and builds the main Components V2 panels. Run with:  npm run check   (full suite: npm test)
const { factionModules, mainModules, staffModules } = await import('../src/modules.js');

const json = (mods) => mods.flatMap((m) => m.commands ?? []).map((c) => c.toJSON());
const mainCmds = json(mainModules).map((c) => c.name);
const staffCmds = json(staffModules).map((c) => c.name);
const factionCmds = json(factionModules).map((c) => c.name);
for (const name of ['logs', 'fivem']) {
  if (mainCmds.includes(name)) throw new Error(`The main bot must not have /${name}`);
  if (!staffCmds.includes(name)) throw new Error(`The staff bot is missing /${name}`);
}
for (const name of ['gang', 'faction', 'help']) {
  if (!factionCmds.includes(name)) throw new Error(`The faction bot is missing /${name}`);
}
for (const list of [mainCmds, staffCmds, factionCmds]) {
  const dupes = list.filter((n, i) => list.indexOf(n) !== i);
  if (dupes.length) throw new Error(`Duplicate commands: ${dupes.join(', ')}`);
}

// Discord's limits: 25 options / subcommands / choices each, and every name + description + choice of one
// command together under 8000 characters
let biggest = { name: '', size: 0 };
for (const cmd of [...json(mainModules), ...json(staffModules), ...json(factionModules)]) {
  const walk = (o) => (o.name?.length ?? 0) + (o.description?.length ?? 0)
    + (o.choices ?? []).reduce((n, ch) => n + ch.name.length + String(ch.value).length, 0)
    + (o.options ?? []).reduce((n, x) => n + walk(x), 0);
  const size = walk(cmd);
  if (size > 8000) throw new Error(`/${cmd.name} is too big for Discord (${size} characters)`);
  if (size > biggest.size) biggest = { name: cmd.name, size };
  const count = (o) => {
    if ((o.options ?? []).length > 25 || (o.choices ?? []).length > 25) throw new Error(`/${cmd.name}: more than 25 options or choices in ${o.name}`);
    (o.options ?? []).forEach(count);
  };
  count(cmd);
}

// every /help menu builds for an admin (everything) and for a member (only what they can use)
const { PermissionsBitField } = await import('discord.js');
const { helpCard } = await import('../src/help.js');
for (const perms of [new PermissionsBitField(PermissionsBitField.All), new PermissionsBitField(0n)]) {
  for (const mods of [mainModules, staffModules, factionModules]) {
    JSON.stringify(helpCard({ data: json(mods), perms, guild: null, sections: [], title: 'Help', about: 'test' }).build().toJSON());
  }
}

const { panel: honeypotPanel } = await import('../src/honeypot.js');
const { panel: verifyPanel } = await import('../src/verification.js');
const { statusCard } = await import('../src/status.js');
const { rulesCards } = await import('../src/rules.js');
const { logCard, LOG_TYPES, setupPanel } = await import('../src/logs.js');
const { liveCard } = await import('../src/live.js');
const { devTicketPanel, ticketPanel } = await import('../src/tickets.js');
const { staffAppsPanel } = await import('../src/staffApps.js');
const { withEmojiSet } = await import('../src/emojis.js');
const { applyPanel, supportPanel } = await import('../src/faction/tickets.js');
const { verifyPanel: factionVerifyPanel } = await import('../src/faction/verify.js');
const { strikesInfoCard, tiersCard, welcomeCard } = await import('../src/faction/cards.js');
const { staffCard } = await import('../src/faction/gangs.js');
const { blocksPanel } = await import('../src/faction/blocks.js');

const fakeGuild = { channels: { cache: new Map() } };
const cards = [
  honeypotPanel(), verifyPanel(), statusCard(), ...rulesCards(), setupPanel(fakeGuild), setupPanel(fakeGuild, { pick: 'fivem_deaths' }),
  ...(process.env.FIVEM_JOIN_CODE ? [liveCard({ roleId: '1', note: 'test' })] : []),
  ticketPanel(), devTicketPanel(), staffAppsPanel(),
  ...Object.keys(LOG_TYPES).map((t) => logCard(t, 'Test', null).text('hello').footer('footer')),
  // the faction bot's red panels, the server layout's info cards (the live blocks map too) and the /faction staff panel
  ...withEmojiSet('faction', () => [applyPanel(), supportPanel(), factionVerifyPanel(), welcomeCard(), tiersCard(), strikesInfoCard(), blocksPanel(), staffCard(null)]),
];
for (const card of cards) JSON.stringify(card.build().toJSON());

console.log(`OK — main bot: ${mainCmds.length} commands, staff bot: ${staffCmds.length} commands (${staffCmds.join(', ')}), faction bot: ${factionCmds.length} commands (${factionCmds.join(', ')}), ${cards.length} Components V2 cards built. Biggest command: /${biggest.name} (${biggest.size} characters).`);
