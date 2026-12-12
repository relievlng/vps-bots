// Per-server settings and member history, saved to data/guilds.json so they survive restarts.
const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, '..', 'data', 'guilds.json');

let data = {};
try {
  data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
} catch {
  data = {};
}

let timer = null;

function save() {
  clearTimeout(timer);
  timer = null;
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(data, null, 2));
  fs.renameSync(`${FILE}.tmp`, FILE);
}

// Member history changes often, so batch those writes.
function scheduleSave() {
  if (!timer) timer = setTimeout(save, 2000);
}
process.on('exit', () => { if (timer) save(); });

function get(guildId) {
  return data[guildId] ?? {};
}

function set(guildId, patch) {
  data[guildId] = { ...get(guildId), ...patch };
  save();
  return data[guildId];
}

function peekMember(guildId, userId) {
  return data[guildId]?.members?.[userId] ?? null;
}

function updateMember(guildId, userId, fn) {
  const guild = (data[guildId] ??= {});
  guild.members ??= {};
  const rec = (guild.members[userId] ??= { joins: [], leaves: 0, names: [], captchaFails: 0 });
  fn(rec);
  scheduleSave();
  return rec;
}

// Adds the user's current name to their history if it changed.
function recordName(rec, user) {
  const name = user.globalName && user.globalName !== user.username
    ? `${user.username} (${user.globalName})`
    : user.username;
  rec.names ??= [];
  if (rec.names.at(-1)?.name !== name) rec.names.push({ name, at: Date.now() });
  rec.names = rec.names.slice(-15);
}

module.exports = { get, set, peekMember, updateMember, recordName };
