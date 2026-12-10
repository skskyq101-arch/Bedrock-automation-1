'use strict';

/**
 * main.js — BedrockBot entry point v3
 *
 * Auth is now handled entirely by bedrock-protocol (prismarine-auth).
 * On first run, it shows a device code URL. After login, tokens are
 * cached in .auth_cache/<sessionId>/ and reused automatically.
 *
 * A "session" = one BedrockBot instance = one Microsoft login + one server
 * connection + one Discord channel. Sessions are created live from Discord
 * with /newsession — there's no env var that defines one. A session can
 * only be connected to one server at a time (same as normal Bedrock login)
 * — /join on an already-connected session disconnects it first, then
 * connects to the new target.
 */

// Loads .env into process.env for local runs (VS Code, terminal, etc.) —
// harmless no-op on Render/hosts that inject env vars directly (no .env
// file there for it to find). Safe to call even when start.js's supervisor
// already loaded it in the parent process — dotenv never overwrites a
// value that's already set in process.env.
require('dotenv').config();

const { ConfigManager }         = require('./config');
const { StateManager }          = require('./state');
const { BedrockProtocolClient } = require('./protocol');
const { ReconnectStateMachine } = require('./reconnect');
const { Logger }                = require('./utils');
const { GameplayController }    = require('./gameplay');
const { createAutomation }      = require('./automation');
const { restoreFromEnv, dumpToEnvValue, cacheDir } = require('./auth_cache_sync');
const { reportError }           = require('./discord/log_bus');
const diagnostics               = require('./diagnostics');

class BedrockBot {
  /**
   * @param {string|null} configPath - optional legacy config.js file
   * @param {{id:string, username:string, server:{address:string,port:number}|null}|null} sessionDef
   *   - identifies this instance. Leave null for the old single-session
   *     behaviour (id defaults to "bot1").
   */
  constructor(configPath = null, sessionDef = null) {
    this.id = sessionDef?.id || 'bot1';
    this.configManager = new ConfigManager();
    // No config.js file needed by default — everything comes from env vars
    // (see .env.example). An explicit path still works for advanced/legacy use.
    this.config = configPath
      ? this.configManager.load(configPath)
      : this.configManager.loadFromEnv();
    // Sessions are created idle by default (no MC_SERVER_ADDRESS env var
    // exists anymore) — they wait for /join. An explicit legacy config file
    // path still auto-connects, for backward compatibility.
    this.autoConnect = configPath ? true : false;

    if (sessionDef) {
      // Per-session username + auth cache folder, always keyed by sessionId
      // so every session's login is fully independent of every other's.
      this.config.auth.username = sessionDef.username || this.id;
      this.config.auth.profilesFolder = cacheDir(this.id);
      if (sessionDef.server?.address) {
        this.config.server.address = sessionDef.server.address;
        this.config.server.port = sessionDef.server.port || this.config.server.port;
        this.autoConnect = true;
      }
    }

    // Captured once, before any /join ever runs — this is what joinServer()
    // resets to whenever a join doesn't specify its own version override,
    // instead of leaking a previous server's override into the next one.
    this._defaultVersion = this.config.server.version;

    this.logger    = new Logger({ ...this.config, instanceLabel: this.id });
    this.state     = new StateManager();
    this.protocol   = null;
    this.reconnect  = null;
    this.gameplay   = null;
    this.automation = null;
    this.running    = false;
    // Set while a Discord /leave or /join is in flight so the ordinary
    // kicked/disconnected handler doesn't race it into an unwanted auto-reconnect.
    this._manualLeave = false;
  }

