// A rough "how suspicious is this account" score from the signals Discord gives us.
const { UserFlags } = require('discord.js');

const DAY = 86_400_000;

function assess(user, rec = {}, { flags, secondsToVerify } = {}) {
  let score = 0;
  const reasons = [];
  const add = (points, why) => { score += points; reasons.push(why); };

  const age = Date.now() - user.createdTimestamp;
  if (age < DAY) add(4, 'Account is less than a day old');
  else if (age < 7 * DAY) add(3, 'Account is less than a week old');
  else if (age < 30 * DAY) add(1, 'Account is less than a month old');

  if (!user.avatar) add(2, 'No profile picture');
  if (/\d{4,}$/.test(user.username)) add(1, 'Username ends in a long number');
  if ((rec?.joins?.length ?? 0) > 2) add(1, `Has joined ${rec.joins.length} times`);
  if (rec?.captchaFails) add(Math.min(rec.captchaFails, 3), `Failed the captcha ${rec.captchaFails} time(s)`);
  if (secondsToVerify !== undefined && secondsToVerify < 5) add(1, 'Verified within 5 seconds of joining');

  const f = flags ?? user.flags;
  if (f?.has?.(UserFlags.Spammer)) add(5, 'Discord has flagged this account as a likely spammer');
  if (f?.has?.(UserFlags.Quarantined)) add(5, 'Discord has quarantined this account');

  const level = score >= 5
    ? { label: '🔴 High', color: 'red' }
    : score >= 2
      ? { label: '🟠 Medium', color: 'orange' }
      : { label: '🟢 Low', color: 'green' };
  return { score, reasons, ...level };
}

function riskField(risk) {
  return {
    name: '⚠️ Risk',
    value: `**${risk.label}** (score ${risk.score})${risk.reasons.length ? `\n${risk.reasons.map((r) => `• ${r}`).join('\n')}` : '\nNothing suspicious'}`,
  };
}

module.exports = { assess, riskField };
