// Invite tracking: works out which invite a new member used by comparing use counts.
// Needs the Manage Server permission to read invites.
const { Events } = require('discord.js');

const cache = new Map(); // guildId -> { invites: Map<code, snapshot>, vanityUses }

const snap = (i) => ({
  code: i.code,
  uses: i.uses ?? 0,
  maxUses: i.maxUses ?? 0,
  inviterId: i.inviterId ?? i.inviter?.id ?? null,
  channelId: i.channelId ?? null,
});

async function cacheGuild(guild) {
  try {
    const invites = await guild.invites.fetch();
    let vanityUses = null;
    if (guild.vanityURLCode) vanityUses = (await guild.fetchVanityData().catch(() => null))?.uses ?? null;
    cache.set(guild.id, { invites: new Map(invites.map((i) => [i.code, snap(i)])), vanityUses });
    return true;
  } catch {
    cache.delete(guild.id);
    return false;
  }
}

async function findUsedInvite(guild) {
  const prev = cache.get(guild.id);
  let current;
  try {
    current = await guild.invites.fetch();
  } catch {
    return { error: 'I need the Manage Server permission' };
  }

  let used = null;
  if (prev) {
    for (const inv of current.values()) {
      const old = prev.invites.get(inv.code);
      if ((inv.uses ?? 0) > (old?.uses ?? 0)) {
        used = snap(inv);
        break;
      }
    }
    // A single-use (or nearly used-up) invite disappears the moment it's used.
    if (!used) {
      for (const [code, old] of prev.invites) {
        if (!current.has(code) && old.maxUses && old.uses + 1 >= old.maxUses) {
          used = { ...old, uses: old.uses + 1 };
          break;
        }
      }
    }
  }

  let vanityUses = prev?.vanityUses ?? null;
  if (guild.vanityURLCode) {
    const vanity = await guild.fetchVanityData().catch(() => null);
    if (!used && vanity && vanityUses !== null && vanity.uses > vanityUses) {
      used = { code: guild.vanityURLCode, vanity: true, uses: vanity.uses };
    }
    vanityUses = vanity?.uses ?? vanityUses;
  }

  cache.set(guild.id, { invites: new Map(current.map((i) => [i.code, snap(i)])), vanityUses });
  return used;
}

function describe(inv) {
  if (inv === undefined) return 'Not tracked (joined before the bot was here)';
  if (!inv) return "Couldn't tell";
  if (inv.error) return `Unknown (${inv.error})`;
  if (inv.vanity) return `Vanity link discord.gg/${inv.code} (${inv.uses} uses)`;
  return `discord.gg/${inv.code}${inv.inviterId ? ` by <@${inv.inviterId}>` : ''} — ${inv.uses}${inv.maxUses ? `/${inv.maxUses}` : ''} uses`;
}

function register(client) {
  client.on(Events.InviteCreate, (invite) => {
    cache.get(invite.guild?.id)?.invites.set(invite.code, snap(invite));
  });
  // Keep deleted invites around briefly so a single-use invite can still be matched to the join.
  client.on(Events.InviteDelete, (invite) => {
    setTimeout(() => cache.get(invite.guild?.id)?.invites.delete(invite.code), 15_000);
  });
}

module.exports = { cacheGuild, findUsedInvite, describe, register };