  async start() {
    this.logger.info('Starting Bedrock-Bot v3.0.0');

    // Restore .auth_cache/<id>/ from MC_AUTH_CACHE_B64_<ID> (if set) BEFORE
    // anything touches the auth flow — this is what lets a Render Free plan
    // (no persistent disk) skip the Microsoft login after the first one.
    // Failures are reported to the Discord logs channel (see auth_cache_sync.js).
    restoreFromEnv(this.id, this.logger);

    // Build protocol client (uses bedrock-protocol internally). Built
    // unconditionally — even with no server configured yet — so /join and
    // .join have something ready to connect with the moment they're used.
    this.protocol = new BedrockProtocolClient(this.config, this.state);
    this.protocol.sessionId = this.id;   // lets diagnostics label events with the session
    this.gameplay = new GameplayController(this.config, this.protocol, this.state);
    this.automation = createAutomation(this.config, this.state, this.protocol);
    this._wireProtocolEvents();

    // Reconnect state machine
    this.reconnect = new ReconnectStateMachine(
      this.config, this.state, this.protocol, {}
    );
    this._wireReconnectEvents();

    if (!this.autoConnect) {
      this.logger.info('No server set yet — waiting for /join (Discord) or .join <ip> [port] (terminal).');
      return;
    }

    this.logger.info(`Target: ${this.config.server.address}:${this.config.server.port}`);
    this.logger.info(`Version: ${this.config.server.version || 'latest'}  Auth: ${this.config.auth.mode}`);

    // Connect (bedrock-protocol will show device code if first run)
    try {
      await this.protocol.connect();
      this.running = true;
      this.logger.info('Bot is now playing!');
    } catch (err) {
      this.logger.error(`Connection failed: ${err.message}`);
      this.state.setDisconnectReason(err.message);
      diagnostics.postReport(this.id, { error: err, address: this.config.server.address, port: this.config.server.port, title: 'Initial connect failed' });
      if (this.config.reconnect?.enabled) {
        await this.reconnect.trigger('initial connect failed');
      }
    }
  }

  _wireProtocolEvents() {
    this.protocol.on('connected', () => {
      this.logger.info('RakNet connected — login sequence starting');
    });

    this.protocol.on('loggedIn', () => {
      this.logger.info('Login accepted by server');
    });

    this.protocol.on('spawn', () => {
      this.logger.info('✓ Player spawned — ready to play!');
      if (this.automation && !this.automation.isActive()) {
        this.automation.start();
        const active = this.automation.scheduler.getRegisteredActions();
        if (active.length) this.logger.info(`Automation started: ${active.join(', ')}`);
      }
      // Print the auth-cache blob once per process, right after the first
      // successful spawn — this is the value to copy into
      // MC_AUTH_CACHE_B64_<ID> on Render Free (no persistent disk) so the
      // next restart skips login.
      if (!this._authDumped) {
        this._authDumped = true;
        setTimeout(() => dumpToEnvValue(this.id, this.logger), 1000); // let token files finish writing
      }
    });

    this.protocol.on('gameStart', () => {
      this.logger.info('START_GAME received');
    });

    this.protocol.on('chat', ({ sender, message }) => {
      if (!this._cliAttached) {
        const from = sender || 'server';
        const text = String(message || '').replace(/§./g, '');
        this.logger.info(`[CHAT] <${from}> ${text}`);
      }
    });

    this.protocol.on('kicked', ({ message }) => {
      this.logger.warn(`Kicked: ${message}`);
      this._handleDisconnect(message);
    });

    this.protocol.on('disconnected', (info) => {
      this.logger.warn(`Disconnected: ${info.reason}`);
      this._handleDisconnect(info.reason);
    });

    this.protocol.on('error', (err) => {
      // Filter out harmless NBT packet-decode errors that spam the log.
      // These come from server-sent chunk/entity/level packets that bedrock-protocol
      // cannot fully parse on this version. They are non-fatal — the connection stays
      // alive. Tags 103 ('g') and 116 ('t') are ASCII bytes misread as NBT tag IDs.
      const msg = err.message || '';
      const isNbtNoise = (
        /Invalid tag:\s*\d+\s*>\s*\d+/.test(msg) ||
        /Missing characters in string/.test(msg) ||
        /Read error for undefined/.test(msg)
      );
      if (!isNbtNoise) {
        this.logger.error(`Protocol error: ${msg}`);
      }
    });

    this.state.on('statsUpdate', ({ health, hunger }) => {
      if (health <= 4) this.logger.warn(`Low health: ${health}/20`);
      if (hunger <= 4) this.logger.warn(`Low hunger: ${hunger}/20`);
    });
  }

  _wireReconnectEvents() {
    this.reconnect.on('reconnectScheduled', ({ delay, retryCount }) => {
      this.logger.info(`Reconnect attempt ${retryCount} in ${Math.round(delay / 1000)}s`);
    });

    this.reconnect.on('reconnecting', ({ retryCount }) => {
      this.logger.info(`Connecting... (attempt ${retryCount})`);
    });

    this.reconnect.on('reconnectSuccess', () => {
      this.logger.info('Reconnected successfully');
    });

    this.reconnect.on('maxRetriesReached', ({ retryCount }) => {
      // NOTE: the state machine never actually stops retrying (by design, so a
      // phone/host that was offline recovers by itself) — this fires ONCE at the
      // threshold. The old wording said "gave up", which was wrong and made it
      // look like the bot had stopped while it kept retrying in the background.
      this.logger.warn(`Still can't connect after ${retryCount} attempts — retrying in the background (capped backoff). Use /leave to stop, or fix the address/port and /join again.`);
      diagnostics.postReport(this.id, {
        error: new Error(`Still can't connect after ${retryCount} attempts (it keeps retrying in the background — use /leave to stop)`),
        address: this.config.server.address, port: this.config.server.port,
        title: 'Still not connecting',
      }, { force: true });
    });
  }

