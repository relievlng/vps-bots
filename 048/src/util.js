// Small formatting helpers shared across the bot.

const ts = (ms, style = 'f') => `<t:${Math.floor(ms / 1000)}:${style}>`;
const tsBoth = (ms) => `${ts(ms, 'f')} (${ts(ms, 'R')})`;

function duration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const y = Math.floor(s / 31_536_000);
  const d = Math.floor((s % 31_536_000) / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const parts = [];
  if (y) parts.push(`${y}y`);
  if (d) parts.push(`${d}d`);
  if (h && !y) parts.push(`${h}h`);
  if (m && !y && !d) parts.push(`${m}m`);
  if (!y && !d && !h) parts.push(`${s % 60}s`);
  return parts.join(' ');
}

const humanize = (s) => String(s)
  .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  .replace(/_/g, ' ')
  .replace(/^./, (c) => c.toUpperCase());

function truncate(text, max) {
  text = String(text);
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

module.exports = { ts, tsBoth, duration, humanize, truncate };
