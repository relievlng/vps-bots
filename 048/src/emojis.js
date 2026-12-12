// Custom emojis: uploads assets/emojis/*.png as application emojis (they work in every server
// the bot is in, and don't use your server's emoji slots). Falls back to normal emojis if not.
// To change an icon: edit tools/make-emojis.ps1, re-run it, delete the old emoji in the
// Developer Portal (your app → Emojis), then restart the bot.
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, '..', 'assets', 'emojis');
const PREFIX = 'lg_';

const FALLBACK = {
  join: '📥', leave: '📤', verified: '✅', failed: '❌', shield: '🛡️', member: '👤', roles: '🎭',
  nickname: '✏️', avatar: '🖼️', message: '💬', edit: '📝', delete: '🗑️', purge: '🧹', ghost: '👻',
  ban: '🔨', unban: '🔓', kick: '👢', timeout: '⏳', automod: '🤖', mod: '🛡️', voice_join: '🔊',
  voice_leave: '🔇', voice_move: '🔀', mic: '🎙️', deafen: '🎧', stream: '📺', camera: '📷',
  server: '⚙️', channel: '#️⃣', invite: '🔗', emoji: '😀', webhook: '🌐', thread: '🧵', event: '📅',
  boost: '💎', warning: '⚠️', info: 'ℹ️', id: '🆔', calendar: '📅', clock: '🕒', history: '📜',
  key: '🔑', link: '🔗', badge: '🏅', bot: '🤖', lock: '🔒', pin: '📌', attach: '📎', people: '👥',
  logs: '📋',
};

const loaded = new Map(); // icon name -> ApplicationEmoji

async function sync(client) {
  let files;
  try {
    files = fs.readdirSync(DIR).filter((f) => f.endsWith('.png'));
  } catch {
    console.warn('[emojis] assets/emojis not found — using normal emojis.');
    return;
  }

  try {
    const existing = await client.application.emojis.fetch();
    let created = 0;
    for (const file of files) {
      const icon = path.basename(file, '.png');
      const name = PREFIX + icon;
      let emoji = existing.find((e) => e.name === name);
      if (!emoji) {
        emoji = await client.application.emojis.create({ attachment: path.join(DIR, file), name });
        created++;
      }
      loaded.set(icon, emoji);
    }
    console.log(`[emojis] ${loaded.size} custom emojis ready (${created} uploaded).`);
  } catch (err) {
    console.warn(`[emojis] couldn't sync custom emojis (${err.message}) — using normal emojis.`);
  }
}

// Emoji as message text.
function e(icon) {
  const emoji = loaded.get(icon);
  return emoji ? `<:${emoji.name}:${emoji.id}>` : (FALLBACK[icon] ?? '');
}

// Emoji for a button's setEmoji().
function button(icon) {
  const emoji = loaded.get(icon);
  return emoji ? { id: emoji.id, name: emoji.name } : { name: FALLBACK[icon] ?? '▫️' };
}

module.exports = { sync, e, button };