  _handleDisconnect(reason) {
    this.automation?.stop();
    if (this._manualLeave) {
      // /leave (or a /join mid-swap) already accounted for this disconnect —
      // don't let the ordinary auto-reconnect path re-trigger on top of it.
      return;
    }
    if (this.config.reconnect?.enabled && this.reconnect) {
      this.reconnect.trigger(reason);
    } else {
      this.running = false;
      this.logger.error('Reconnect disabled — stopping');
    }
  }

  /**
   * Discord /leave — disconnect and STAY in the process (unlike .quit, which
   * exits). Auto-reconnect is paused until /join or /reconnect is used.
   */
  async leaveServer() {
    this._manualLeave = true;
    this.reconnect?.stop();
    this.automation?.stop();
    if (this.protocol) await this.protocol.disconnect('Manual leave (Discord)');
    this.running = false;
    this._manualLeave = false;
    this.logger.info('Left the server (manual). Waiting for /join or /reconnect.');
  }

  /**
   * Discord /join <address> [port] — disconnect from whatever we're on (if
   * anything) and connect to a new target. Reuses the same protocol/gameplay/
   * automation/reconnect instances so this also works as "reconnect to a
   * DIFFERENT server" without restarting the process.
   */
  async joinServer(address, port, version) {
    this._manualLeave = true;
    this.reconnect?.stop();
    if (this.protocol?.isConnected?.()) {
      await this.protocol.disconnect('Switching servers (Discord /join)');
    }
    this._manualLeave = false;

    this.config.server.address = address;
    if (port) this.config.server.port = port;
    // BUG FIX: previously only set version when explicitly given, so a
    // one-off override (e.g. /join ... version:1.17.10 for an old server)
    // stuck around and silently got reused on the NEXT /join to a totally
    // different server that needed the real default — explains "it used to
    // join fine, now it doesn't" after using version: once. Always resolve
    // to either the explicit override or back to this session's original
    // default, never whatever was left over from a previous join.
    this.config.server.version = version || this._defaultVersion;

    try {
      await this.protocol.connect();
      this.running = true;
      this.logger.info(`Joined ${address}:${this.config.server.port}`);
      return { ok: true };
    } catch (err) {
      // A newer /join or a /leave cancelled this attempt on purpose — that is
      // not a failure, and must never start a reconnect on top of it.
      if (err.code === 'CONNECT_ABORTED') {
        this.logger.info(`Join cancelled: ${err.message}`);
        return { ok: false, error: 'Cancelled — a newer /join or /leave took over.' };
      }
      const hint = this._connectHint(err);
      this.logger.error(`Join failed: ${err.message}${hint}`);
      this.state.setDisconnectReason(err.message);
      diagnostics.postReport(this.id, { error: err, address, port: this.config.server.port, title: '/join failed' }, { force: true });
      if (this.config.reconnect?.enabled) await this.reconnect.trigger('join failed');
      return { ok: false, error: `${err.message}${hint}` };
    }
  }

  /**
   * Human hint appended to connect failures. "Connect timed out" means the
   * server never answered the RakNet handshake over UDP — usually a wrong
   * port (25565 is Java's default; Bedrock is normally 19132), a server that
   * is offline, or a host/network that blocks outbound UDP.
   */
  _connectHint(err) {
    const msg = String(err?.message || err);
    const port = Number(this.config.server?.port) || 19132;
    if (err?.nethernetError) {
      return ' — hint: RakNet AND NetherNet both failed (details in the logs-channel report). If the server needs NetherNet, the host must allow outbound UDP (WebRTC); for a RakNet server check the UDP path (firewall/VPN/blocked host IP).';
    }
    if (err?.code === 'NO_ANSWER') {
      return ' — hint: the server did not answer at all. Causes: server offline, wrong port, or the server blocks your bot\'s IP (common for cloud hosts like Render). Join the same address from Minecraft on your phone; then run the bot from your own PC to compare.';
    }
    if (/timed? ?out/i.test(msg)) {
      return port === 25565
        ? ' — hint: port 25565 is the Java default; Bedrock servers usually use 19132. Double-check the port (and that the server is a Bedrock one).'
        : ' — hint: server not answering over UDP. Check the address/port, that the server is online, and that your host allows outbound UDP.';
    }
    return '';
  }

