'use strict';

/**
 * discord/control.js — ONE Discord client controlling any number of
 * dynamically-created "sessions". Nothing about servers or channels lives
 * in an env var — it's all created and bound live from Discord:
 *
 *   /newsession id:<name> [account:<label>]   create a session, auto-binds
 *                                              the current channel to it
 *   /setchannel session:<id>                  (re)bind current channel
 *   /setlogschannel                           bind current channel for
 *                                              error reports (auth-cache
 *                                              failures, crashes, etc.)
 *   /sessions                                 list every session + channel
 *                                              + connection status
 *   /removesession session:<id>               stop + delete a session
 *   /join session:? address: port:?           connect a session
 *   /leave session:?                          disconnect, stay online
 *   /status session:?                         health/hunger/position/uptime
 *   /reconnect session:?                      force disconnect + reconnect
 *   /say session:? message:                   chat message or /command
 *
 * `session:` is optional on the last five — resolved from whichever
 * session the current channel is bound to when omitted. All commands
 * except /status and /sessions require the control role, when one is set.
 *
 * Model: 1 Microsoft account = 1 session = 1 server connection, at any given
 * time — the same as playing Bedrock normally, you can only be on one
 * server per account. Each session gets its own .auth_cache/<sessionId>/
 * folder so multiple sessions' logins never collide on disk. Switching a
 * session to a different server (/join) disconnects it from wherever it
 * currently is first — it's still one connection at a time, just able to
 * move between servers freely.
 */

const {
  Client, GatewayIntentBits, Events, REST, Routes,
  SlashCommandBuilder, EmbedBuilder, Options,
} = require('discord.js');
const sessionsStore = require('./sessions_store');
const { bus: logBus } = require('./log_bus');
const { isEmptySlot, itemName, itemDisplayName, stripColors } = require('../automation/actions/auto_sell');
const macroCmds = require('./macro_commands');
const pingCmd = require('./ping_command');
const invCmd = require('./inv_command'); // [inv-command]
const diagnostics = require('../diagnostics');

const FLUSH_MS        = 1500;
const MAX_CHUNK       = 1900;   // Discord hard limit is 2000; leave headroom
const MAX_BUFFER      = 300;    // cap mirrored-chat backlog per session
const MAX_FETCH_TRIES = 5;
const MAX_ERROR_BUFFER = 100;   // errors held in memory until a logs channel exists

const GATED_COMMANDS = new Set([
  'newsession', 'setchannel', 'setlogschannel', 'removesession',
  'join', 'leave', 'reconnect', 'say', 'setjoincommand', 'autojoin',
  'sellgui', 'setsellclicks', 'guiclick', 'setguiinfochannel', 'debug',
  // guiinfo is gated ONLY when its optional `action` (on/off toggle) is
  // used — see the special-case check right before its switch-case below.
  // With no action, it's a pure read-only dump, same as /status.
]);

// How long to wait after spawning before firing the auto-join command — long
// enough for the world/inventory to finish loading server-side so the
// command isn't sent while the player is still mid-teleport, short enough
// that it doesn't feel sluggish. Also doubles as the minimum gap between two
// auto-fires for the same session, so a flaky reconnect loop can't spam it.
const AUTO_JOIN_DELAY_MS = 5000;

