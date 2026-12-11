'use strict';

/**
 * discord/inv_command.js — the /inv slash command (self-contained).
 *
 *   /inv [session:]   show what is in the bot's inventory and in which slot.
 *                     Posted to the /setguiinfochannel channel when one is
 *                     set, otherwise replied in the current channel.
 *
 * TO REMOVE /inv: delete this file, then in control.js delete every line
 * marked `// [inv-command]` plus the 3-line `case 'inv'` block it starts.
 */

const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { inventoryDump } = require('../automation/actions/inv_click');

const clean = (s) => String(s ?? '').replace(/§./g, '').trim();

function buildInvCommand(sessionOpt) {
  return new SlashCommandBuilder()
    .setName('inv')
    .setDescription('Show the bot\'s inventory items and their slots (sent to the GUI-info channel if set)')
    .addStringOption((o) => sessionOpt(o, false));
}

function buildInvEmbed(sessionId, state) {
  const dump = inventoryDump(state);
  const fmt = (it) => `\`${String(it.slot).padStart(2)}\` ${clean(it.label)}${it.count > 1 ? ` x${it.count}` : ''}${it.held ? ' ✋' : ''}`;
  const hotbar = dump.items.filter((it) => it.slot < 9).map(fmt);
  const main = dump.items.filter((it) => it.slot >= 9).map(fmt);
  const embed = new EmbedBuilder()
    .setTitle(`🎒 Inventory — ${sessionId}`)
    .setColor(0x2ecc71)
    .setTimestamp();
  if (!dump.items.length) {
    embed.setDescription(dump.totalSlots ? 'Inventory is empty.' : 'Inventory not loaded yet — is the bot connected to a server?');
    return embed;
  }
  embed.addFields(
    { name: 'Hotbar (0-8)', value: (hotbar.join('\n') || '(empty)').slice(0, 1024) },
    { name: 'Inventory (9-35)', value: (main.join('\n') || '(empty)').slice(0, 1024) },
  );
  embed.setFooter({ text: `✋ = held (slot ${dump.heldSlot}) · use an item: /guiclick action:inv slot:<n> · macro: invclick <n>` });
  return embed;
}

/**
 * @param {object} p
 * @param {import('discord.js').ChatInputCommandInteraction} p.interaction
 * @param {object} p.bot
 * @param {string} p.sessionId
 * @param {string|undefined} p.guiInfoChannelId  channel set by /setguiinfochannel
 * @param {Function} p.safeReply
 */
async function handleInv({ interaction, bot, sessionId, guiInfoChannelId, safeReply }) {
  const embed = buildInvEmbed(sessionId, bot.state);
  if (guiInfoChannelId && guiInfoChannelId !== interaction.channelId) {
    try {
      const ch = interaction.client.channels.cache.get(guiInfoChannelId) || await interaction.client.channels.fetch(guiInfoChannelId);
      await ch.send({ embeds: [embed] });
      await safeReply({ content: `🎒 **${sessionId}**: inventory sent to <#${guiInfoChannelId}>.`, ephemeral: true });
      return;
    } catch {
      // GUI-info channel unreachable — fall back to replying here.
    }
  }
  await safeReply({ embeds: [embed] });
}

module.exports = { buildInvCommand, buildInvEmbed, handleInv };
