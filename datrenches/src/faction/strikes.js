// Gang strikes (faction bot). Faction staff give a gang a strike in /faction (pick the gang → Give a strike).
// The strike card is posted in the strikes channel for everyone to see, and in the gang's own strikes channel
// (pinging the gang). At the strike limit (set in /faction → Setup, 3 by default) the card says so and the staff log
// gets an alert. Strikes can expire after a number of days (0 = never), and staff take one back in /faction too.
// Everyone sees a gang's strikes in /gang → Strikes.
import { save } from '../store.js';
import { e } from '../emojis.js';
import { logCard } from '../logs.js';
import { Card, Red, v2 } from '../ui.js';
import {
  clean, trunc, ts, userLine,
} from '../util.js';
import {
  activeStrikes, F, flog, gangChannelId, gangPost, strikeLive, tierLine,
} from './common.js';

/** The strike card (strikes channel + the gang's own strikes channel). ping: mention the gang (in their own channel). */
export function strikeCard(gang, s, { ping = false } = {}) {
  const removed = !!s.removed;
  const expired = !removed && !strikeLive(s);
  const count = activeStrikes(gang).length;
  const limit = F().strikeLimit;
  const state = removed ? ' (taken back)' : expired ? ' (expired)' : '';
  const card = new Card(removed || expired ? Red.pink : Red.blood)
    .title(`Strike #${s.n} • ${gang.name}${state}`, removed ? 'check' : 'warning', `${clean(gang.name)} has ${count}/${limit} active strikes`);
  card.text([
    `${e('file')} **Reason:** ${clean(s.reason)}`,
    s.evidence ? `${e('camera')} **Evidence:** ${clean(s.evidence)}` : null,
    `${e('staff')} **Given by** <@${s.by}> ${ts(s.at, 'f')}`,
  ]);
  if (removed) {
    card.text(`${e('check')} **Taken back** by <@${s.removed.by}> ${ts(s.removed.at, 'R')}${s.removed.reason ? `: ${clean(s.removed.reason)}` : ''}`);
  } else if (expired) {
    card.text(`${e('clock')} Expired: strikes count for ${F().strikeDays} days.`);
  } else if (count >= limit) {
    card.text(`${e('stop')} **${clean(gang.name)} has reached the strike limit (${count}/${limit}).** Faction staff will decide what happens next.`);
  } else {
    const left = limit - count;
    card.text(`-# ${e('info')} ${left} more strike${left === 1 ? '' : 's'} and ${clean(gang.name)} reaches the limit.${F().strikeDays ? ` Strikes count for ${F().strikeDays} days.` : ''}`);
  }
  if (ping && gang.roleId) card.text(`<@&${gang.roleId}>`);
  return card;
}

/** A gang's strikes, newest first (/gang → Strikes) */
export function strikesCard(gang) {
  const active = activeStrikes(gang).length;
  const card = new Card().title(`${gang.name}'s strikes`, 'warning', `${active}/${F().strikeLimit} active${F().strikeDays ? ` • strikes count for ${F().strikeDays} days` : ''}`);
  if (!gang.strikes?.length) return card.text(`${e('check')} No strikes. Keep it that way.`);
  return card.sep().text(gang.strikes.slice().reverse().map((s) => {
    const state = s.removed ? `${e('check')} taken back` : strikeLive(s) ? `${e('warning')} **active**` : `${e('clock')} expired`;
    return `**#${s.n}** ${state} • ${ts(s.at, 'D')} by <@${s.by}>\n> ${clean(trunc(s.reason, 200))}`;
  }));
}

