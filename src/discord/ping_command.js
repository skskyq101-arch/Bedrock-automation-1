'use strict';

/**
 * discord/ping_command.js — /ping address: [port:]
 *
 * "Why can't my bot join X?" in one command. Checks, FROM THE MACHINE THE BOT
 * RUNS ON: DNS, bedrock-protocol's native RakNet ping, and a plain-UDP ping
 * (a different socket path). The combination tells you whether the server is
 * down / blocking you, or only the native RakNet stack is the problem.
 */

const dns = require('dns').promises;
const { SlashCommandBuilder } = require('discord.js');
const bedrock = require('bedrock-protocol');
const resolver = require('../protocol/version_resolver');

function buildPingCommand() {
  return new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Check if a Bedrock server answers from the bot\'s machine (diagnose join problems)')
    .addStringOption((o) => o.setName('address').setDescription('Server address, e.g. play.example.com').setRequired(true))
    .addIntegerOption((o) => o.setName('port').setDescription('Port (default 19132)').setRequired(false).setMinValue(1).setMaxValue(65535));
}

async function timed(fn) {
  const t0 = Date.now();
  try { return { ok: true, value: await fn(), ms: Date.now() - t0 }; } catch (e) { return { ok: false, error: e?.message || String(e), ms: Date.now() - t0 }; }
}

const fmt = (ad) => `${ad.version || '?'} (protocol ${ad.protocol || '?'}) · ${ad.playersOnline ?? '?'}/${ad.playersMax ?? '?'} players${ad.motd ? ` · "${String(ad.motd).slice(0, 40)}"` : ''}`;

/** Pure diagnosis → text. Exported for tests. */
function diagnose({ native, udp }) {
  if (native.ok && udp) return '✅ The server answers. If `/join` still fails the problem is login/version, not reachability — send me that error.';
  if (!native.ok && udp) return '🟡 Native RakNet gets no answer but plain UDP does. The bot will automatically use the pure-JS RakNet backend for this server — just `/join` again.';
  if (native.ok && !udp) return '✅ Native RakNet works (plain-UDP check was inconclusive). Try `/join`.';
  return '❌ **No answer at all** from this machine. The server is offline, the port is wrong, or the server/its host blocks this machine\'s IP (common for cloud hosts like Render). Join the same address from Minecraft on your phone: if that works, run the bot from your own PC/home network to compare.';
}

async function handlePing({ interaction, safeReply }) {
  const address = interaction.options.getString('address', true).trim();
  const port = interaction.options.getInteger('port') ?? 19132;
  await interaction.deferReply();

  const lookup = await timed(() => dns.lookup(address, { family: 4 }));
  if (!lookup.ok) { await safeReply(`❌ DNS lookup for \`${address}\` failed: ${lookup.error}`); return; }
  const ip = lookup.value.address;

  const [native, udp] = await Promise.all([
    timed(() => bedrock.ping({ host: ip, port, timeout: 3000, transport: 'raknet' })),
    resolver.udpPingRetry(ip, port, { attempts: 2, timeout: 3000 }),
  ]);

  const lines = [
    `**/ping ${address}:${port}** (from the bot's machine)`,
    `DNS → \`${ip}\``,
    `Native RakNet: ${native.ok ? `✅ ${fmt(native.value)} · ${native.ms}ms` : `❌ ${native.error}`}`,
    `Plain UDP: ${udp ? `✅ ${fmt(udp)} · ${udp.latencyMs}ms` : '❌ no answer'}`,
    '',
    diagnose({ native, udp }),
  ];
  await safeReply(lines.join('\n'));
}

module.exports = { buildPingCommand, handlePing, diagnose };
