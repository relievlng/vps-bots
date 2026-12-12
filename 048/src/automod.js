// AutoMod hits, with the blocked message and the keyword it matched.
const { Events, AutoModerationRuleTriggerType, AutoModerationActionType } = require('discord.js');
const { log } = require('./logger');
const { humanize, truncate } = require('./util');

const recent = new Set();

function register(client) {
  client.on(Events.AutoModerationActionExecution, async (execution) => {
    // One AutoMod hit fires once per action (block, alert, timeout); only log it once.
    const key = `${execution.ruleId}:${execution.userId}:${execution.content}`;
    if (recent.has(key)) return;
    recent.add(key);
    setTimeout(() => recent.delete(key), 5000);

    const { guild } = execution;
    const user = await client.users.fetch(execution.userId).catch(() => null);
    const rule = execution.autoModerationRule
      ?? (await guild.autoModerationRules.fetch(execution.ruleId).catch(() => null));

    await log(guild, 'moderation', {
      icon: 'automod',
      title: 'AutoMod blocked something',
      color: 'orange',
      user: user ?? undefined,
      description: execution.content ? `>>> ${truncate(execution.content, 1500)}` : undefined,
      fields: [
        { icon: 'logs', name: 'Rule', value: rule?.name ?? `\`${execution.ruleId}\``, inline: true },
        { icon: 'info', name: 'Trigger', value: humanize(AutoModerationRuleTriggerType[execution.ruleTriggerType] ?? execution.ruleTriggerType), inline: true },
        { icon: 'mod', name: 'Action', value: humanize(AutoModerationActionType[execution.action.type] ?? execution.action.type), inline: true },
        execution.channelId && { icon: 'channel', name: 'Channel', value: `<#${execution.channelId}>`, inline: true },
        execution.matchedKeyword && { icon: 'warning', name: 'Matched keyword', value: `\`${execution.matchedKeyword}\``, inline: true },
        execution.matchedContent && { icon: 'warning', name: 'Matched text', value: `\`${truncate(execution.matchedContent, 200)}\``, inline: true },
      ],
    });
  });
}

module.exports = { register };