/** Gives a gang a strike: posted in the strikes channel and their own, the leader gets a DM, the staff log gets it. */
export async function giveStrike(guild, gang, { reason, evidence = null, by, client = guild.client }) {
  gang.strikes ??= [];
  gang.strikeCounter = Math.max(gang.strikeCounter ?? 0, gang.strikes.length) + 1;
  const s = {
    n: gang.strikeCounter, reason, evidence, by: by.id, at: Date.now(), removed: null, channelId: null, messageId: null, postMessageId: null,
  };
  gang.strikes.push(s);
  save();
  const count = activeStrikes(gang).length;
  const limit = F().strikeLimit;
  const where = [];
  const channel = F().strikesChannelId ? await client.channels.fetch(F().strikesChannelId).catch(() => null) : null;
  const msg = await channel?.send?.(v2(strikeCard(gang, s))).catch(() => null);
  if (msg) {
    Object.assign(s, { channelId: channel.id, messageId: msg.id });
    where.push(`<#${channel.id}>`);
  }
  const post = await gangPost(client, gang, 'strike', { ...v2(strikeCard(gang, s, { ping: true })), allowedMentions: { roles: gang.roleId ? [gang.roleId] : [] } });
  if (post) {
    s.postMessageId = post.id;
    where.push(`their own <#${gangChannelId(gang, 'strike')}>`);
  }
  save();
  const leader = gang.leaderId ? await guild.members.fetch(gang.leaderId).catch(() => null) : null;
  await leader?.send?.(v2(strikeCard(gang, s))).catch(() => null);
  flog('faction_strikes', logCard('faction_strikes', `Strike #${s.n} Given • ${gang.name}`, 'warning').text([
    `${e('flag')} **Gang:** ${clean(gang.name)} • ${tierLine(gang)} • **${count}/${limit}** active strikes`,
    `${e('file')} **Reason:** ${clean(reason)}`,
    evidence ? `${e('camera')} **Evidence:** ${clean(evidence)}` : null,
    `${e('staff')} **By:** ${userLine(by)}`,
    msg ? `${e('link')} [Strike post](${msg.url})` : null,
  ]));
  if (count >= limit) {
    flog('faction_strikes', logCard('faction_strikes', `Strike Limit Reached • ${gang.name}`, 'stop').text([
      `${e('stop')} **${clean(gang.name)}** has **${count}/${limit}** active strikes.`,
      `${e('arrow')} Decide what happens in \`/faction\` (pick the gang): demote or disband it, or take a strike back.`,
    ]));
  }
  return { strike: s, count, limit, where };
}

/** Takes a strike back: both strike cards show it, the gang is told in their strikes channel. */
export async function removeStrike(guild, gang, n, { by, reason = null, client = guild.client }) {
  const s = (gang.strikes ?? []).find((x) => x.n === n);
  if (!s) return { error: `**${clean(gang.name)}** has no strike #${n}.` };
  if (s.removed) return { error: `Strike #${n} was already taken back by <@${s.removed.by}>.` };
  s.removed = { by: by.id, at: Date.now(), reason };
  save();
  if (s.channelId && s.messageId) {
    const channel = await client.channels.fetch(s.channelId).catch(() => null);
    await channel?.messages?.edit(s.messageId, v2(strikeCard(gang, s))).catch(() => null);
  }
  if (s.postMessageId && gangChannelId(gang, 'strike')) {
    const own = await client.channels.fetch(gangChannelId(gang, 'strike')).catch(() => null);
    await own?.messages?.edit(s.postMessageId, v2(strikeCard(gang, s, { ping: true }))).catch(() => null);
  }
  await gangPost(client, gang, 'strike', v2(new Card(Red.light).text(
    `${e('check')} Strike #${n} was taken back by <@${by.id}>${reason ? `: ${clean(reason)}` : ''}. ${clean(gang.name)} has ${activeStrikes(gang).length}/${F().strikeLimit} active strikes.`,
  )));
  flog('faction_strikes', logCard('faction_strikes', `Strike #${n} Taken Back • ${gang.name}`, 'check').text([
    `${e('file')} **The strike:** ${clean(trunc(s.reason, 300))} (given by <@${s.by}> ${ts(s.at, 'D')})`,
    `${e('staff')} **Taken back by:** ${userLine(by)}${reason ? `\n${e('pencil')} **Why:** ${clean(reason)}` : ''}`,
    `${e('flag')} **${clean(gang.name)}** has ${activeStrikes(gang).length}/${F().strikeLimit} active strikes now`,
  ]));
  return { strike: s };
}