  stop() {
    // Concurrent shutdown paths (SIGINT + IPC 'disconnect', etc.) share one
    // in-flight stop instead of a second caller racing past a boolean guard
    // and exiting before the first stop's disconnect() actually finishes.
    if (!this._stopPromise) this._stopPromise = this._doStop();
    return this._stopPromise;
  }

  async _doStop() {
    this.running = false;
    this.automation?.stop();
    this.gameplay?.stop();
    this.reconnect?.stop();
    if (this.protocol) await this.protocol.disconnect('User stopped bot');
    this.logger.info('Bot stopped');
  }
}

module.exports = { BedrockBot };

if (require.main === module) {
  const { startKeepAliveServer } = require('./keepalive');

  const runtime = { sessions: new Map() }; // sessionId -> { bot, inputHandler }

  process.on('SIGINT', async () => {
    console.log('\nShutting down...');
    await Promise.all([...runtime.sessions.values()].map(({ bot }) => bot.stop()));
    process.exit(0);
  });

  process.on('unhandledRejection', (e) => {
    console.error('[Fatal] Unhandled rejection:', e?.message || e);
    reportError(null, `Unhandled rejection: ${e?.message || e}`);
    // BUG FIX: this used to just log and keep the process running. Per
    // Node's own guidance, the process is in an undefined state after
    // this — continuing risks corrupted internal state, which is exactly
    // what was causing "Render shows the service as live, but Discord
    // shows the bot offline": the HTTP keep-alive server is separate code
    // and kept responding fine, while the Discord gateway WebSocket could
    // silently die without discord.js's normal reconnect logic ever
    // re-triggering, since that logic runs on the same (now unstable)
    // process. start.js's supervisor exists specifically to restart this
    // process cleanly on exactly this kind of failure — so exit and let it,
    // rather than limping on. Waits briefly first so the reportError above
    // has a chance to actually reach the Discord logs channel (flushed on
    // a ~1.5s interval) instead of only ever showing up in Render's logs.
    setTimeout(() => process.exit(1), 2000);
  });

  process.on('uncaughtException', (e) => {
    console.error('[Fatal] Uncaught exception:', e?.message || e);
    reportError(null, `Uncaught exception: ${e?.message || e}`);
    setTimeout(() => process.exit(1), 2000);
  });

  (async () => {
    // Render (and similar hosts) need something bound to $PORT immediately, and
    // it gives UptimeRobot a URL to ping so the free tier doesn't spin down.
    // No-op locally (skips itself when $PORT isn't set).
    startKeepAliveServer(() => ({
      sessions: [...runtime.sessions.values()].map(({ bot }) => ({
        id: bot.id,
        connected: !!bot.protocol?.isConnected?.(),
        server: `${bot.config.server.address}:${bot.config.server.port}`,
      })),
    }));

    // Discord token/guild/role come from the shared env-driven base config —
    // read via a throwaway BedrockBot-less ConfigManager so we don't need a
    // session to exist yet just to boot Discord control.
    const { ConfigManager: CM } = require('./config');
    const sharedConfig = new CM().loadFromEnv();
    const token = process.env.DISCORD_TOKEN || sharedConfig.discord.token;

    if (!sharedConfig.discord?.enabled || !token) {
      console.warn('Discord disabled or DISCORD_TOKEN missing — nothing to control this process with. Set DISCORD_TOKEN as an env var.');
    } else {
      const { startDiscordControl } = require('./discord/control');
      const control = startDiscordControl({
        token,
        guildId: sharedConfig.discord.guildId || '',
        controlRoleId: process.env.DISCORD_CONTROL_ROLE_ID || '',
        runtime,
        BedrockBot,
        logger: console,
      });

      // Restore any sessions that existed before this restart (persisted to
      // .auth_cache/sessions.json — see sessions_store.js). Each one
      // reconnects to its last-known server automatically if it had one;
      // otherwise it comes back up idle, same as a brand new session.
      const restoredCount = await control.restoreAllSessions();
      if (restoredCount) {
        console.log(`[Startup] Restored ${restoredCount} session(s).`);
      } else {
        console.log('[Startup] No sessions yet — use /newsession from Discord to create one.');
      }
    }
  })().catch((e) => {
    console.error('[Startup error]', e.message);
    process.exit(1);
  });
}
