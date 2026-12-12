// /help for both bots. It's built from the bot's own command list, so it never goes out of date, and it only
// shows what the person can use. The menu opens a category with every command (clickable) and what it does.
import { ApplicationCommandType, PermissionFlagsBits, StringSelectMenuBuilder } from 'discord.js';
import { e, eObj } from './emojis.js';
import { Card } from './ui.js';
import { trunc } from './util.js';

const SUB = 1;
const GROUP = 2;

/** Can someone with these permissions use the command? (Discord hides the ones they can't from them too) */
export function canUse(cmd, perms) {
  const need = cmd.default_member_permissions;
  if (need == null) return true;
  if (!perms?.has) return false;
  return need === '0' ? perms.has(PermissionFlagsBits.Administrator) : perms.has(BigInt(need));
}

/** A clickable command (</warn:123>) once Discord has given it an ID, otherwise `/warn` */
function mention(guild, path) {
  const id = guild?.commands?.cache?.find?.((c) => c.name === path.split(' ')[0])?.id;
  return id ? `</${path}:${id}>` : `\`/${path}\``;
}

/** One line per command, subcommand and grouped subcommand */
function linesFor(cmd, guild, notes = {}) {
  if (cmd.type === ApplicationCommandType.User) return [`${e('staff')} **Right-click a member → Apps → ${cmd.name}** — ${notes[cmd.name] ?? ''}`];
  if (cmd.type === ApplicationCommandType.Message) return [`${e('chat')} **Right-click a message → Apps → ${cmd.name}** — ${notes[cmd.name] ?? ''}`];
  const subs = (cmd.options ?? []).filter((o) => o.type === SUB || o.type === GROUP);
  if (!subs.length) return [`${mention(guild, cmd.name)} — ${cmd.description}`];
  return subs.flatMap((o) => (o.type === GROUP
    ? (o.options ?? []).map((s) => `${mention(guild, `${cmd.name} ${o.name} ${s.name}`)} — ${s.description}`)
    : [`${mention(guild, `${cmd.name} ${o.name}`)} — ${o.description}`]));
}

const chip = (cmd) => (cmd.type === ApplicationCommandType.User || cmd.type === ApplicationCommandType.Message ? `right-click → **${cmd.name}**` : `\`/${cmd.name}\``);

/**
 * data: the bot's commands (JSON), perms: the person's permissions, sections: [{ key, title, icon, about, commands, notes, tip }]
 * pick: a section key to open, or null for the overview
 */
export function helpCard({ data, perms, guild, sections, title, about, pick = null, footer = null }) {
  const byName = new Map(data.map((c) => [c.name, c]));
  const listed = new Set(sections.flatMap((s) => s.commands));
  const others = data.filter((c) => !listed.has(c.name) && c.name !== 'help').map((c) => c.name);
  const all = others.length ? [...sections, { key: 'other', title: 'Other', icon: 'sparkle', about: 'Everything else', commands: others }] : sections;
  const usable = all
    .map((s) => ({ ...s, cmds: s.commands.map((n) => byName.get(n)).filter((c) => c && canUse(c, perms)) }))
    .filter((s) => s.cmds.length);
  const open = pick ? usable.find((s) => s.key === pick) : null;

  const card = new Card(); // purple, or red on the faction bot
  if (open) {
    card.title(open.title, open.icon, open.about).sep().text(open.cmds.flatMap((c) => linesFor(c, guild, open.notes)));
    if (open.tip) card.text(`-# ${open.tip}`);
  } else {
    card.title(title, 'sparkle', about).sep();
    card.text(usable.map((s) => `### ${e(s.icon)} ${s.title}\n${s.cmds.map(chip).join(' · ')}`));
    card.text('-# Pick a category below to see every command and what it does. Click a command to use it.');
  }
  card.select(new StringSelectMenuBuilder()
    .setCustomId('help:pick')
    .setPlaceholder('Pick a category…')
    .addOptions([
      { label: 'Overview', value: 'home', description: 'All categories', emoji: eObj('sparkle'), default: !open },
      ...usable.map((s) => ({ label: s.title, value: s.key, description: trunc(s.about, 100), emoji: eObj(s.icon), default: s.key === open?.key })),
    ]));
  if (footer) card.text(`-# ${footer}`);
  return card;
}
