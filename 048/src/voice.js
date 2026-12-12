// Voice activity: joins, leaves (with how long they stayed), moves, mutes, deafens, streams, cameras.
// Server mutes/deafens and staff moves/disconnects come from audit.js with who did it.
const { Events } = require('discord.js');
const { log } = require('./logger');
const { duration } = require('./util');

const sessions = new Map(); // guildId:userId -> joined timestamp

function register(client) {
  client.on(Events.VoiceStateUpdate, async (before, after) => {
    const member = after.member ?? before.member;
    if (!member || member.user.bot) return;
    const guild = after.guild;
    const key = `${guild.id}:${member.id}`;

    if (before.channelId !== after.channelId) {
      if (!before.channelId) {
        sessions.set(key, Date.now());
        await log(guild, 'voice', {
          icon: 'voice_join', title: 'Joined voice', color: 'green', user: member.user,
          description: `${member} joined ${after.channel}`,
          fields: [{ icon: 'people', name: 'In channel', value: `${after.channel.members.size}`, inline: true }],
        });
      } else if (!after.channelId) {
        const joined = sessions.get(key);
        sessions.delete(key);
        await log(guild, 'voice', {
          icon: 'voice_leave', title: 'Left voice', color: 'red', user: member.user,
          description: `${member} left ${before.channel}`,
          fields: [joined && { icon: 'clock', name: 'Stayed for', value: duration(Date.now() - joined), inline: true }],
        });
      } else {
        await log(guild, 'voice', {
          icon: 'voice_move', title: 'Switched voice channel', color: 'blue', user: member.user,
          description: `${member}: ${before.channel} → ${after.channel}`,
        });
      }
      return;
    }

    const changes = [];
    if (before.selfMute !== after.selfMute && before.selfDeaf === after.selfDeaf) {
      changes.push(after.selfMute ? 'Muted their mic' : 'Unmuted their mic');
    }
    if (before.selfDeaf !== after.selfDeaf) changes.push(after.selfDeaf ? 'Deafened' : 'Undeafened');
    if (before.streaming !== after.streaming) changes.push(after.streaming ? 'Started streaming' : 'Stopped streaming');
    if (before.selfVideo !== after.selfVideo) changes.push(after.selfVideo ? 'Turned camera on' : 'Turned camera off');
    if (!changes.length) return;

    const icon = before.streaming !== after.streaming ? 'stream'
      : before.selfVideo !== after.selfVideo ? 'camera'
        : before.selfDeaf !== after.selfDeaf ? 'deafen' : 'mic';
    await log(guild, 'voice', {
      icon, title: changes.join(' · '), color: 'grey', user: member.user,
      description: `${member} in ${after.channel}`,
    });
  });
}

module.exports = { register };