function buildCommands() {
  const sessionOpt = (opt, required) =>
    opt.setName('session').setDescription("Which session (default: this channel's)").setRequired(!!required).setAutocomplete(true);

  return [
    new SlashCommandBuilder()
      .setName('newsession')
      .setDescription('Create a new session (Microsoft account slot) and bind this channel to it')
      .addStringOption((o) => o.setName('id').setDescription('Short name, e.g. bot1_donutsmp').setRequired(true))
      .addStringOption((o) => o.setName('account').setDescription('Optional label for which Microsoft account you plan to use').setRequired(false)),
    new SlashCommandBuilder()
      .setName('setchannel')
      .setDescription('Bind THIS channel to an existing session')
      .addStringOption((o) => sessionOpt(o, true)),
    new SlashCommandBuilder()
      .setName('setlogschannel')
      .setDescription('Bind THIS channel to receive error reports (auth failures, crashes, etc.)'),
    new SlashCommandBuilder()
      .setName('sessions')
      .setDescription('List every session, its channel, and its connection status'),
    new SlashCommandBuilder()
      .setName('removesession')
      .setDescription('Stop and delete a session')
      .addStringOption((o) => sessionOpt(o, true)),
    new SlashCommandBuilder()
      .setName('join')
      .setDescription('Connect a session to a Bedrock server')
      .addStringOption((o) => o.setName('address').setDescription('Server IP or hostname').setRequired(true))
      .addIntegerOption((o) => o.setName('port').setDescription('Bedrock port (default 19132)').setRequired(false))
      .addStringOption((o) => o.setName('version').setDescription('Optional — leave EMPTY for auto-detect (recommended). Only set to force e.g. 1.21.130').setRequired(false))
      .addStringOption((o) => sessionOpt(o, false)),
    new SlashCommandBuilder()
      .setName('leave')
      .setDescription('Disconnect a session (stays online, no auto-reconnect)')
      .addStringOption((o) => sessionOpt(o, false)),
    new SlashCommandBuilder()
      .setName('status')
      .setDescription("Show a session's connection status, health, hunger, position, uptime")
      .addStringOption((o) => sessionOpt(o, false)),
    new SlashCommandBuilder()
      .setName('reconnect')
      .setDescription('Force a session to disconnect + reconnect to its current server')
      .addStringOption((o) => sessionOpt(o, false)),
    new SlashCommandBuilder()
      .setName('say')
      .setDescription('Send a chat message or /command in-game')
      .addStringOption((o) => o.setName('message').setDescription('Message, or /command').setRequired(true))
      .addStringOption((o) => sessionOpt(o, false)),
    new SlashCommandBuilder()
      .setName('setjoincommand')
      .setDescription('Set a command to auto-run ~5s after every (re)connect — e.g. lobby -> survival')
      .addStringOption((o) => o.setName('command').setDescription('e.g. /survival, or .warp survival').setRequired(true))
      .addStringOption((o) => sessionOpt(o, false)),
    new SlashCommandBuilder()
      .setName('autojoin')
      .setDescription('Turn the saved auto-join command on/off without retyping it')
      .addStringOption((o) => o.setName('action').setDescription('on or off').setRequired(true).addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' }))
      .addStringOption((o) => sessionOpt(o, false)),
    new SlashCommandBuilder()
      .setName('sellgui')
      .setDescription('Toggle the GUI-click-loop sell (for servers with no single sell-confirm button)')
      .addStringOption((o) => o.setName('action').setDescription('on or off').setRequired(true).addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' }))
      .addStringOption((o) => sessionOpt(o, false)),
    new SlashCommandBuilder()
      .setName('setsellclicks')
      .setDescription('Configure which GUI slots /sellgui clicks, in order, and the delay between clicks')
      .addStringOption((o) => o.setName('slots').setDescription('Comma-separated slot numbers in click order, e.g. 13,0').setRequired(true))
      .addIntegerOption((o) => o.setName('delayms').setDescription('Delay between clicks in ms (default 1000)').setRequired(false))
      .addStringOption((o) => sessionOpt(o, false)),
    new SlashCommandBuilder()
      .setName('guiinfo')
      .setDescription('Show current/last-seen GUI info, or toggle auto-announcing GUI open/close (off by default)')
      .addStringOption((o) => o.setName('action').setDescription('on/off = toggle auto-announce; omit to just show the current dump').setRequired(false).addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' }))
      .addStringOption((o) => sessionOpt(o, false)),
    new SlashCommandBuilder()
      .setName('setguiinfochannel')
      .setDescription('Send this session\'s GUI auto-announcements to THIS channel instead of its main one')
      .addStringOption((o) => sessionOpt(o, false)),
    new SlashCommandBuilder()
      .setName('guiclick')
      .setDescription('Click a GUI slot, or use (right-click) an item from the bot\'s inventory — e.g. server selector')
      .addStringOption((o) => o.setName('action').setDescription('inv = use an item in YOUR inventory · gui = click a slot in the open GUI').setRequired(true)
        .addChoices({ name: 'inv — use an inventory item (server selector etc.)', value: 'inv' }, { name: 'gui — click a slot in the open GUI', value: 'gui' }))
      .addIntegerOption((o) => o.setName('slot').setDescription('Slot — suggestions show the real items (inv: 0-8 hotbar, 9-35 inventory)').setRequired(true).setAutocomplete(true))
      .addStringOption((o) => o.setName('command').setDescription('Command to run first, e.g. /tpaccept — omit to just click an already-open GUI').setRequired(false))
      .addBooleanOption((o) => o.setName('dryrun').setDescription('Preview what would be clicked without actually clicking it').setRequired(false))
      .addIntegerOption((o) => o.setName('delayms').setDescription('Wait after the command before clicking, ms (default 1000)').setRequired(false))
      .addStringOption((o) => sessionOpt(o, false)),
    macroCmds.buildMacroCommand(sessionOpt),
    invCmd.buildInvCommand(sessionOpt), // [inv-command]
    pingCmd.buildPingCommand(),
    new SlashCommandBuilder()
      .setName('debug')
      .setDescription('Connection diagnostics shown in the logs channel: on / off / report now')
      .addStringOption((o) => o.setName('mode').setDescription('on = live debug lines in the logs channel · off · report = send the full report now').setRequired(true)
        .addChoices({ name: 'on — live debug in the logs channel', value: 'on' }, { name: 'off', value: 'off' }, { name: 'report — send the report now', value: 'report' }))
      .addStringOption((o) => sessionOpt(o, false)),
    new SlashCommandBuilder()
      .setName('help')
      .setDescription('Show every available command'),
  ].map((c) => c.toJSON());
}

function chunkText(joined) {
  const chunks = [];
  while (joined.length > MAX_CHUNK) {
    let splitAt = joined.lastIndexOf('\n', MAX_CHUNK);
    if (splitAt <= 0) splitAt = MAX_CHUNK;
    chunks.push(joined.slice(0, splitAt));
    joined = joined.slice(splitAt).replace(/^\n/, '');
  }
  if (joined) chunks.push(joined);
  return chunks;
}

function stripAnsi(str) {
  // eslint-disable-next-line no-control-regex
  return String(str).replace(/\x1b\[[0-9;]*m/g, '');
}

/**
 * Runs fn() while temporarily capturing everything written via console.log,
 * returning it as one clean (ANSI-stripped) string. This is what makes
 * `.afk on`, `.status`, `.auto`, etc. actually show their result in Discord
 * when typed in a session's channel — those handlers were written for the
 * local terminal and only ever called console.log directly; without this,
 * that output only ever reached Render's logs, never Discord.
 * Still also prints normally to the real console (double-duty), so nothing
 * about local/terminal behaviour changes.
 */
async function runWithCapturedOutput(fn) {
  const lines = [];
  const originalLog = console.log;
  console.log = (...args) => {
    lines.push(stripAnsi(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ')));
    originalLog.apply(console, args);
  };
  try {
    await fn();
  } finally {
    console.log = originalLog;
  }
  return lines.join('\n').trim();
}

/**
 * Strips Minecraft §-format codes and NEVER prefixes a sender that's
 * missing/empty/the literal string "undefined" — this is the fix for the
 * "**undefined**: §r§6§l..." bug: system/plugin broadcast messages often
 * have no real sender, and should just be forwarded as plain clean text,
 * not have a fake sender bolted on.
 */
function formatChatForDiscord(sender, message) {
  const clean = String(message || '').replace(/§./g, '').trim();
  if (!clean) return null;
  const cleanSender = sender ? String(sender).replace(/§./g, '').trim() : '';
  if (cleanSender && cleanSender.toLowerCase() !== 'undefined') {
    return `**${cleanSender}**: ${clean}`;
  }
  return clean;
}

async function registerCommands(client, token, guildId, logger) {
  const rest = new REST({ version: '10' }).setToken(token);
  const commands = buildCommands();
  try {
    if (guildId) {
      await rest.put(Routes.applicationGuildCommands(client.application.id, guildId), { body: commands });
      logger.info('Discord: slash commands registered to guild ' + guildId + ' (instant)');
    } else {
      await rest.put(Routes.applicationCommands(client.application.id), { body: commands });
      logger.info('Discord: slash commands registered globally (can take up to ~1hr to appear — set DISCORD_GUILD_ID for instant registration)');
    }
  } catch (e) {
    logger.error('Discord: failed to register slash commands: ' + (e && e.message || e));
  }
}

function hasControlRole(interactionOrMessage, controlRoleId) {
  if (!controlRoleId) return true;
  return !!interactionOrMessage.member?.roles?.cache?.has(controlRoleId);
}

function buildStatusEmbed(sessionId, bot, inputHandler) {
  const p = bot.state.player || {};
  const s = bot.state.session || {};
  const connected = bot.protocol.isConnected();
  const uptime = s.connectedAt ? Math.round((Date.now() - s.connectedAt) / 1000) : 0;
  const pos = p.position
    ? `${Math.round(p.position.x)}, ${Math.round(p.position.y)}, ${Math.round(p.position.z)}`
    : 'unknown';

  const on = '🟢 ON';
  const off = '⚪ OFF';
  const auto = bot.automation?.getStatus?.() || {};
  const afk = inputHandler?.afkManager?.getStatus?.();

  const featureLines = [
    `AFK: ${afk?.active ? `${on} (jump every ${afk.jumpInterval}s)` : off}`,
    `Auto-hit: ${auto.hit ? on : off}`,
    `Auto-eat: ${auto.eat ? on : off}${auto.eating ? ' (eating now)' : ''}`,
    `Auto-sell (.sell): ${auto.sell ? on : off}${auto.selling ? ' (selling now)' : ''}`,
    `AH-sell (.ahsell): ${auto.ahSell ? `${on} ($${auto.ahSellPrice}, listed ${auto.ahSold})` : off}`,
    `/sellgui: ${auto.sellGui ? `${on} (slots [${(auto.sellGuiClickSlots || []).join(', ')}])${auto.selling ? ' — cycle running' : ''}` : off}`,
    ...macroCmds.macroStatusLines(auto.macro, { schedulerRunning: !!auto.running }),
  ].join('\n');

  const vi = bot.protocol?.getVersionInfo?.();
  const versionLine = vi?.active
    ? `${vi.active} · ${vi.mode === 'manual' ? 'manual' : `auto (${vi.source})`}${vi.detected && vi.detected !== vi.active ? `\nserver: ${vi.detected}` : ''}${vi.libraryOutdated ? '\n⚠️ update bedrock-protocol' : ''}`
    : '—';

  return new EmbedBuilder()
    .setTitle(`Session Status — ${sessionId}`)
    .setColor(connected ? 0x2ecc71 : 0xe74c3c)
    .addFields(
      { name: 'Connection', value: connected ? '🟢 Connected' : '🔴 Disconnected', inline: true },
      { name: 'Server', value: `${bot.config.server.address}:${bot.config.server.port}`, inline: true },
      { name: 'Uptime', value: `${uptime}s`, inline: true },
      { name: 'Health', value: `❤ ${p.health ?? '?'}/20`, inline: true },
      { name: 'Hunger', value: `🍖 ${p.hunger ?? '?'}/20`, inline: true },
      { name: 'Position', value: pos, inline: true },
      { name: 'Version', value: versionLine, inline: true },
      { name: 'Features', value: featureLines, inline: false },
    )
    .setTimestamp();
}

function buildSessionsEmbed(runtime, data) {
  const embed = new EmbedBuilder().setTitle('Sessions').setColor(0x5865f2).setTimestamp();
  const ids = Object.keys(data.sessions);
  if (!ids.length) {
    embed.setDescription('No sessions yet — use `/newsession id:<name>` to create one.');
    return embed;
  }
  for (const id of ids) {
    const meta = data.sessions[id];
    const entry = runtime.sessions.get(id);
    const connected = entry?.bot?.protocol?.isConnected?.();
    const server = entry ? `${entry.bot.config.server.address}:${entry.bot.config.server.port}` : '(not running)';
    const aj = meta.autoJoinCommand;
    const ajLine = aj?.command
      ? `Auto-join: ${aj.enabled ? '🟢 ON' : '⏸️ OFF'} — \`${aj.command}\``
      : 'Auto-join: not set';

    // Quick on/off summary of every automation feature — only the ones
    // currently ON are listed, so this stays short; full detail (slots,
    // price, jump interval, etc.) is what /status is for.
    const auto = entry?.bot?.automation?.getStatus?.() || {};
    const afk = entry?.inputHandler?.afkManager?.getStatus?.();
    const activeFeatures = [
      afk?.active && 'AFK',
      auto.hit && 'hit',
      auto.eat && 'eat',
      auto.sell && '.sell',
      auto.ahSell && '.ahsell',
      auto.sellGui && '/sellgui',
      auto.macro?.loopArmed && `macro-loop:${auto.macro.loopName}`,
      auto.macro?.running && !auto.macro?.loopArmed && `macro:${auto.macro.runName}`,
    ].filter(Boolean);
    const featuresLine = entry
      ? `Features: ${activeFeatures.length ? `🟢 ${activeFeatures.join(', ')}` : '⚪ none on'}`
      : null;

    embed.addFields({
      name: id,
      value: [
        connected ? '🟢 Connected' : (entry ? '🔴 Disconnected' : '⚪ Not started'),
        `Account label: ${meta.account || id}`,
        `Server: ${server}`,
        `Channel: ${meta.channelId ? `<#${meta.channelId}>` : '*not bound — use /setchannel*'}`,
        ajLine,
        featuresLine,
      ].filter(Boolean).join('\n'),
      inline: true,
    });
  }
  return embed;
}

/** Shared by /guiinfo and /guiclick — formats a GUI slot dump as a reply payload. */
function buildGuiDumpReply(sessionId, dump, title, opts = {}) {
  const hasData = dump.open || (dump.stale && dump.slots?.length !== undefined);
  if (!hasData) {
    return { content: `ℹ️ **${sessionId}**: no GUI has been seen yet. Open one (e.g. \`/say message:/sell session:${sessionId}\`) — GUIs are auto-announced in this channel as soon as they open.` };
  }
  // namedOnly: skip blank/filler/unnamed slots (real slot index is kept).
  const shown = opts.namedOnly
    ? (dump.slots || []).filter((s) => /[\p{L}\p{N}]/u.test(stripColors(s.label || '')))
    : (dump.slots || []);
  const lines = shown.length
    ? shown.map((s) => `Slot **${s.slot}**: ${opts.namedOnly ? stripColors(s.label).trim() : (s.label || s.name)}${s.count > 1 ? ` x${s.count}` : ''}`).join('\n')
    : (opts.namedOnly && (dump.slots || []).length ? '(GUI has no named items)' : '(GUI had no items in it)');
  const heading = title || (dump.stale ? 'Last-seen GUI (now closed)' : 'Open GUI');
  const embed = new EmbedBuilder()
    .setTitle(`${heading} — ${sessionId}`)
    .setColor(dump.stale ? 0x95a5a6 : 0x5865f2)
    .setDescription(lines.slice(0, 4000))
    .setTimestamp();
  const infoParts = [
    dump.windowType !== undefined ? `Type: \`${dump.windowType}\`` : null,
    dump.windowId !== undefined ? `Window ID: \`${dump.windowId}\`` : null,
    dump.totalSlots !== undefined ? `Total slots: ${dump.totalSlots}` : null,
  ].filter(Boolean);
  if (dump.stale && dump.closedAt) infoParts.push(`Closed ${Math.round((Date.now() - dump.closedAt) / 1000)}s ago`);
  if (infoParts.length) embed.addFields({ name: 'Window info', value: infoParts.join(' • ') });
  return { embeds: [embed] };
}

/**
 * Send a GUI dump embed to the /setguiinfochannel channel (same as /inv does)
 * and leave only a short "only you can see this" pointer in the bot chat.
 * Falls back to posting in the current channel if none is set / unreachable.
 */
async function followUpGuiDump(interaction, sessionId, dump, title, guiInfoChannelId) {
  const payload = buildGuiDumpReply(sessionId, dump, title, { namedOnly: true });
  if (guiInfoChannelId && guiInfoChannelId !== interaction.channelId) {
    try {
      const ch = interaction.client.channels.cache.get(guiInfoChannelId) || await interaction.client.channels.fetch(guiInfoChannelId);
      await ch.send(payload);
      await interaction.followUp({ content: `🪟 **${sessionId}**: GUI info sent to <#${guiInfoChannelId}>.`, ephemeral: true });
      return;
    } catch (_) {
      // GUI-info channel unreachable — fall back to posting here.
    }
  }
  await interaction.followUp(payload);
}

function buildHelpEmbed() {
  return new EmbedBuilder()
    .setTitle('Commands')
    .setColor(0x5865f2)
    .setDescription("`[session:]` is optional on most — omit it and the session bound to the current channel is used. Typing directly in a session's bound channel works too: plain chat, `/servercommand`, or `.botcommand`.")
    .addFields(
      {
        name: 'Session management',
        value: [
          '`/newsession id:<name> [account:]` — create a session, binds this channel to it',
          '`/setchannel session:<id>` — (re)bind this channel to a session',
          '`/setlogschannel` — bind this channel to receive error/info reports',
          '`/sessions` — list every session + channel + status',
          '`/removesession session:<id>` — stop and delete a session',
          '`/help` — this list',
        ].join('\n'),
      },
      {
        name: 'Connection control',
        value: [
          '`/join address: [port:] [session:]` — connect to a server',
          '`/leave [session:]` — disconnect, stay online',
          '`/status [session:]` — health, hunger, position, uptime',
          '`/reconnect [session:]` — force disconnect + reconnect',
          '`/say message: [session:]` — chat message or /command, exactly as typed',
          '`/setjoincommand command: [session:]` — auto-run a command ~5s after every (re)connect',
          '`/autojoin action:on|off [session:]` — toggle the saved auto-join command',
        ].join('\n'),
      },
      {
        name: 'GUI-click-loop sell (for servers with no single sell-confirm button)',
        value: [
          '`/setsellclicks slots: [delayms:] [session:]` — configure the fixed slot sequence to click each cycle (checks the slots if a GUI is open)',
          '`/sellgui action:on|off [session:]` — start/stop the loop (fills GUI, clicks sequence, repeats — even with an empty inventory); off shows this run\'s stats',
          '`/guiinfo [action:on|off] [session:]` — no action = one-time dump of the current/last-seen GUI; on/off = toggle auto-announcing every GUI open/close (default off)',
          '`/setguiinfochannel [session:]` — send those auto-announcements to THIS channel instead of the session\'s main one',
          '`/guiclick action:inv|gui slot: [command:] [delayms:] [dryrun:] [session:]` — **inv** = use (right-click) an item from the bot\'s inventory, e.g. a server selector (0-8 hotbar, 9-35 moved to hotbar first) · **gui** = click a slot in the open GUI (optionally run a command first) · slot suggestions show the real items',
          '`/inv [session:]` — list inventory items + slot numbers (sent to the /setguiinfochannel channel if set)', // [inv-command]
        ].join('\n'),
      },
      {
        name: 'Diagnose joining',
        value: '`/debug mode:on|off|report` — connection steps + what is wrong shown in the logs channel (failed joins post a report automatically) · `/ping address: [port:]` — checks from the bot\'s machine whether a server answers (DNS, native RakNet, plain UDP) and tells you what is wrong.',
      },
      {
        name: 'Macros (build your own click/wait/command sequences)',
        value: [
          '`/macro build name:` — **easiest**: a panel with a dropdown of the open GUI\'s real slots + buttons (wait, put inventory, close, open GUI…); tap to add steps, no typing',
          '`/macro add name: action: [value:]` — add ONE step; suggestions appear as you type (actions, real GUI slot names, wait times, commands) and after each add it tells you what to add next',
          '`/macro script name: steps:` — whole macro in one line, e.g. `open /sell | put | click 13 | wait 1s | close`',
          '`/macro show|list|undo|delstep|delete` — inspect and edit macros',
          '`/macro run name:` — run once · `/macro loop name: [seconds:]` — loop it (survives reconnects) · `/macro stop`',
          'Running another macro or `/guiclick` while a loop is going **pauses the loop and resumes it automatically** afterwards.',
          'Actions: `click <slot>`, `clickname <text>`, `wait <ms|2s>`, `cmd /command`, `open /command` (cmd+waitgui), `waitgui`, `put [invSlot]` (inventory → GUI), `close`, `say <text>`.',
        ].join('\n'),
      },
      {
        name: 'Typed directly in a session\'s channel (`.` commands)',
        value: [
          '`.afk on/off/jump N/status` — anti-AFK',
          '`.hit [on/off]` / `.eat [on/off]` — auto-hit, auto-eat',
          '`.sell` / `.sell on/off` / `.sell debug` — auto-sell',
          '`.ahsell <price>` / `.ahsell off` — AH sell loop',
          '`.macro list|show|add|script|run|loop|stop|undo|delete` — same macros as `/macro`',
          '`.auto` — automation status',
          '`.tpa Player` / `.tpaccept` / `.tpadeny`',
          '`.warp spawn` / `.home` / `.bal` / `.pay Player 1000` / `.kit`',
          '`.status` / `.pos` / `.join <ip> [port]` / `.leave` / `.reconnect`',
          '`.help` — full local command list (also echoed back here)',
        ].join('\n'),
      },
    )
    .setFooter({ text: 'Role-gated (if DISCORD_CONTROL_ROLE_ID is set): everything above except /status, /sessions, and /help itself.' })
    .setTimestamp();
}

function startDiscordControl({ token, guildId, controlRoleId, runtime, BedrockBot, logger }) {
  const { InteractiveCLI } = require('../cli');
  const { AfkManager } = require('../automation/afk');

  let data = sessionsStore.load(logger);
  let errorBuffer = [];

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
    // FIX: without this, discord.js caches every message it ever sees with
    // no size limit by default — a well-documented cause of gradual memory
    // growth in long-running bots. IMPORTANT: only MessageManager is
    // touched here. An earlier version of this also tried to cap
    // GuildMemberManager/UserManager/PresenceManager/etc. to 0, which
    // turned out to be the actual cause of a regression where the bot
    // stayed connected (showed "online") but every interaction silently
    // failed to respond — those cache options aren't part of this
    // discord.js version's safe/expected surface (confirmed: its own
    // Options.DefaultMakeCacheSettings only defines MessageManager), and
    // forcing GuildMemberManager to 0 in particular can break discord.js's
    // own construction of interaction.member / message.member, which this
    // bot's role-gating depends on. Keep this minimal.
    makeCache: Options.cacheWithLimits({
      ...Options.DefaultMakeCacheSettings,
      MessageManager: 25,
    }),
    sweepers: {
      messages: { interval: 300, lifetime: 600 }, // sweep every 5 min; drop messages older than 10 min
    },
  });

  // ── Per-session mirrored-chat buffers ──────────────────────────────────
  const buffers = new Map(); // sessionId -> string[]
  const guiInfoBuffers = new Map(); // sessionId -> string[] — separate from `buffers` so it can route to its own channel
  const xuidBySessionId = new Map(); // sessionId -> authenticated Microsoft account's xuid (same-account barrier)
  const lastGuiAnnouncedAt = new Map(); // sessionId -> ms of last auto-announced GUI contents (dedupe vs /guiclick follow-up)
  const lastGuiInfo = new Map(); // sessionId -> { open, windowType, windowId, totalSlots, slots, closedAt? } — lets /guiinfo show something even after the GUI has already closed

  function announce(sessionId, text) {
    if (!text) return;
    if (!buffers.has(sessionId)) buffers.set(sessionId, []);
    const buf = buffers.get(sessionId);
    if (buf.length >= MAX_BUFFER) buf.shift();
    buf.push(text);
  }

  /**
   * Auto-announce GUI open/content/close — off by default per-session
   * (/guiinfo action:on to enable) since it can be noisy on servers that
   * open lots of incidental GUIs. Goes to /setguiinfochannel's channel if
   * one was set for this session, otherwise the session's main channel.
   */
  function announceGuiInfo(sessionId, text) {
    if (!text) return;
    if (!data.sessions[sessionId]?.guiInfo?.enabled) return;
    if (!guiInfoBuffers.has(sessionId)) guiInfoBuffers.set(sessionId, []);
    const buf = guiInfoBuffers.get(sessionId);
    if (buf.length >= MAX_BUFFER) buf.shift();
    buf.push(text);
  }

  // Debounce so a flaky rapid reconnect loop can't fire the auto-join
  // command over and over — one real attempt per AUTO_JOIN_DELAY_MS window.
  const lastAutoJoinAt = new Map(); // sessionId -> timestamp

  function wireSessionEvents(sessionId, bot, inputHandler) {
    // Restore /sellgui config from disk once per session build — covers a
    // full process restart (Render redeploy), where sellGuiAction starts
    // fresh with clickSlots empty / active=false. Configuring here doesn't
    // require a live connection: the action's own condition() only ever
    // fires once state.isPlaying() is true, so this is safe to do
    // immediately. In-process reconnects after this point are handled by
    // automation/index.js's start() (session.active-based resume), so this
    // never needs to run more than once per session build.
    const sg = data.sessions[sessionId]?.sellGui;
    if (sg?.clickSlots?.length) bot.automation.setSellGuiClicks(sg.clickSlots, sg.delayMs);
    if (sg?.enabled) bot.automation.setSellGui(true);

    // Macros: restore saved macros + the armed loop (survives a full process
    // restart), let "." commands inside macros run via this session's input
    // handler, and persist every change no matter whether it came from
    // Discord (/macro ...) or the terminal/chat (.macro ...).
    if (bot.automation.macros) {
      bot.automation.macros.importState(data.sessions[sessionId]?.macroState || {});
      bot.automation.macros.setCommandRunner((text) => inputHandler.handle(text, { source: 'macro' }));
      if (bot.automation.macros.isLoopArmed()) {
        const ms = bot.automation.macros.getStatus();
        bot.automation.startMacroLoop(ms.loopName, ms.loopIntervalMs);
      }
      bot.automation.macros.onChange((macroState) => {
        data = sessionsStore.setMacroState(data, sessionId, macroState);
        sessionsStore.save(data, logger);
      });
      bot.automation.macros.onLoopStuck((msg) => pushError(sessionId, msg));
    }

    // Same-Microsoft-account barrier: if this session's authenticated XUID
    // matches another currently-connected session's XUID, this is the same
    // real account logged in twice at once — not allowed (a Bedrock/Xbox
    // account can only be in one place at a time). Disconnect the NEW one
    // (this session) rather than disturb whichever was already connected.
    bot.protocol.on('connected', () => {
      const xuid = bot.protocol.profile?.xuid;
      if (!xuid) return; // offline-mode session — no real account identity to compare
      for (const [otherId, otherXuid] of xuidBySessionId) {
        if (otherId === sessionId || otherXuid !== xuid) continue;
        const other = runtime.sessions.get(otherId);
        if (!other?.bot?.protocol?.isConnected?.()) continue; // stale entry, ignore
        const msg = `⛔ Blocked: this Microsoft account is already connected as session **${otherId}**. A Microsoft account can only be logged in as one session at a time — disconnecting **${sessionId}**.`;
        announce(sessionId, msg);
        pushError(sessionId, msg);
        bot.leaveServer().catch((e) => logger.warn?.(`Barrier disconnect failed for ${sessionId}: ${e.message}`));
        return;
      }
      xuidBySessionId.set(sessionId, xuid);
    });

    // Auto-detect GUI open/content/close. lastGuiInfo is ALWAYS kept up to
    // date (so /guiinfo's one-time dump always works), but the Discord
    // announcement itself is gated by /guiinfo action:on|off (default OFF —
    // this used to always announce and was reported as too spammy on
    // servers that pop open lots of incidental GUIs) and can be routed to
    // its own channel via /setguiinfochannel instead of the main one.
    // containerContent carries the first FULL slot dump right after open;
    // later individual containerSlot updates are deliberately not
    // announced (would spam the channel every time a single slot changes).
    let guiContentAnnounced = false;
    // A "meaningful" slot = has a real display name once §-colour codes are
    // stripped (must contain at least one letter/digit). Blank names, the
    // item_<id> fallback and unnamed glass/border filler are skipped. This is
    // fully dynamic — no fixed slot numbers or item names. The real slot index
    // is always kept so the click target stays clear. (lastGuiInfo below still
    // keeps EVERY item, so /guiinfo and /guiclick behave exactly as before.)
    const meaningfulLabel = (it) => {
      const text = stripColors(it.label || '').trim();
      return /[\p{L}\p{N}]/u.test(text) ? text : '';
    };
    bot.protocol.on('containerOpen', (oc) => {
      guiContentAnnounced = false;
      lastGuiInfo.set(sessionId, { open: true, windowType: oc.windowType ?? 'unknown', windowId: oc.windowId, totalSlots: 0, slots: [] });
      announceGuiInfo(sessionId, `🪟 GUI opened — type \`${oc.windowType ?? 'unknown'}\`, window id \`${oc.windowId}\``);
    });
    bot.protocol.on('containerContent', ({ slots }) => {
      const items = (slots || [])
        .map((s, idx) => (isEmptySlot(s) ? null : { slot: idx, name: itemName(s), count: Number(s?.count ?? s?.raw?.count ?? 1) || 1, label: itemDisplayName(s) }))
        .filter(Boolean);
      const prev = lastGuiInfo.get(sessionId) || { open: true, windowType: 'unknown' };
      lastGuiInfo.set(sessionId, { ...prev, open: true, totalSlots: (slots || []).length, slots: items });

      if (guiContentAnnounced) return;
      guiContentAnnounced = true;
      const lines = items
        .map((it) => ({ it, text: meaningfulLabel(it) }))
        .filter((x) => x.text)
        .map(({ it, text }) => `Slot ${it.slot}: ${text}${it.count > 1 ? ` x${it.count}` : ''}`);
      if (data.sessions[sessionId]?.guiInfo?.enabled) lastGuiAnnouncedAt.set(sessionId, Date.now());
      announceGuiInfo(sessionId, lines.length ? `📋 GUI contents:\n${lines.join('\n')}` : '📋 GUI is open but has no named items');

      // Like /inv: when the GUI log goes to a dedicated /setguiinfochannel
      // channel, also tell the session's own channel where to look.
      const guiCfg = data.sessions[sessionId]?.guiInfo;
      const mainChannelId = sessionsStore.channelForSession(data, sessionId);
      if (guiCfg?.enabled && guiCfg.channelId && guiCfg.channelId !== mainChannelId) {
        announce(sessionId, `🪟 GUI opened — slots <#${guiCfg.channelId}> me dekho.`);
      }
    });
    bot.protocol.on('containerClose', () => {
      // The server's close + our own ACK/ESC can both surface as a close event.
      // Only log (and update state) if a GUI was actually still open.
      const prev = lastGuiInfo.get(sessionId);
      if (!prev || !prev.open) return;
      lastGuiInfo.set(sessionId, { ...prev, open: false, closedAt: Date.now() });
      announceGuiInfo(sessionId, '🪟 GUI closed');
    });

    // Alerts the logs channel (/setlogschannel) once /sellgui has gone
    // several cycles in a row without a successful click — otherwise this
    // just silently retries forever with nothing visible in Discord.
    bot.automation.onSellGuiStuck?.((msg) => pushError(sessionId, msg));

    bot.protocol.on('chat', ({ sender, message }) => {
      const formatted = formatChatForDiscord(sender, message);
      if (formatted) announce(sessionId, formatted);
      // Server-side mute detection (server messages back like "You are
      // muted", "You have been muted for..."). Bot sees no error when
      // muted — commands/chat just silently do nothing — so this is the
      // only signal available. Also pushed to /setlogschannel.
      const clean = String(message || '').replace(/§./g, '');
      if (/\byou (are|have been) muted\b/i.test(clean) || /\bmuted for\b/i.test(clean)) {
        pushError(sessionId, `🔇 Server says this account is muted: "${clean}"`);
      }
    });
    bot.protocol.on('kicked', ({ message }) => announce(sessionId, `🔴 Kicked from server: ${String(message || 'no reason given').replace(/§./g, '')}`));
    bot.protocol.on('disconnected', ({ reason }) => announce(sessionId, `🟠 Disconnected: ${String(reason || 'unknown reason').replace(/§./g, '')}`));
    bot.protocol.on('spawn', () => {
      announce(sessionId, `🟢 Connected to **${bot.config.server.address}:${bot.config.server.port}**`);

      // Auto-join command: e.g. lobby -> survival, re-run on every spawn —
      // both a fresh /join AND every auto-reconnect after a server restart,
      // which is exactly the case that motivated this (dropped from the
      // lobby, reconnects, would otherwise sit in the lobby until someone
      // notices). Reads `data` fresh each time so toggling /autojoin
      // on/off takes effect immediately, not just for future connects.
      const aj = data.sessions[sessionId]?.autoJoinCommand;
      if (!aj?.enabled || !aj.command) return;

      const now = Date.now();
      const last = lastAutoJoinAt.get(sessionId) || 0;
      if (now - last < AUTO_JOIN_DELAY_MS) return; // debounce a flaky reconnect loop
      lastAutoJoinAt.set(sessionId, now);

      setTimeout(async () => {
        // Bail if the session got removed or disconnected again in the
        // meantime (e.g. it flapped right after spawning) — don't fire a
        // command into a connection that's no longer there.
        if (!runtime.sessions.has(sessionId) || !bot.protocol.isConnected()) return;
        try {
          // Reuse the Discord-safe command path (blocks a stray .quit from
          // taking the whole process down) even though this is system-triggered.
          await inputHandler.handle(aj.command, { source: 'discord' });
          announce(sessionId, `🤖 Auto-ran: \`${aj.command}\``);
        } catch (e) {
          logger.warn(`Auto-join command failed for ${sessionId}: ${e.message}`);
          pushError(sessionId, `Auto-join command "${aj.command}" failed: ${e.message}`);
        }
      }, AUTO_JOIN_DELAY_MS);
    });
  }

  // ── Session lifecycle ───────────────────────────────────────────────────
  // Single source of truth for "build + start a BedrockBot instance and wire
  // it up" — used by both createSession (brand new) and restoreAllSessions
  // (recreating what was saved before a restart). Having only one place that
  // does this is what keeps them from silently drifting apart.
  async function spawnBot(sessionId, meta) {
    const bot = new BedrockBot(null, { id: sessionId, username: meta.account || sessionId, server: meta.server || null });
    await bot.start();
    const cli = new InteractiveCLI(bot);
    cli.setAfkManager(new AfkManager(bot.protocol, bot.state));
    bot._cliAttached = true; // suppress duplicate console [CHAT] logging
    const entry = { bot, inputHandler: cli.inputHandler };
    runtime.sessions.set(sessionId, entry);
    wireSessionEvents(sessionId, bot, cli.inputHandler);
    return entry;
  }

  async function createSession(sessionId, { account, channelId, server } = {}) {
    if (runtime.sessions.has(sessionId)) {
      throw new Error(`Session "${sessionId}" already exists.`);
    }
    const entry = await spawnBot(sessionId, { account, server });
    data = sessionsStore.addSession(data, sessionId, { account, channelId, server });
    sessionsStore.save(data, logger);
    return entry;
  }

  async function removeSession(sessionId) {
    const entry = runtime.sessions.get(sessionId);
    if (entry) await entry.bot.stop();
    runtime.sessions.delete(sessionId);
    buffers.delete(sessionId);
    xuidBySessionId.delete(sessionId);
    data = sessionsStore.removeSession(data, sessionId);
    sessionsStore.save(data, logger);
  }

  async function restoreAllSessions() {
    const ids = Object.keys(data.sessions);
    for (const id of ids) {
      try {
        await spawnBot(id, data.sessions[id]);
      } catch (e) {
        const msg = `Failed to restore session "${id}": ${e.message}`;
        logger.error ? logger.error(msg) : console.error(msg);
        pushError(id, `Failed to restore this session on boot: ${e.message}`);
      }
    }
    return ids.length;
  }

  // ── Error/logs channel ──────────────────────────────────────────────────
  function pushError(sessionId, message) {
    errorBuffer.push({ sessionId, message, at: Date.now(), kind: 'error' });
    if (errorBuffer.length > MAX_ERROR_BUFFER) errorBuffer.shift();
  }
  function pushInfo(sessionId, message) {
    errorBuffer.push({ sessionId, message, at: Date.now(), kind: 'info' });
    if (errorBuffer.length > MAX_ERROR_BUFFER) errorBuffer.shift();
  }
  logBus.on('error', ({ sessionId, message }) => pushError(sessionId, message));
  // Non-error info reports — currently just "here's your Microsoft login
  // link" from protocol/client.js, routed here so it shows up in Discord
  // (/setlogschannel) instead of only in Render's raw server logs.
  logBus.on('info', ({ sessionId, message }) => pushInfo(sessionId, message));

  async function flushErrors() {
    if (!data.logsChannelId || !errorBuffer.length || !client.isReady()) return;
    const toSend = errorBuffer;
    errorBuffer = [];
    let channel;
    try {
      channel = client.channels.cache.get(data.logsChannelId) || await client.channels.fetch(data.logsChannelId);
    } catch {
      // Channel unreachable — put these back so we retry next tick instead of losing them.
      errorBuffer = toSend.concat(errorBuffer);
      return;
    }
    for (const { sessionId, message, at, kind } of toSend) {
      const isError = kind !== 'info';
      const embed = new EmbedBuilder()
        .setTitle(sessionId
          ? `${isError ? '⚠️ Error' : 'ℹ️ Info'} — ${sessionId}`
          : (isError ? '⚠️ Error' : 'ℹ️ Info'))
        .setDescription(message.slice(0, 4000))
        .setColor(isError ? 0xe74c3c : 0x3498db)
        .setTimestamp(at);
      try { await channel.send({ embeds: [embed] }); } catch (e) { logger.warn?.(`Failed to send ${kind} to logs channel: ${e.message}`); }
    }
  }

  // ── Discord connection debug logging ────────────────────────────────────
  logger.info('🔌 Connecting to Discord... (waiting for gateway handshake)');

  // If ClientReady hasn't fired after a while, say so periodically — makes
  // it obvious the process isn't just silently hanging (a common local-run
  // confusion when DISCORD_TOKEN is missing/blank, or the network is slow).
  let readyReceived = false;
  let waitTicks = 0;
  const HARD_TIMEOUT_TICKS = 9; // 9 * 10s = 90s
  const waitingTimer = setInterval(() => {
    if (readyReceived) { clearInterval(waitingTimer); return; }
    waitTicks++;
    logger.warn('⏳ Still waiting for Discord to connect... if this keeps repeating, check DISCORD_TOKEN and your network connection.');
    // BUG FIX: client.login() can hang indefinitely at the network level
    // (never resolves OR rejects) rather than cleanly failing — this used
    // to leave the process stuck printing this warning forever. After 90s
    // with no result, restart cleanly instead: start.js's supervisor
    // relaunches the process fresh immediately, which both clears any
    // stuck connection state and gives Discord/the network another try —
    // much better than hanging silently forever.
    if (waitTicks >= HARD_TIMEOUT_TICKS) {
      logger.error('❌ Discord never finished connecting after 90s — restarting the process to retry cleanly.');
      clearInterval(waitingTimer);
      setTimeout(() => process.exit(1), 500);
    }
  }, 10000);
  waitingTimer.unref?.();

  client.once(Events.ClientReady, async (c) => {
    readyReceived = true;
    clearInterval(waitingTimer);
    logger.info(`✅ Connected to Discord as ${c.user.tag} (in ${c.guilds.cache.size} server(s))`);
    await registerCommands(client, token, guildId, logger);
    const count = Object.keys(data.sessions).length;
    logger.info(count
      ? `${count} session(s) known: ${Object.keys(data.sessions).join(', ')}`
      : 'No sessions yet — use /newsession from Discord to create one.');
    if (!controlRoleId) {
      logger.warn('DISCORD_CONTROL_ROLE_ID not set — session-changing commands are open to anyone who can see the bot. Set that env var to restrict them to a role.');
    }
    if (!data.logsChannelId) {
      logger.warn('No logs channel set — use /setlogschannel so errors show up in Discord instead of only in these logs.');
    }
  });

  client.on('error', (err) => logger.error('❌ Discord client error: ' + (err && err.message || err)));
  client.on('shardError', (err) => logger.error('❌ Discord shard error: ' + (err && err.message || err)));
  client.on('shardDisconnect', (event, id) => logger.warn(`🔌 Discord shard ${id} disconnected (code ${event?.code}) — will attempt to reconnect automatically`));
  client.on('shardReconnecting', (id) => logger.info(`🔄 Discord shard ${id} reconnecting...`));
  client.on('shardResume', (id) => logger.info(`✅ Discord shard ${id} resumed`));

  // ── Autocomplete for the `session` option ───────────────────────────────
  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isAutocomplete()) return;
    const focusedOpt = interaction.options.getFocused(true);

    // /macro suggestions (macro names, actions, GUI slots, wait times, commands)
    if (interaction.commandName === 'macro' && focusedOpt.name !== 'session') {
      let choices = [];
      try {
        const sid = interaction.options.getString('session') || sessionsStore.sessionForChannel(data, interaction.channelId);
        const entry = sid ? runtime.sessions.get(sid) : null;
        if (entry) choices = macroCmds.macroAutocomplete(interaction, entry.bot);
      } catch (e) { logger.warn?.(`macro autocomplete failed: ${e.message}`); }
      try { await interaction.respond(choices); } catch { /* interaction may have expired */ }
      return;
    }

    // /guiclick slot: real inventory items (action:inv) or real open-GUI slots (action:gui)
    if (interaction.commandName === 'guiclick' && focusedOpt.name === 'slot') {
      let choices = [];
      try {
        const sid = interaction.options.getString('session') || sessionsStore.sessionForChannel(data, interaction.channelId);
        const entry = sid ? runtime.sessions.get(sid) : null;
        const typed = String(focusedOpt.value ?? '').trim();
        if (entry && interaction.options.getString('action') === 'inv') {
          choices = macroCmds.invSlotChoices(entry.bot, typed);
        } else if (entry) {
          const dump = entry.bot.automation?.sellGuiDebugDump?.() || { open: false, slots: [] };
          // Only slots with a real display name (colour codes stripped, at
          // least one letter/digit) — blank/filler/unnamed items would
          // otherwise eat all 25 suggestion slots. Real slot index is kept as
          // the value; typing any slot number by hand still works.
          choices = (dump.slots || [])
            .map((x) => ({ slot: x.slot, text: stripColors(x.label || '').trim() }))
            .filter((x) => /[\p{L}\p{N}]/u.test(x.text))
            .filter((x) => `${x.slot} ${x.text}`.toLowerCase().includes(typed.toLowerCase()))
            .slice(0, 25)
            .map((x) => ({ name: `${x.slot} · ${x.text}`.slice(0, 100), value: x.slot }));
        }
      } catch (e) { logger.warn?.(`guiclick autocomplete failed: ${e.message}`); }
      try { await interaction.respond(choices); } catch { /* interaction may have expired */ }
      return;
    }

    const focused = String(focusedOpt.value ?? '').toLowerCase();
    const ids = [...runtime.sessions.keys()].filter((id) => id.toLowerCase().includes(focused)).slice(0, 25);
    try { await interaction.respond(ids.map((id) => ({ name: id, value: id }))); } catch { /* interaction may have expired */ }
  });

  // ── /macro build panel (buttons, dropdown, modals) ──────────────────────
  client.on(Events.InteractionCreate, async (interaction) => {
    const isComponent = interaction.isButton?.() || interaction.isStringSelectMenu?.() || interaction.isModalSubmit?.();
    if (!isComponent || !String(interaction.customId).startsWith(`${macroCmds.BUILDER_PREFIX}|`)) return;
    try {
      if (!hasControlRole(interaction, controlRoleId)) {
        await interaction.reply({ content: '⛔ You need the control role to use the macro builder.', ephemeral: true });
        return;
      }
      const sid = String(interaction.customId).split('|')[1];
      const entry = runtime.sessions.get(sid);
      if (!entry) {
        await interaction.reply({ content: `❌ Session **${sid}** no longer exists.`, ephemeral: true });
        return;
      }
      await macroCmds.handleBuilderInteraction(interaction, { bot: entry.bot, sessionId: sid });
    } catch (e) {
      logger.warn?.(`macro builder interaction failed: ${e.message}`);
      try {
        if (!interaction.replied && !interaction.deferred) await interaction.reply({ content: `❌ ${e.message}`, ephemeral: true });
      } catch { /* expired */ }
    }
  });

  // ── Slash commands ─────────────────────────────────────────────────────
  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    const cmd = interaction.commandName;

    // Every branch below is expected to reply/editReply exactly once. This
    // outer try/finally is the fix for commands getting stuck on "thinking":
    // if ANYTHING throws before that happens, this always sends a fallback
    // response instead of leaving the interaction hanging forever.
    let responded = false;
    const safeReply = async (payload) => {
      responded = true;
      try {
        if (interaction.deferred || interaction.replied) await interaction.editReply(payload);
        else await interaction.reply(payload);
      } catch { /* interaction expired — nothing more we can do */ }
    };

    try {
      if (GATED_COMMANDS.has(cmd) && !hasControlRole(interaction, controlRoleId)) {
        await safeReply({ content: '⛔ You need the control role to use this command.', ephemeral: true });
        return;
      }

      // /guiinfo is only gated when its optional toggle (`action`) is used —
      // a plain read-only dump stays open to everyone, same as /status.
      if (cmd === 'guiinfo' && interaction.options.getString('action') && !hasControlRole(interaction, controlRoleId)) {
        await safeReply({ content: '⛔ You need the control role to turn GUI auto-announce on/off.', ephemeral: true });
        return;
      }

      // /macro: list/show/status are read-only; everything else needs the role.
      if (cmd === 'macro' && !macroCmds.READ_ONLY_SUBCOMMANDS.has(interaction.options.getSubcommand())
          && !hasControlRole(interaction, controlRoleId)) {
        await safeReply({ content: '⛔ You need the control role to change or run macros.', ephemeral: true });
        return;
      }

      if (cmd === 'ping') {
        if (!hasControlRole(interaction, controlRoleId)) {
          await safeReply({ content: '⛔ You need the control role to use /ping.', ephemeral: true });
          return;
        }
        await pingCmd.handlePing({ interaction, safeReply });
        return;
      }

      if (cmd === 'newsession') {
        const id = interaction.options.getString('id', true).trim();
        const account = interaction.options.getString('account') || undefined;
        if (!/^[a-z0-9_-]{2,32}$/i.test(id)) {
          await safeReply({ content: '❌ Session id must be 2-32 characters: letters, numbers, `_`, `-`.', ephemeral: true });
          return;
        }
        if (runtime.sessions.has(id)) {
          await safeReply({ content: `❌ Session "${id}" already exists. Use /setchannel to bind a channel to it, or pick a different id.`, ephemeral: true });
          return;
        }
        await interaction.deferReply();
        await createSession(id, { account, channelId: interaction.channelId, server: null });
        data = sessionsStore.setChannel(data, interaction.channelId, id);
        sessionsStore.save(data, logger);
        await safeReply(`✅ Session **${id}** created and bound to this channel. Next: \`/join address:<ip> session:${id}\` — first connect will show a Microsoft login link in your logs channel (\`/setlogschannel\`) if you've set one, and always in the server logs either way.`);
        return;
      }

      if (cmd === 'setchannel') {
        const id = interaction.options.getString('session', true);
        if (!runtime.sessions.has(id)) {
          await safeReply({ content: `❌ Unknown session "${id}". Run /sessions to see what exists.`, ephemeral: true });
          return;
        }
        data = sessionsStore.setChannel(data, interaction.channelId, id);
        sessionsStore.save(data, logger);
        await safeReply(`✅ This channel is now bound to **${id}**.`);
        return;
      }

      if (cmd === 'setlogschannel') {
        data = sessionsStore.setLogsChannel(data, interaction.channelId);
        sessionsStore.save(data, logger);
        await safeReply('✅ This channel will now receive error reports (auth failures, crashes, reconnect give-ups, etc.).');
        return;
      }

      if (cmd === 'sessions') {
        await safeReply({ embeds: [buildSessionsEmbed(runtime, data)] });
        return;
      }

      if (cmd === 'help') {
        await safeReply({ embeds: [buildHelpEmbed()] });
        return;
      }

      if (cmd === 'removesession') {
        const id = interaction.options.getString('session', true);
        if (!runtime.sessions.has(id)) {
          await safeReply({ content: `❌ Unknown session "${id}".`, ephemeral: true });
          return;
        }
        await interaction.deferReply();
        await removeSession(id);
        await safeReply(`🗑️ Session **${id}** stopped and removed.`);
        return;
      }

      // join/leave/status/reconnect/say all need a resolved session.
      const explicitId = interaction.options.getString('session');
      const sessionId = explicitId || sessionsStore.sessionForChannel(data, interaction.channelId);
      if (!sessionId || !runtime.sessions.has(sessionId)) {
        // /setguiinfochannel is commonly run in a BRAND NEW, dedicated
        // channel that was never meant to be that session's main channel —
        // the generic advice below ("/setchannel here") would be actively
        // wrong there, rebinding the session's real control channel by
        // accident. Point at `session:` instead for this one.
        const msg = cmd === 'setguiinfochannel'
          ? "❌ Pass `session:<id>` explicitly — e.g. `/setguiinfochannel session:bot1` — since this command is usually run in a dedicated channel that was never meant to be that session's main one. Run `/sessions` to see your session IDs."
          : "❌ This channel isn't bound to a session yet. Run `/newsession id:<name>` or `/setchannel session:<id>` here first, or pass `session:` explicitly.";
        await safeReply({ content: msg, ephemeral: true });
        return;
      }
      const { bot, inputHandler } = runtime.sessions.get(sessionId);

      switch (cmd) {
        case 'join': {
          const address = interaction.options.getString('address', true);
          const port = interaction.options.getInteger('port') || undefined;
          const version = interaction.options.getString('version') || undefined;
          await interaction.deferReply();
          const result = await bot.joinServer(address, port, version);
          if (result.ok) {
            const vi = bot.protocol?.getVersionInfo?.();
            const viText = vi?.active
              ? ` (version ${vi.active} — ${vi.mode === 'manual' ? 'manual' : `auto via ${vi.source}`})`
              : (version ? ` (version ${version})` : '');
            await safeReply(`✅ **${sessionId}** connected to **${address}:${port || bot.config.server.port}**${viText}`);
          } else {
            await safeReply(`❌ **${sessionId}** failed to connect: ${result.error}`);
          }
          break;
        }

        case 'leave': {
          await interaction.deferReply();
          await bot.leaveServer();
          await safeReply(`👋 **${sessionId}** left the server. Auto-reconnect paused — use \`/join\` or \`/reconnect\` to come back.`);
          break;
        }

        case 'status': {
          await safeReply({ embeds: [buildStatusEmbed(sessionId, bot, inputHandler)] });
          break;
        }

        case 'reconnect': {
          await interaction.deferReply();
          await inputHandler.handle('.reconnect', { source: 'discord' });
          await safeReply(`🔄 **${sessionId}** reconnecting...`);
          break;
        }

        case 'say': {
          // Raw message content only — never prefix the Discord author's
          // name/tag onto it, so what shows up in-game is exactly what was
          // typed, nothing more. For `.` bot-commands (.sell, .hit, .afk,
          // etc.) also capture and post their console output back here —
          // same as typing directly in the channel — so e.g. `/say
          // message:.sell on` actually shows "Auto-sell ENABLED" instead of
          // just echoing back what was sent with no way to tell if it worked.
          const message = interaction.options.getString('message', true);
          const isBotCommand = message.trim().startsWith('.');
          let output = '';
          if (isBotCommand) {
            output = await runWithCapturedOutput(() => inputHandler.handle(message, { source: 'discord' }));
          } else {
            await inputHandler.handle(message, { source: 'discord' });
          }
          await safeReply(`✉️ **${sessionId}** sent: \`${message}\``);
          if (output) {
            for (const chunk of chunkText(output)) {
              try { await interaction.followUp(chunk.length ? `\`\`\`\n${chunk}\n\`\`\`` : chunk); } catch (e) { logger.warn?.(`Failed to send /say command output: ${e.message}`); }
            }
          }
          break;
        }

        case 'setjoincommand': {
          const command = interaction.options.getString('command', true);
          data = sessionsStore.setAutoJoinCommand(data, sessionId, command);
          sessionsStore.save(data, logger);
          await safeReply(`✅ **${sessionId}** will now auto-run \`${command}\` ~${AUTO_JOIN_DELAY_MS / 1000}s after every connect and every auto-reconnect. Use \`/autojoin action:off\` to pause it without losing this.`);
          break;
        }

        case 'autojoin': {
          const action = interaction.options.getString('action', true);
          const existing = data.sessions[sessionId]?.autoJoinCommand;
          if (action === 'on' && !existing?.command) {
            await safeReply({ content: `❌ **${sessionId}** has no auto-join command saved yet. Set one first with \`/setjoincommand\`.`, ephemeral: true });
            break;
          }
          data = sessionsStore.setAutoJoinEnabled(data, sessionId, action === 'on');
          sessionsStore.save(data, logger);
          await safeReply(action === 'on'
            ? `✅ Auto-join is now **ON** for **${sessionId}**: \`${data.sessions[sessionId].autoJoinCommand.command}\``
            : `⏸️ Auto-join is now **OFF** for **${sessionId}** (command kept, not deleted).`);
          break;
        }

        case 'sellgui': {
          const action = interaction.options.getString('action', true);
          if (action === 'on') {
            const cfg = bot.automation.getSellGuiConfig?.();
            if (!cfg?.clickSlots?.length) {
              await safeReply({ content: `❌ **${sessionId}** has no click slots configured yet. Set them first with \`/setsellclicks slots:13,0\` (use \`/guiinfo\` to find the right numbers).`, ephemeral: true });
              break;
            }
            bot.automation.setSellGui(true);
            data = sessionsStore.setSellGuiEnabled(data, sessionId, true);
            sessionsStore.save(data, logger);
            await safeReply(`✅ **${sessionId}**: /sellgui is now **ON** — clicking [${cfg.clickSlots.join(', ')}] every cycle (${cfg.delayMs}ms between clicks). Auto-resumes after reconnects and restarts every 15 min as a safety net.`);
          } else {
            const cfg = bot.automation.getSellGuiConfig?.();
            bot.automation.setSellGui(false);
            data = sessionsStore.setSellGuiEnabled(data, sessionId, false);
            sessionsStore.save(data, logger);
            const stats = cfg
              ? ` (this run: ${cfg.totalSuccessCycles}/${cfg.totalCycles} cycles succeeded, ${cfg.totalItemsMoved} item(s) moved${cfg.lastError ? `, last error: ${cfg.lastError}` : ''})`
              : '';
            await safeReply(`⏸️ **${sessionId}**: /sellgui is now **OFF** (click slots kept, not deleted).${stats}`);
          }
          break;
        }

        case 'setsellclicks': {
          const raw = interaction.options.getString('slots', true);
          const delayMs = interaction.options.getInteger('delayms') ?? undefined;
          const slots = raw.split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isInteger(n) && n >= 0);
          if (!slots.length) {
            await safeReply({ content: '❌ Couldn\'t parse any valid slot numbers from that — expected something like `13,0`.', ephemeral: true });
            break;
          }
          const applied = bot.automation.setSellGuiClicks(slots, delayMs);
          data = sessionsStore.setSellGuiConfig(data, sessionId, applied.clickSlots, applied.delayMs);
          sessionsStore.save(data, logger);
          // Proactive check: if a GUI happens to be open right now, warn
          // immediately about any slot that's empty, instead of only
          // finding out once the loop is running and failing silently.
          const validation = bot.automation.validateSellGuiSlots?.(applied.clickSlots);
          let note = '';
          if (validation?.checked && validation.warnings.length) {
            note = `\n⚠️ ${validation.warnings.join('; ')} — double check with \`/guiinfo\`.`;
          } else if (!validation?.checked) {
            note = '\nℹ️ No GUI is open right now, so these slots couldn\'t be checked yet — they\'ll be validated live once /sellgui runs.';
          }
          await safeReply(`✅ **${sessionId}**: click sequence set to [${applied.clickSlots.join(', ')}], ${applied.delayMs}ms between clicks. Run \`/sellgui action:on\` if it isn't already running.${note}`);
          break;
        }

        case 'guiinfo': {
          const action = interaction.options.getString('action');
          if (action) {
            const enabled = action === 'on';
            data = sessionsStore.setGuiInfoEnabled(data, sessionId, enabled);
            sessionsStore.save(data, logger);
            const chan = data.sessions[sessionId]?.guiInfo?.channelId;
            await safeReply(enabled
              ? `✅ **${sessionId}**: GUI auto-announce is now **ON**${chan ? ` (going to <#${chan}>)` : ' (in this session\'s main channel — use /setguiinfochannel to send it elsewhere)'}.`
              : `⏸️ **${sessionId}**: GUI auto-announce is now **OFF**. Manual \`/guiinfo\` still works.`);
            break;
          }

          let dump = bot.automation.sellGuiDebugDump?.() || { open: false, slots: [] };
          if (!dump.open) {
            // Nothing open right now — fall back to the last GUI this
            // session saw (from the auto-detect open/content/close
            // wiring), so this command is still useful after a GUI has
            // already closed by the time you get to run it.
            const last = lastGuiInfo.get(sessionId);
            if (last) dump = { ...last, stale: true };
          }
          await safeReply(buildGuiDumpReply(sessionId, dump));
          break;
        }

        case 'setguiinfochannel': {
          data = sessionsStore.setGuiInfoChannel(data, sessionId, interaction.channelId);
          sessionsStore.save(data, logger);
          await safeReply(`✅ **${sessionId}**: GUI auto-announcements (when turned on with \`/guiinfo action:on\`) will be sent to this channel.`);
          break;
        }

        case 'debug': {
          const mode = interaction.options.getString('mode', true);
          const target = { address: bot.config.server?.address, port: bot.config.server?.port };
          if (mode === 'on') {
            diagnostics.setDebug(sessionId, true);
            diagnostics.record(sessionId, 'Debug mode ON');
            diagnostics.postReport(sessionId, { ...target, title: 'Debug ON — environment check' }, { force: true, level: 'info' });
            await safeReply(`🔧 **${sessionId}**: debug is **ON**. Every connection step is now posted live in the logs channel${data.logsChannelId ? ` (<#${data.logsChannelId}>)` : ' — ⚠️ but no logs channel is set yet: run `/setlogschannel` in the channel where you want it'}. Turn off: \`/debug mode:off\`.`);
          } else if (mode === 'off') {
            diagnostics.setDebug(sessionId, false);
            await safeReply(`🔧 **${sessionId}**: debug is **OFF** (failures still post a report automatically).`);
          } else {
            const lastReason = bot.state?.reconnect?.lastDisconnectReason;
            const text = diagnostics.buildReport(sessionId, {
              ...target, title: 'Connection report (requested)',
              error: lastReason ? new Error(String(lastReason)) : undefined,
            });
            if (data.logsChannelId) logBus.emit('info', { sessionId, message: text, at: Date.now() });
            await safeReply({ embeds: [new EmbedBuilder().setTitle(`🔍 Debug report — ${sessionId}`).setDescription(text).setColor(0xf1c40f)] });
          }
          break;
        }

        case 'macro': {
          await macroCmds.handleMacro({ interaction, bot, sessionId, safeReply });
          break;
        }

        case 'inv': { // [inv-command]
          await invCmd.handleInv({ interaction, bot, sessionId, guiInfoChannelId: data.sessions[sessionId]?.guiInfo?.channelId, safeReply });
          break;
        }

        case 'guiclick': {
          const target = interaction.options.getString('action') || 'gui';
          const slot = interaction.options.getInteger('slot', true);
          const command = interaction.options.getString('command');
          const delayMs = interaction.options.getInteger('delayms') ?? 1000;
          const dryRun = interaction.options.getBoolean('dryrun') ?? false;
          await interaction.deferReply();
          const clickStartedAt = Date.now();
          const guiSig = (d) => (d && d.open ? JSON.stringify([d.windowId, (d.slots || []).map((x) => [x.slot, x.label || x.name])]) : 'closed');
          const guiBefore = guiSig(bot.automation.sellGuiDebugDump?.());
          // The whole "run command → wait → click" sequence runs with priority
          // over a loop macro: the loop pauses, this finishes, the loop resumes.
          // (A dry run only inspects, so it never pauses anything.)
          const sequence = async () => {
            if (command) {
              await inputHandler.handle(command, { source: 'discord' });
              await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
            return target === 'inv'
              ? bot.automation.invClick(slot, { dryRun, noInterrupt: true })
              : bot.automation.guiClick(slot, { dryRun, noInterrupt: true });
          };
          let result;
          try {
            result = dryRun ? await sequence() : await bot.automation.runExclusive('/guiclick', sequence);
          } catch (e) {
            await safeReply(`❌ **${sessionId}**: running \`${command}\` failed: ${e.message}`);
            break;
          }
          const ran = command ? `ran \`${command}\`, waited ${delayMs}ms, ` : '';
          if (target === 'inv') {
            const what = result.label ? `"${result.label}"${result.count > 1 ? ` x${result.count}` : ''}` : '';
            if (result.dryRun) {
              await safeReply(`🔍 **${sessionId}** (dry run — nothing used): ${ran}inventory slot **${slot}** has ${result.ok ? what : `nothing usable (${result.error})`}.`);
            } else if (result.ok) {
              await safeReply(`✅ **${sessionId}**: ${ran}used inventory slot **${slot}** ${what}${result.moved ? ` (moved to hotbar slot ${result.hotbarSlot} first)` : ''}.`);
            } else {
              await safeReply(`❌ **${sessionId}**: ${ran}inventory use failed — ${result.error || 'unknown reason'}`);
            }
            // Using an item (e.g. server selector) usually opens a GUI — give it
            // a moment, then show it so the next /guiclick action:gui is easy.
            if (!dryRun && result.ok) {
              await new Promise((resolve) => setTimeout(resolve, 1200));
              try {
                // The auto GUI log already printed this GUI? Then don't print it twice.
                if ((lastGuiAnnouncedAt.get(sessionId) || 0) >= clickStartedAt) break;
                const dump = bot.automation.sellGuiDebugDump?.() || { open: false, slots: [] };
                if (dump.open) await followUpGuiDump(interaction, sessionId, dump, 'GUI opened by item', data.sessions[sessionId]?.guiInfo?.channelId);
              } catch (e) {
                logger.warn?.(`guiclick inv follow-up dump failed: ${e.message}`);
              }
            }
            break;
          }
          if (result.dryRun) {
            await safeReply(`🔍 **${sessionId}** (dry run — nothing was clicked): ${ran}slot **${slot}** currently has ${result.ok ? `"${result.label}"${result.count > 1 ? ` x${result.count}` : ''}` : `no clickable item (${result.error})`}.`);
          } else if (result.ok) {
            await safeReply(`✅ **${sessionId}**: ${ran}clicked slot **${slot}**${result.label ? ` ("${result.label}")` : ''}.`);
          } else {
            await safeReply(`❌ **${sessionId}**: ${ran}click failed — ${result.error || 'unknown reason'}`);
          }
          // Always follow up with what the GUI looks like right after the
          // click, whether it succeeded or not — this is the "detail" of
          // what's actually open, same format as /guiinfo, so you can
          // immediately see the result (new GUI opened, slots refreshed,
          // still the same menu, etc.) without a separate command. Skipped
          // for dry runs since nothing changed.
          if (!dryRun) {
            try {
              // Give a GUI the click opened a moment to arrive; if the auto GUI
              // log already printed it, don't print the same GUI a second time.
              await new Promise((resolve) => setTimeout(resolve, 1200));
              if ((lastGuiAnnouncedAt.get(sessionId) || 0) >= clickStartedAt) break;
              const dump = bot.automation.sellGuiDebugDump?.() || { open: false, slots: [] };
              if (guiSig(dump) === guiBefore) break; // same GUI as before the click — nothing new to show
              await followUpGuiDump(interaction, sessionId, dump, 'GUI after click', data.sessions[sessionId]?.guiInfo?.channelId);
            } catch (e) {
              logger.warn?.(`guiclick follow-up dump failed: ${e.message}`);
            }
          }
          break;
        }

        default:
          await safeReply({ content: 'Unknown command.', ephemeral: true });
      }
    } catch (e) {
      logger.error(`Discord command "${cmd}" failed: ${e && e.message || e}`);
      await safeReply({ content: `❌ Error: ${e && e.message || e}` });
    } finally {
      if (!responded) {
        // Should be unreachable given the try/catch above, but this is the
        // hard backstop against ever leaving an interaction stuck on
        // "thinking" — always resolve it one way or another.
        await safeReply({ content: '❌ Something went wrong and no specific error was captured.' });
      }
    }
  });

  // ── Chat bridge: typed messages in a session-bound channel ─────────────
  client.on(Events.MessageCreate, async (msg) => {
    if (msg.author.bot) return;
    const sessionId = sessionsStore.sessionForChannel(data, msg.channelId);
    if (!sessionId || !runtime.sessions.has(sessionId)) return; // unbound channel — ignore entirely
    if (!msg.content || !msg.content.trim()) return;

    if (!hasControlRole(msg, controlRoleId)) {
      try { await msg.react('⛔'); } catch {}
      return;
    }

    const { inputHandler } = runtime.sessions.get(sessionId);
    let ok = false;
    let output = '';
    const isBotCommand = msg.content.trim().startsWith('.');
    try {
      // Raw content only, exactly as typed — no Discord username/tag is ever
      // prefixed onto what reaches the game. For `.` bot-commands (.afk,
      // .status, .auto, etc.) also capture their console output and post it
      // back here — those handlers were written for the local terminal and
      // only ever printed to console.log, so without this capture their
      // result never reached Discord at all, only Render's raw logs.
      if (isBotCommand) {
        output = await runWithCapturedOutput(() => inputHandler.handle(msg.content, { source: 'discord' }));
      } else {
        await inputHandler.handle(msg.content, { source: 'discord' });
      }
      ok = true;
    } catch (e) {
      logger.warn(`Discord bridge (${sessionId}) failed to handle "${msg.content}": ${e && e.message || e}`);
    }
    try { await msg.react(ok ? '✅' : '❌'); } catch {}
    if (output) {
      for (const chunk of chunkText(output)) {
        try { await msg.channel.send(chunk.length ? `\`\`\`\n${chunk}\n\`\`\`` : chunk); } catch (e) { logger.warn?.(`Failed to send command output: ${e.message}`); }
      }
    }
  });

  // ── Flush per-session chat buffers + error buffer ───────────────────────
  const channelCaches = {};
  const fetchTries = {};
  const gaveUp = {};
  const pending = {};

  async function sendToChannel(channelId, chunks) {
    if (gaveUp[channelId]) return;
    const toSend = (pending[channelId] || []).concat(chunks);
    pending[channelId] = [];
    if (!toSend.length) return;

    let cache = channelCaches[channelId];
    if (!cache) {
      try {
        cache = client.channels.cache.get(channelId) || await client.channels.fetch(channelId);
        channelCaches[channelId] = cache;
        fetchTries[channelId] = 0;
      } catch {
        cache = null;
      }
      if (!cache) {
        fetchTries[channelId] = (fetchTries[channelId] || 0) + 1;
        if (fetchTries[channelId] >= MAX_FETCH_TRIES) {
          gaveUp[channelId] = true;
          logger.warn(`Discord control: channel ${channelId} unreachable after ${MAX_FETCH_TRIES} tries — dropping mirror output`);
        } else {
          pending[channelId] = toSend;
        }
        return;
      }
    }

    for (let i = 0; i < toSend.length; i++) {
      try {
        await cache.send(toSend[i]);
      } catch (e) {
        logger.warn(`Discord control: send failed for channel ${channelId}: ${e && e.message || e}`);
        pending[channelId] = toSend.slice(i);
        channelCaches[channelId] = null;
        break;
      }
    }
  }

  const timer = setInterval(async () => {
    // Extra safety net: with unhandledRejection now exiting the whole
    // process (see main.js — this is what fixes Discord silently going
    // offline while Render stays "live"), this loop running every 1.5s
    // must never let anything escape uncaught, or a single edge case here
    // would crash-loop the entire bot. Every function called below is
    // already individually defensive, but this wrapper is cheap insurance.
    try {
      if (!client.isReady()) return;
      for (const [sessionId, buf] of buffers) {
        if (!buf.length) continue;
        const channelId = sessionsStore.channelForSession(data, sessionId);
        const joined = buf.join('\n');
        buf.length = 0;
        if (!channelId) continue; // no channel bound yet — drop quietly
        await sendToChannel(channelId, chunkText(joined));
      }
      for (const [sessionId, buf] of guiInfoBuffers) {
        if (!buf.length) continue;
        const joined = buf.join('\n');
        buf.length = 0;
        // Prefer /setguiinfochannel's channel; fall back to the session's main channel.
        const channelId = data.sessions[sessionId]?.guiInfo?.channelId || sessionsStore.channelForSession(data, sessionId);
        if (!channelId) continue;
        await sendToChannel(channelId, chunkText(joined));
      }
      await flushErrors();
    } catch (e) {
      logger.warn?.(`Discord control: flush loop tick failed (recovered): ${e && e.message || e}`);
    }
  }, FLUSH_MS);
  timer.unref();

  try {
    if (!token || !token.trim()) {
      logger.error('❌ DISCORD_TOKEN is empty/missing — set it in your .env file (local) or the Environment tab (Render), then restart.');
    }
    client.login(token).catch((e) => {
      readyReceived = true; // stop the "still waiting" repeats — this is a definite failure, not a slow connect
      clearInterval(waitingTimer);
      const msg = e && e.message || String(e);
      if (/invalid token|token.*invalid/i.test(msg)) {
        logger.error('❌ DISCORD_TOKEN is wrong. Go to https://discord.com/developers/applications → your app → Bot → Reset Token, copy the new one, and update it in .env (local) or Render\'s Environment tab.');
      } else if (/disallowed intents|privileged intent/i.test(msg)) {
        logger.error('❌ Discord rejected the connection over intents — go to your app\'s Bot tab and enable "MESSAGE CONTENT INTENT", then restart.');
      } else {
        logger.error('❌ Discord control login failed: ' + msg);
      }
    });
  } catch (e) {
    readyReceived = true;
    clearInterval(waitingTimer);
    logger.error('❌ Discord control login threw: ' + (e && e.message || e));
  }

  return { client, restoreAllSessions, createSession, removeSession };
}

module.exports = {
  buildCommands, startDiscordControl };
