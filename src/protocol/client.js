'use strict';

/**
 * protocol/client.js — BedrockProtocolClient (bedrock-protocol backend)
 *
 * Uses bedrock-protocol for all transport/auth/login/encryption.
 * Our state machine, reconnect, and automation layers wrap on top.
 */

const EventEmitter  = require('events');
const bedrock       = require('bedrock-protocol');
const path          = require('path');
const dns           = require('dns').promises;
const { randomUUID } = require('crypto');
const { reportInfo } = require('../discord/log_bus');
const resolver      = require('./version_resolver');
const diagnostics   = require('../diagnostics');
const { attachHttpSignalling, probeServer } = require('./nethernet_http');

// Cloudflare's published proxy ranges (cloudflare.com/ips-v4). A game hostname that resolves
// here is behind Cloudflare's HTTP proxy, which does NOT forward Minecraft's UDP traffic
// (nor an arbitrary TCP port like 19132) — neither RakNet nor NetherNet can get through.
const CLOUDFLARE_V4 = ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15',
  '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'];
function isCloudflareIp(ip) {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(String(ip || ''));
  if (!m) return false;
  const n = ((+m[1] << 24) >>> 0) + (+m[2] << 16) + (+m[3] << 8) + +m[4];
  return CLOUDFLARE_V4.some((c) => {
    const [base, bits] = c.split('/');
    const b = base.split('.').map(Number);
    const bn = ((b[0] << 24) >>> 0) + (b[1] << 16) + (b[2] << 8) + b[3];
    const mask = bits === '0' ? 0 : (~0 << (32 - Number(bits))) >>> 0;
    return ((n & mask) >>> 0) === ((bn & mask) >>> 0);
  });
}

const clipMsg = (e, n = 260) => { const m = String(e?.message || e || ''); return m.length > n ? `${m.slice(0, n - 1)}…` : m; };

/**
 * Can switching transport (RakNet <-> NetherNet) plausibly fix this failure?
 * Yes for "never reached / handshake never finished"; no when the server was
 * reached and said no (kick, ban, whitelist), for auth problems, or aborts.
 */
function canSwitchTransport(err, from = 'raknet') {
  if (!err || err.code === 'CONNECT_ABORTED') return false;
  const msg = String(err.message || err);
  if (/^kicked/i.test(msg)) return false;
  if (from === 'nethernet') return true;            // NetherNet failed → RakNet always gets its chance
  if (err.code === 'VERSION_MISMATCH') return false;
  if (err.code === 'NO_ANSWER') return true;
  return /timed? ?out|never replied|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|Disconnected during login|Login did not complete|Connection closed before spawn|No answer|unreachable|connection (closed|lost)/i.test(msg);
}

// Single source of truth for "what version do we claim if nothing else was
// specified" — config/index.js deliberately does NOT hardcode its own
// version default anymore; it passes through 'latest', which resolves to
// this constant via _resolveVersion() below. Update ONLY this one constant
// when a new Minecraft Bedrock release needs a newer version string;
// previously this value drifted out of sync with two OTHER hardcoded
// defaults in config/index.js, which was the actual cause of "Outdated
// Bedrock client" kicks even when this file's own value was current.
const TESTED_LATEST_VERSION = '1.26.60';
const INPUT_TICK_INTERVAL_MS = 50;
const TICK_SYNC_INTERVAL_MS = 1000;
// After RakNet says "connected", the player must spawn within this long or the
// attempt is failed (so a silent version mismatch can't hang for 5 minutes).
const LOGIN_SPAWN_TIMEOUT_MS = Number.parseInt(process.env.LOGIN_SPAWN_TIMEOUT_MS, 10) || 120_000;
// Packet-decode errors seen before spawn that make us suspect a version mismatch.
const LOGIN_DECODE_ERROR_LIMIT = 3;

class BedrockProtocolClient extends EventEmitter {
  constructor(config, stateManager) {
    super();
    this.config  = config;
    this.state   = stateManager;
    this._client = null;
    this._connected = false;
    this._activeVersion = null;
    this._inputTimer = null;
    this._tickSyncTimer = null;
    this._clientTick = 0n;
    this._lastInputError = null;
    this._gameplayInput = null;
    // Input flags merged into every player_auth_input frame until cleared
    // (e.g. holding `using_item` true for the duration of an eat). Kept separate
    // from _gameplayInput so it never clobbers movement set by the gameplay layer.
    this._persistentInputData = {};
    this._pendingAuthFrames = [];
    this._pendingTeleportAck = false;
    this._nextStackRequestId = 1;
    // Currently-open server container (chest GUI etc.), or null. Populated from
    // container_open and kept in sync from inventory_content/inventory_slot.
    this._openContainer = null;
    // Bedrock client ItemStackRequest ids are odd negative, decrementing.
    this._nextSellRequestId = -1;
    // Real clients keep one stable origin uuid for the whole session — a
    // fresh random uuid on every single command is a client-fingerprint
    // anomaly no genuine client produces. Generated once per connect().
    this._commandOriginUuid = null;
    this._hasMoveCorrection = false;
    this._lastCorrectionAt = 0;
    this._lastCorrectionTick = null;
    this._lastCorrectionPosition = null;
    this._versionCache = new resolver.VersionCache();
    this._versionInfo = null;
    this._connectGen = 0;
    this._backendOverride = null;   // 'jsp-raknet' when native RakNet can't reach a server but plain UDP can
    this._connecting = false;
    this._loginDecodeErrors = 0;
    // Prevent unhandled error crashes — our _wireEvents adds specific handlers
    this.on('error', () => {});
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  async connect() {
    const { address, port, version } = this.config.server;
    let targetPort = port || 19132;

    // Only the NEWEST connect() may proceed. A /join (or /leave) that arrives
    // while an earlier attempt is still pinging/logging in used to start a
    // second flow in parallel — the two then destroyed each other's client and
    // the older one could even trigger a reconnect after a manual /leave.
    const gen = ++this._connectGen;
    this._abortPendingConnect('superseded by a newer connect');
    const stale = () => gen !== this._connectGen;
    const abortedErr = () => {
      const e = new Error('Connection attempt cancelled (a newer /join or /leave took over)');
      e.code = 'CONNECT_ABORTED';
      return e;
    };

    // Clean up any previous client
    this._destroyClient();

    // Reset per-session state so nothing leaks across reconnects
    this._openContainer = null;
    this._nextSellRequestId = -1;
    this._commandOriginUuid = randomUUID();

    this.state.setStatus('connecting');

    // ── Resolve hostname to IP ─────────────────────────────────────────────
    // jsp-raknet does NOT resolve DNS — it splits the hostname string by '.'
    // and writes garbage bytes in OCR2's server-address field, causing the
    // server to silently drop the packet. We must pass a real IPv4 address.
    let resolvedHost = address;
    try {
      const lookup = await dns.lookup(address, { family: 4 });
      resolvedHost = lookup.address;
      this._diag(`DNS ${address} → ${resolvedHost}`);
      // 443 is HTTPS: NetherNet signalling through Cloudflare works there (BattlePie).
      if (isCloudflareIp(resolvedHost) && targetPort !== 443) {
        const why = `\`${address}\` resolves to ${resolvedHost}, a **Cloudflare proxy** address. Cloudflare's proxy does not forward Minecraft Bedrock traffic (UDP / port ${targetPort}), so the bot cannot join through it — RakNet and NetherNet both fail. Use the server's real (origin) IP or its direct/"bedrock" hostname instead (ask the server staff, or check the server's website/Discord).`;
        this._diag(why.replace(/\*\*|`/g, ''), 'warn');
        this._nnReport('cloudflare', `⚠️ ${why}`);
      }
    } catch (e) {
      this._diag(`DNS lookup failed for ${address} (${e.message}) — using the name as-is`, 'warn');
    }

    if (stale()) throw abortedErr();
    const isReconnect = this._hasConnectedOnce === true;
    this._hasConnectedOnce = true;

    // ── Which transport(s), in which order ─────────────────────────────────
    // RakNet (UDP) is how most servers are joined. Bedrock 26.50+ servers that
    // dropped RakNet speak NetherNet (WebRTC, joined over HTTPS signalling on
    // the same port) — they accept the RakNet handshake then ignore every game
    // packet. server.transport / MC_SERVER_TRANSPORT:
    //   'auto' (default) — RakNet first, NetherNet if RakNet can't join. A quick
    //                      HTTPS probe puts NetherNet FIRST for servers that
    //                      announce it, and the transport that worked is
    //                      remembered per server.
    //   'raknet' | 'nethernet' — force one transport (the old behaviour for 'raknet').
    const map = resolver.getSupportedMap();
    const autoMode = !version || version === 'latest' || version === 'auto';
    let tSetting = String(this.config.server?.transport || process.env.MC_SERVER_TRANSPORT || 'auto').toLowerCase();
    if (!['auto', 'raknet', 'nethernet'].includes(tSetting)) tSetting = 'auto';

    let order;
    let probe = null;
    if (tSetting === 'raknet') order = ['raknet'];
    else if (tSetting === 'nethernet') order = ['nethernet'];
    else if (this._versionCache.getTransport?.(address, targetPort) === 'nethernet') order = ['nethernet', 'raknet'];
    else {
      probe = await probeServer(address, targetPort, Number.parseInt(process.env.NETHERNET_PROBE_TIMEOUT_MS, 10) || 2500);
      if (stale()) throw abortedErr();
      if (probe?.transportLayer === 2) {
        this._diag(`Server announces NetherNet (HTTPS /v1/join: ${probe.version || '?'}, protocol ${probe.protocol || '?'}) — trying NetherNet first`);
        order = ['nethernet', 'raknet'];
      } else {
        order = ['raknet', 'nethernet'];
      }
    }

    const common = { autoMode, map, address, resolvedHost, isReconnect, stale, abortedErr };
    let rakPlan = null;
    const getRakPlan = async () => {
      if (!rakPlan) {
        rakPlan = await this._planVersion({ address, resolvedHost, port: targetPort, requested: version, autoMode, map });
        if (stale()) throw abortedErr();
        // _planVersion may discover the real Bedrock port (e.g. 19132 when 25565 was typed).
        if (rakPlan.port) targetPort = rakPlan.port;
      }
      return rakPlan;
    };

    const errors = {};
    for (let i = 0; i < order.length; i++) {
      const transport = order[i];
      const next = order[i + 1];
      if (stale()) throw abortedErr();
      try {
        if (transport === 'raknet') {
          const plan = await getRakPlan();
          await this._runVersionAttempts({ ...common, transport, plan, port: targetPort });
        } else {
          // NetherNet has no RakNet ping: take the version from the HTTPS probe
          // (protocol number), else reuse the RakNet plan / cached version.
          const plan = rakPlan || (autoMode ? this._planVersionLight({ address, port: targetPort, map, probe: probe || await probeServer(address, targetPort) }) : await getRakPlan());
          await this._runVersionAttempts({ ...common, transport, plan, port: targetPort });
        }
        if (i > 0 && errors[order[0]]) {
          const first = order[0] === 'raknet' ? 'RakNet' : 'NetherNet';
          const now = transport === 'raknet' ? 'RakNet' : 'NetherNet';
          this._diag(`✓ Connected over ${now} after ${first} failed`);
          this._nnReport(`ok-${transport}`, `✅ **${this.config.auth?.username || 'bot'}** joined \`${address}:${targetPort}\` over **${now}** — ${first} had failed: ${clipMsg(errors[order[0]])}`, true);
        }
        return;
      } catch (err) {
        if (stale() || err.code === 'CONNECT_ABORTED') throw err.code === 'CONNECT_ABORTED' ? err : abortedErr();
        errors[transport] = err;
        const name = transport === 'raknet' ? 'RakNet' : 'NetherNet';

        if (!next || !canSwitchTransport(err, transport)) {
          if (transport === 'nethernet' && i > 0) {
            this._nnReport('nn-failed', `❌ **NetherNet also failed** for \`${address}:${targetPort}\`: ${clipMsg(err)}`);
          }
          throw this._combineTransportErrors(errors);
        }

        const nextName = next === 'raknet' ? 'RakNet' : 'NetherNet';
        this._diag(`${name} failed (${clipMsg(err)}) — trying ${nextName}`, 'warn');
        if (transport === 'raknet') {
          this._nnReport('switch', `⚠️ **RakNet could not join** \`${address}:${targetPort}\`: ${clipMsg(err)}\nTrying **NetherNet** now…`);
        } else {
          this._nnReport('nn-failed', `⚠️ **NetherNet failed** for \`${address}:${targetPort}\`: ${clipMsg(err)}\nFalling back to **RakNet**…`);
        }
        this._destroyClient();
        await new Promise((r) => setTimeout(r, 300));
        if (stale()) throw abortedErr();
      }
    }
  }

  /**
   * The "try a version, and if the server objects try its neighbour" loop for
   * ONE transport. For RakNet this is exactly the previous body of connect().
   */
  async _runVersionAttempts({ transport, plan, autoMode, map, address, resolvedHost, port, isReconnect, stale, abortedErr }) {
    const maxAttempts = autoMode
      ? (Number.parseInt(process.env.VERSION_MAX_ATTEMPTS, 10) || 6)
      : 1;
    const tried = new Set();
    let current = plan.primary;
    // Fallbacks are always ranked around the FIRST choice (not the last
    // failure), so an "unknown" mismatch alternates older/newer around it
    // instead of marching one way; a definite hint ("outdated client" →
    // newer) sticks for the following attempts.
    const anchor = plan.primary;
    let direction = 'unknown';
    let triedJsBackend = false;

    for (let attempt = 1; ; attempt++) {
      tried.add(current);
      if (stale()) throw abortedErr();
      try {
        await this._connectOnce({ version: current, resolvedHost, address, port, isReconnect, transport });
        // It worked — remember it for this host so the next join / a restart
        // with the server offline still starts from a known-good version
        // (and, for NetherNet, the transport that worked).
        this._versionCache.set(address, port, current, transport === 'raknet' ? this._backendOverride : null, transport === 'nethernet' ? 'nethernet' : null);
        this._versionInfo = { ...this._versionInfo, active: current, mode: autoMode ? 'auto' : 'manual', transport };
        return;
      } catch (err) {
        // Superseded / cancelled: never touch the client a newer attempt owns.
        if (stale() || err.code === 'CONNECT_ABORTED') throw err.code === 'CONNECT_ABORTED' ? err : abortedErr();
        // The server never answered natively: give the pure-JS RakNet backend
        // one chance with the same version before giving up.
        if (transport === 'raknet' && err.code === 'NO_ANSWER' && !triedJsBackend && this._backendOverride !== 'jsp-raknet') {
          triedJsBackend = true;
          this._backendOverride = 'jsp-raknet';
          this._diag('No answer from the native RakNet backend — retrying once with the pure-JS backend', 'warn');
          reportInfo(this.config.auth?.username, `ℹ️ No answer from \`${address}:${port}\` — retrying once with the pure-JS RakNet backend.`);
          this._destroyClient();
          await new Promise((r) => setTimeout(r, 300));
          if (stale()) throw abortedErr();
          attempt--;                     // same version, doesn't count as a version attempt
          tried.delete(current);
          continue;
        }
        const cls = autoMode ? resolver.classifyVersionFailure(err) : null;

        // A cached version that stopped working is stale — drop it.
        if (cls && transport === 'raknet' && plan.source === 'cache' && attempt === 1) {
          this._versionCache.forget(address, port);
        }
        if (!cls || attempt >= maxAttempts) throw err;

        if (cls.direction !== 'unknown') direction = cls.direction;
        const next = resolver
          .buildCandidates(map, anchor, { direction, max: 99 })
          .find((v) => !tried.has(v));
        if (!next) throw err;

        const label = transport === 'nethernet' ? ' (NetherNet)' : '';
        this._diag(`Version ${current} rejected${label} (${String(cls.reason).slice(0, 140)}) — retrying with ${next} (${direction})`, 'warn');
        reportInfo(this.sessionId || this.config.auth?.username, `⚠️ Version **${current}** didn't work on \`${address}\`${label} — trying **${next}** automatically.`);
        this._destroyClient();
        await new Promise((r) => setTimeout(r, 500));
        if (stale()) throw abortedErr();
        current = next;
      }
    }
  }

  /** Version plan with no RakNet pings (NetherNet): HTTPS probe → cached → default. */
  _planVersionLight({ address, port, map, probe = null }) {
    if (probe && (probe.protocol || probe.version)) {
      const m = resolver.mapToSupported(map, { version: probe.version, protocol: probe.protocol });
      if (m?.version) {
        this._versionInfo = { mode: 'auto', requested: null, active: m.version, source: 'ping', detected: probe.version || null, protocol: Number(probe.protocol) || null, libraryOutdated: !!m.libraryOutdated };
        if (m.libraryOutdated) {
          const why = `Server reports ${probe.version || 'a newer build'} (protocol ${probe.protocol}) but the installed bedrock-protocol only knows up to ${m.version}. Run: npm update bedrock-protocol minecraft-data`;
          this._diag(`⚠️ ${why}`, 'warn');
          reportInfo(this.config.auth?.username, `⚠️ ${why}`);
        }
        return { primary: m.version, source: 'ping', detected: probe.version || null };
      }
    }
    const cached = resolver.clampToSupported(map, this._versionCache.get(address, port));
    const fallback = resolver.clampToSupported(map, TESTED_LATEST_VERSION);
    const primary = cached?.version || fallback?.version || TESTED_LATEST_VERSION;
    const source = cached?.version ? 'cache' : 'default';
    this._versionInfo = { mode: 'auto', requested: null, active: primary, source, detected: null, protocol: null, libraryOutdated: false };
    return { primary, source, detected: null };
  }

  /** One error when both transports failed (a single error is returned unchanged). */
  _combineTransportErrors(errors) {
    const rak = errors.raknet;
    const nn = errors.nethernet;
    if (!rak || !nn) return rak || nn;
    const e = new Error(`RakNet: ${clipMsg(rak)} · NetherNet: ${clipMsg(nn)}`);
    e.code = rak.code || nn.code;
    e.raknetError = rak;
    e.nethernetError = nn;
    return e;
  }

  /** Note to the Discord logs channel; throttled per kind (60s) so reconnect loops can't spam it. */
  _nnReport(kind, message, force = false) {
    const now = Date.now();
    this._nnReportAt = this._nnReportAt || {};
    if (!force && now - (this._nnReportAt[kind] || 0) < 60_000) return;
    this._nnReportAt[kind] = now;
    reportInfo(this.sessionId || this.config.auth?.username, message);
  }

  /**
   * Decide which version to try FIRST. Returns { primary, source, detected }.
   * source: 'explicit' | 'ping' | 'cache' | 'default'
   */
  async _planVersion({ address, resolvedHost, port, requested, autoMode, map }) {
    // Manual: honour the request, but never throw "Unsupported version" for a
    // build that is merely newer/older than the library's table.
    this._backendOverride = null;
    if (!autoMode) {
      this._backendOverride = this._versionCache.getBackend?.(address, port) || null;
      const c = resolver.clampToSupported(map, requested);
      if (!c?.version) throw new Error(`Unsupported version "${requested}" — no bedrock-protocol data for it`);
      if (c.how !== 'exact') {
        this._diag(`Version ${requested} isn't in bedrock-protocol's table — using closest supported: ${c.version}`, 'warn');
      }
      this._versionInfo = { mode: 'manual', requested, active: c.version, source: 'explicit', detected: null, protocol: null, libraryOutdated: false };
      return { primary: c.version, source: 'explicit', detected: null };
    }

    // Auto: live ping first.
    const pong = await resolver.pingServer(bedrock, resolvedHost, port, {
      log: (m) => this._diag(`native ping: ${m}`),
    });
    if (pong) {
      const m = resolver.mapToSupported(map, { version: pong.version, protocol: pong.protocol });
      if (m.version) {
        this._diag(`Server answered ping: ${pong.version || '?'} (protocol ${pong.protocol || '?'}) → using ${m.version} [${m.how}]`);
        if (m.libraryOutdated) {
          const why = `Server reports ${pong.version || 'a newer build'} (protocol ${pong.protocol}) but the installed bedrock-protocol only knows up to ${m.version}. Run: npm update bedrock-protocol minecraft-data`;
          this._diag(`⚠️ ${why}`, 'warn');
          reportInfo(this.config.auth?.username, `⚠️ ${why}`);
        }
        this._versionInfo = { mode: 'auto', requested: null, active: m.version, source: 'ping', detected: pong.version || null, protocol: Number(pong.protocol) || null, libraryOutdated: m.libraryOutdated };
        return { primary: m.version, source: 'ping', detected: pong.version };
      }
    }

    // Native RakNet got no answer. Try plain UDP (different socket path): if THAT
    // answers, the server is fine and only raknet-native can't reach it from
    // this host, so use the pure-JS RakNet backend for this server.
    if (!pong) {
      const udp = await resolver.udpPingRetry(resolvedHost, port, { attempts: 2, timeout: 2500 });
      if (udp) {
        const m = resolver.mapToSupported(map, { version: udp.version, protocol: udp.protocol });
        this._backendOverride = 'jsp-raknet';
        const note = `Native RakNet got no answer from ${address}:${port}, but a plain UDP ping did (${udp.version || '?'}) — switching to the pure-JS RakNet backend for this server.`;
        this._diag(note, 'warn');
        reportInfo(this.sessionId || this.config.auth?.username, `ℹ️ ${note}`);
        if (m.version) {
          this._versionInfo = { mode: 'auto', requested: null, active: m.version, source: 'ping', detected: udp.version || null, protocol: Number(udp.protocol) || null, libraryOutdated: m.libraryOutdated, backend: 'jsp-raknet' };
          return { primary: m.version, source: 'ping', detected: udp.version };
        }
      }
    }

    // Nothing answered on this port. 25565 is JAVA's default port, so if that is
    // what was typed, check Bedrock's default (19132) on the same host — many
    // hosts run Geyser/Bedrock there — and use it when it answers.
    let altPort = null;
    if (port === 25565) {
      const probe = await resolver.pingServer(bedrock, resolvedHost, 19132, { attempts: 1, timeout: 2500, log: () => {} });
      if (probe) {
        altPort = 19132;
        const m = resolver.mapToSupported(map, { version: probe.version, protocol: probe.protocol });
        const note = `Nothing answered on port 25565 (Java's default), but a Bedrock server answered on **19132** — using that port. Use \`/join address:${address} port:19132\` to make it permanent.`;
        this._diag(note.replace(/\*\*|`/g, ''), 'warn');
        reportInfo(this.config.auth?.username, `⚠️ ${note}`);
        this.config.server.port = altPort;
        if (m.version) {
          this._versionInfo = { mode: 'auto', requested: null, active: m.version, source: 'ping', detected: probe.version || null, protocol: Number(probe.protocol) || null, libraryOutdated: m.libraryOutdated };
          return { primary: m.version, source: 'ping', detected: probe.version, port: altPort };
        }
      }
    }

    // Ping failed (server restarting, UDP hiccup, ping blocked): reuse what
    // last worked on this host before guessing.
    if (!this._backendOverride) this._backendOverride = this._versionCache.getBackend?.(address, port) || null;
    const cached = resolver.clampToSupported(map, this._versionCache.get(address, port));
    if (cached?.version) {
      this._diag(`No ping answer — using the last version that worked on ${address}:${port}: ${cached.version}`);
      this._versionInfo = { mode: 'auto', requested: null, active: cached.version, source: 'cache', detected: null, protocol: null, libraryOutdated: false };
      return { primary: cached.version, source: 'cache', detected: null };
    }

    const fallback = resolver.clampToSupported(map, TESTED_LATEST_VERSION);
    const primary = fallback?.version || TESTED_LATEST_VERSION;
    this._diag(`No ping answer (native + plain UDP) and no cached version — starting from ${primary} (will auto-adjust if the server objects)`);
    this._versionInfo = { mode: 'auto', requested: null, active: primary, source: 'default', detected: null, protocol: null, libraryOutdated: false };
    return { primary, source: 'default', detected: null };
  }

  /** One real connection attempt with one specific version. */
  _connectOnce({ version, resolvedHost, address, port, isReconnect, transport = 'raknet' }) {
    const authMode = this.config.auth?.mode || 'offline';
    // 'nethernet': Bedrock 26.50+ servers that dropped RakNet (they accept the
    // RakNet handshake, then ignore every game packet).
    const nethernet = transport === 'nethernet';

    const opts = {
      host:           resolvedHost,
      port,
      // Explicit, so bedrock-protocol >=3.61 doesn't probe both transports first.
      transport:      nethernet ? 'nethernet' : 'raknet',
      // networkId is a placeholder: HTTP signalling addresses the server by URL.
      ...(nethernet && { nethernet: { networkId: 1n } }),
      version,
      offline:        authMode !== 'microsoft',
      username:       this.config.auth?.username || 'BedrockBot',
      // prismarine-auth token cache (cached after first login).
      profilesFolder: this.config.auth?.profilesFolder || path.join(process.cwd(), '.auth_cache'),
      raknetBackend:  this._backendOverride || this.config.protocol?.raknetBackend || 'raknet-native',
      // We already pinged (and mapped the version) ourselves. bedrock-protocol's
      // own discovery ping is skipped, and — importantly — it must never
      // "follow" the port a server advertises in its pong: behind
      // Docker/Pterodactyl that is the INTERNAL port, not the public one the
      // person typed, and following it makes the connect time out.
      skipPing:       true,
      followPort:     false,
      // Raise bedrock-protocol's internal connect timeout to 30s
      connectTimeout: 30_000,
      // Honour the configured chunk radius (was previously ignored). The bot only
      // needs the chunks immediately around it to see item drops / the machine
      // working; a small radius means far less chunk decoding — big win on weak
      // phones. Lower `server.chunkRadius` in config to cut CPU/RAM on Termux.
      viewDistance:   this.config.server?.chunkRadius ?? 8,
      onMsaCode: (res) => {
        // Different bedrock-protocol/prismarine-auth versions shape this
        // callback's payload slightly differently — build the text
        // defensively so it's never "undefined" regardless of which
        // fields actually exist this version.
        const text = res?.message
          || (res?.verification_uri && res?.user_code
              ? `To sign in, open ${res.verification_uri} and enter the code ${res.user_code}`
              : JSON.stringify(res));
        console.log(`\n${text}\n`);
        // Also surface this in Discord's logs channel (/setlogschannel) —
        // otherwise the only place this link ever showed up was Render's
        // raw server logs, easy to miss. Throttled: a failing/expired auth
        // cache combined with fast reconnect retries could otherwise post
        // this on every single attempt (every few seconds), spamming the
        // channel with the same message repeatedly.
        const now = Date.now();
        if (!this._lastMsaCodeReportAt || now - this._lastMsaCodeReportAt > 120000) {
          this._lastMsaCodeReportAt = now;
          const who = this.config.auth?.username || 'this session';
          reportInfo(this.config.auth?.username, `🔑 Microsoft login needed for **${who}**:\n${text}`);
        }
      },
    };

    this._diag(`Connecting to ${address}:${port} [${opts.offline ? 'offline' : 'microsoft'}] v${opts.version} (${nethernet ? 'NetherNet over HTTPS signalling' : `RakNet: ${opts.raknetBackend}`})`);

    this._activeVersion = opts.version;
    this._connecting = true;
    this._loginDecodeErrors = 0;

    try {
      this._client = bedrock.createClient(opts);
      // ponytail: when the server is newer than minecraft-data (BattlePie runs
      // 26.70 = protocol 2259, minecraft-data stops at 1.26.60), advertise the
      // server's protocol number on top of the newest packet definitions.
      // Only safe while the packets we use are unchanged; drop it once
      // minecraft-data ships the real version. server.protocol forces it.
      const v = this._versionInfo;
      const proto = this.config.server?.protocol || (v?.libraryOutdated && version === v.active && v.protocol);
      if (proto) this._client.options.protocolVersion = proto;
      // `address` is the hostname (TLS SNI / certificate), not the resolved IP.
      if (nethernet) attachHttpSignalling(this._client, { host: address, port: opts.port });
    } catch (e) {
      // createClient validates the version synchronously — surface it as a
      // normal rejection so the caller's fallback/reconnect logic handles it.
      this._connecting = false;
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
    this._wireEvents();

    // Resolve when spawned, reject on error/kick/timeout
    const t0 = Date.now();
    return new Promise((resolve, reject) => {
      let settled = false;
      let outerTimer = null;
      let spawnWatchdog = null;
      let answerTimer = null;
      let gotPacket = false;

      const settle = (fn, val) => {
        if (settled) return;
        settled = true;
        this._connecting = false;
        clearTimeout(outerTimer);
        clearTimeout(spawnWatchdog);
        clearTimeout(answerTimer);
        removeListeners();
        fn(val);
      };

      const removeListeners = () => {
        this.removeListener('_spawn',        onSpawn);
        this.removeListener('_error',        onError);
        this.removeListener('_kicked',       onKick);
        try { this._client?.removeListener('session', onSessionReady); this._client?.removeListener('packet', onFirstPacket); } catch { /* client may be gone */ }
        this.removeListener('_abortConnect', onAbort);
        this.removeListener('disconnected',  onDisconnected);
      };

      const onAbort = (reason) => {
        const e = new Error(`Connection attempt cancelled (${reason})`);
        e.code = 'CONNECT_ABORTED';
        settle(reject, e);
      };
      const onSpawn  = ()    => { this._diag(`Spawned in the world (+${Date.now() - t0}ms)`); settle(resolve, undefined); };
      const onError  = (e)   => { this._diag(`Connect error: ${e?.message || e}${this._loginDecodeErrors ? ` (${this._loginDecodeErrors} packet-decode errors so far)` : ''}`, 'warn'); settle(reject, e instanceof Error ? e : new Error(String(e))); };
      const onKick   = (r)   => { this._diag(`Kicked by the server: ${r}`, 'warn'); settle(reject, new Error(`Kicked: ${r}`)); };

      // The server dropped us mid-login without a kick packet — previously
      // this left the promise hanging until the 5-minute outer timeout.
      const onDisconnected = (info) => { this._diag(`Disconnected during login: ${info?.reason || 'connection closed'}`, 'warn'); settle(reject, new Error(`Disconnected during login: ${info?.reason || 'connection closed'}`)); };

      // Armed on bedrock-protocol's `session` event = authentication finished
      // (instant in offline mode; after the Microsoft device-code login
      // online), so a slow login can never trip it. NOTE: this class's own
      // 'connected' event is NOT usable for this — bedrock-protocol clients
      // never emit the 'connect' it is derived from. If the player still
      // hasn't spawned after the watchdog window, fail the attempt; if
      // packets also failed to decode meanwhile, flag a probable version
      // mismatch so the caller retries with a neighbouring version.
      const answerMs = Number.parseInt(process.env.RAKNET_ANSWER_TIMEOUT_MS, 10) || 45_000;
      const onFirstPacket = () => {
        if (!gotPacket) this._diag(`First packet from the server after ${Date.now() - t0}ms — it is reachable`);
        gotPacket = true;
        clearTimeout(answerTimer);
      };
      const onSessionReady = () => {
        this._diag(`Auth finished (+${Date.now() - t0}ms) — waiting for the server to answer`);
        clearTimeout(spawnWatchdog);
        clearTimeout(answerTimer);
        // The server must send SOMETHING back quickly. If it never does, the
        // problem is the network path / server, not the login — say so (the
        // old message claimed "login did not complete after connecting" even
        // though nothing ever connected).
        answerTimer = setTimeout(() => {
          if (gotPacket) return;
          const e = new Error(nethernet
            ? `No answer from ${address}:${port} after ${Math.round(answerMs / 1000)}s — the NetherNet (WebRTC) connection never delivered a packet`
            : `No answer from ${address}:${port} after ${Math.round(answerMs / 1000)}s — the server never replied over UDP`);
          e.code = 'NO_ANSWER';
          this._diag(e.message, 'warn');
          settle(reject, e);
        }, answerMs);
        spawnWatchdog = setTimeout(() => {
          if (!gotPacket) {
            const e = new Error(nethernet
              ? `No answer from ${address}:${port} — the NetherNet (WebRTC) connection never delivered a packet`
              : `No answer from ${address}:${port} — the server never replied over UDP`);
            e.code = 'NO_ANSWER';
            settle(reject, e);
          } else if (this._loginDecodeErrors >= LOGIN_DECODE_ERROR_LIMIT) {
            const err = new Error(`Login stalled with ${this._loginDecodeErrors} packet-decode errors — server/client version mismatch suspected (using ${version})`);
            err.code = 'VERSION_MISMATCH';
            err.direction = 'unknown';
            settle(reject, err);
          } else {
            settle(reject, new Error(`Login did not complete within ${Math.round(LOGIN_SPAWN_TIMEOUT_MS / 1000)}s after connecting`));
          }
        }, LOGIN_SPAWN_TIMEOUT_MS);
      };

      this.once('_abortConnect', onAbort);
      this.once('_spawn',       onSpawn);
      this.once('_error',       onError);
      this.once('_kicked',      onKick);
      this._client?.once('session', onSessionReady);
      this._client?.once('packet', onFirstPacket);
      // Offline mode creates its session synchronously inside createClient(),
      // i.e. BEFORE the listener above could attach — arm the watchdog now.
      if (opts.offline) onSessionReady();
      this.once('disconnected', onDisconnected);

      // 5-minute outer timeout (covers device code auth + RakNet handshake)
      outerTimer = setTimeout(() => settle(reject, new Error('Connection timed out (300s)')), 300_000);
    });
  }

  /**
   * Log a connection event to the terminal AND to the per-session diagnostics
   * timeline (shown by /debug report, in failure reports, and live with
   * /debug on). `sessionId` is set by main.js; falls back to the account name.
   */
  _diag(message, level = 'log') {
    console[level === 'warn' ? 'warn' : 'log'](`[Client] ${message}`);
    try { diagnostics.record(this.sessionId || this.config.auth?.username, message); } catch { /* diagnostics must never break connecting */ }
  }

  /** Reject any in-flight _connectOnce() promise (used when superseded / left). */
  _abortPendingConnect(reason) {
    this.emit('_abortConnect', reason);
  }

  /** Version/mode details for /status. */
  getVersionInfo() {
    return this._versionInfo ? { ...this._versionInfo } : null;
  }

  async sendChat(message) {
    if (!this._connected || !this._client) throw new Error('Not connected');
    const payload = {
      type:              'chat',
      needs_translation: false,
      source_name:       this._client.username || this.config.auth?.username || '',
      message:           String(message),
      xuid:              '',
      platform_chat_id:  '',
    };

    if (this._isAtLeast('1.21.130')) {
      payload.category = 'authored';
      payload.chat = payload.message;
      payload.whisper = '';
      payload.announcement = '';
      payload.has_filtered_message = false;
    } else {
      payload.filtered_message = '';
    }

    this._client.queue('text', payload);
  }

  async sendCommand(command) {
    if (!this._connected || !this._client) throw new Error('Not connected');
    const bare = command.replace(/^\//, '');

    const origin = {
      type:       'player',
      uuid:       this._commandOriginUuid || (this._commandOriginUuid = randomUUID()),
      request_id: randomUUID(),
    };

    if (this._isAtLeast('1.21.130')) {
      // Real runtime entity id — some plugin commands (e.g. AH sell) resolve the
      // sender via this field to read their held item. A hardcoded 0n resolves to
      // no entity, so those commands silently no-op (verified live: /ah sell 500
      // produced zero response, but entity-agnostic commands like /bal worked fine).
      origin.player_entity_id = this.state.player?.entityRuntimeId || 0n;
    }

    this._client.queue('command_request', {
      command:    '/' + bare,
      origin,
      internal:   false,
      version:    this._commandVersionField(),
    });
  }

  getActiveVersion() {
    return this._activeVersion || this.config.server?.version || TESTED_LATEST_VERSION;
  }

  getClient() {
    return this._client;
  }

  setGameplayInputState(input = null) {
    this._gameplayInput = input ? { ...input } : null;
  }

  clearGameplayInputState() {
    this._gameplayInput = null;
  }

  /**
   * Hold (or release) the "use item" input — how the client eats/drinks on
   * 1.21.80+. While active, every player_auth_input frame carries
   * using_item: true, so the server runs the eat animation to completion.
   * @param {boolean} active
   */
  setUsingItem(active) {
    if (active) {
      this._persistentInputData.using_item = true;
    } else {
      delete this._persistentInputData.using_item;
    }
  }

  queueAuthInputFrame(frame = {}) {
    this._pendingAuthFrames.push(frame);
  }

  async sendPlayerAction(action, position = null, face = 0, resultPosition = null) {
    if (!this._connected || !this._client) throw new Error('Not connected');
    const pos = this._normaliseBlockPos(position);
    this._client.queue('player_action', {
      runtime_entity_id: this.state.player?.entityRuntimeId || 0n,
      action,
      position: pos,
      result_position: this._normaliseBlockPos(resultPosition || pos),
      face,
    });
  }

  async sendSwing() {
    if (!this._connected || !this._client) throw new Error('Not connected');
    this._client.queue('animate', {
      action_id: 'swing_arm',
      runtime_entity_id: this.state.player?.entityRuntimeId || 0n,
    });
  }

  /**
   * Select a hotbar slot without announcing an item via mob_equipment. The
   * server tracks the held item authoritatively from its own inventory at the
   * selected slot — mob_equipment is cosmetic (other clients' rendering only).
   * Some plugin commands validate the held item against mob_equipment's
   * payload and silently no-op on a mismatch, so command-driven flows (AH
   * sell) should prefer this over selectHotbarSlot().
   */
  async selectHotbarSlotBare(slot) {
    if (!this._connected || !this._client) throw new Error('Not connected');
    const selected = Number(slot);
    if (!Number.isInteger(selected) || selected < 0 || selected > 8) {
      throw new Error(`Invalid hotbar slot: ${slot}`);
    }
    this._client.queue('player_hotbar', {
      selected_slot: selected,
      window_id: 'inventory',
      select_slot: true,
    });
    if (this.state.inventory) this.state.inventory.heldSlot = selected;
  }

  async selectHotbarSlot(slot) {
    if (!this._connected || !this._client) throw new Error('Not connected');
    const selected = Number(slot);
    if (!Number.isInteger(selected) || selected < 0 || selected > 8) {
      throw new Error(`Invalid hotbar slot: ${slot}`);
    }

    const slots = this.state.inventory?.slots || [];
    // mob_equipment carries the item WITHOUT a stack network id (the server's
    // own copies all have has_stack_id:false). Sending the id makes Geyser
    // misread the packet and kick "Invalid packet received!" (BattlePie).
    const { stack_id, ...item } = slots[selected]?.raw || slots[selected] || { network_id: 0 };
    if (item.network_id) item.has_stack_id = false;

    this._client.queue('player_hotbar', {
      selected_slot: selected,
      window_id: 'inventory',
      select_slot: true,
    });
    this._client.queue('mob_equipment', {
      runtime_entity_id: this.state.player?.entityRuntimeId || 0n,
      item,
      slot: selected,
      selected_slot: selected,
      window_id: 'inventory',
    });
    this.state.inventory.heldSlot = selected;
  }

  async sendItemUseOnBlock({ position, face = 1, clickPos, blockRuntimeId = 0 } = {}) {
    if (!this._connected || !this._client) throw new Error('Not connected');

    const data = this._buildUseItemData({
      actionType: 'click_block',
      position,
      face,
      clickPos,
      blockRuntimeId,
      clientPrediction: 'success',
    });

    if (this._isAtLeast('1.21.80') && this.config.gameplay?.interaction?.usePlayerAuthInput === true) {
      this.queueAuthInputFrame({
        inputData: { item_interact: true },
        transaction: {
          legacy: { legacy_request_id: 0 },
          actions: [],
          data,
        },
      });
      this._sendPlayerAuthInput();
      return;
    }

    this._sendInventoryTransactionUse(data);
  }

  _sendInventoryTransactionUse(data) {
    this._client.queue('inventory_transaction', {
      transaction: {
        legacy: { legacy_request_id: 0 },
        transaction_type: 'item_use',
        actions: [],
        transaction_data: data,
      },
    });
  }

  async sendBlockBreakAction(action, position, face = 1) {
    if (!this._connected || !this._client) throw new Error('Not connected');

    if (this._isAtLeast('1.21.80')) {
      this.queueAuthInputFrame({
        inputData: { block_action: true },
        blockAction: [{ action, position: this._normaliseBlockPos(position), face }],
      });
      this._sendPlayerAuthInput();
      return;
    }

    await this.sendPlayerAction(action, position, face);
  }

  async sendMineStackRequest() {
    if (!this._connected || !this._client) throw new Error('Not connected');
    if (!this._isAtLeast('1.21.80')) return;

    this.queueAuthInputFrame({
      inputData: { item_stack_request: true },
      itemStackRequest: this._buildMineStackRequest(),
    });
    this._sendPlayerAuthInput();
    return this._nextStackRequestId - 1;
  }

  async sendFinalMinePrediction(position, face = 1) {
    if (!this._connected || !this._client) throw new Error('Not connected');
    if (!this._isAtLeast('1.21.80')) {
      await this.sendPlayerAction('predict_break', position, face);
      return null;
    }

    const pos = this._normaliseBlockPos(position);
    const request = this._buildMineStackRequest();
    this.queueAuthInputFrame({
      inputData: { block_action: true, item_stack_request: true },
      blockAction: [
        { action: 'continue_break', position: pos, face },
        { action: 'predict_break', position: pos, face },
      ],
      itemStackRequest: request,
    });
    this._sendPlayerAuthInput();
    return request.request_id;
  }

  // ── Container / item-stack helpers ───────────────────────────────────────────

  /** The currently-open server container, or null. */
  getOpenContainer() {
    return this._openContainer;
  }

  /**
   * Close the open container the way pressing ESC does (client-initiated close).
   * @param {number|string} [windowId]  Defaults to the tracked open container.
   */
  async closeContainer(windowId = null) {
    if (!this._connected || !this._client) throw new Error('Not connected');
    const oc = this._openContainer;
    const wid = windowId ?? oc?.windowId;
    if (wid === null || wid === undefined) return false;

    this._client.queue('container_close', {
      window_id:   wid,
      window_type: oc?.windowType ?? 'container',
      server:      false, // false = client-initiated (ESC)
    });
    // Clear eagerly so a fast next cycle never sees this (now-closing) GUI as
    // open before the server's own container_close arrives.
    this._openContainer = null;
    return true;
  }

  /**
   * Send an ItemStackRequest with the given actions and return its request id.
   * Request ids are odd negative integers (Bedrock client convention).
   *
   * @param {Array<object>} actions
   * @param {object} [opts]
   * @param {boolean} [opts.viaAuthInput]  If true (default on 1.21.80+), embed the
   *   request in player_auth_input. Required for bare player-inventory moves on
   *   Geyser/DonutSMP — standalone item_stack_request gets no response there.
   *   Open-container GUI moves (auto_sell) still work with the standalone packet.
   * @returns {number} request_id
   */
  async sendItemStackRequest(actions, opts = {}) {
    if (!this._connected || !this._client) throw new Error('Not connected');
    const requestId = this._nextSellRequestId;
    this._nextSellRequestId -= 2; // keep odd + negative

    const request = {
      request_id: requestId,
      actions,
      // custom_names + cause are required by the schema — omitting them throws a
      // SizeOf error at encode time (verified against the 1.26.20 serializer).
      custom_names: [],
      cause: 'chat_public',
    };

    const viaAuth = opts.viaAuthInput === true
      || (opts.viaAuthInput !== false && this._isAtLeast('1.21.80') && opts.preferAuthInput === true);

    if (viaAuth) {
      this.queueAuthInputFrame({
        inputData: { item_stack_request: true },
        itemStackRequest: request,
      });
      this._sendPlayerAuthInput();
    } else {
      this._client.queue('item_stack_request', {
        requests: [request],
      });
    }
    return requestId;
  }

  async disconnect(reason = 'User disconnect') {
    // Cancel a connect that is still pinging / logging in (otherwise a manual
    // /leave during that window left it running and it could reconnect later).
    this._connectGen++;
    this._abortPendingConnect(reason);
    this._connected = false;
    this._stopPlayKeepAlive();
    this._destroyClient();
    this.state.setStatus('disconnected');
    this.state.setDisconnectReason(reason);
    this.emit('disconnected', { reason });
  }

  cleanup() {
    this._connected = false;
    this._stopPlayKeepAlive();
    this._destroyClient();
  }

  isConnected()  { return this._connected; }
  getState()     { return this._connected ? 'connected' : 'disconnected'; }
  getMtu()       { return 1400; }
  onReconnect()  { /* nothing extra */ }

  // ── Internal helpers ───────────────────────────────────────────────────────

  _destroyClient() {
    this._stopPlayKeepAlive();
    if (this._client) {
      try { this._client.removeAllListeners(); } catch {}
      try { this._client.close(); } catch {}
      this._client = null;
    }
  }

  _resolveVersion(version) {
    if (!version || version === 'latest' || version === 'auto') return TESTED_LATEST_VERSION;
    return version;
  }

  /**
   * Pings the server directly (bedrock-protocol's own ping()) to read its
   * actual advertised game version, before we ever try to connect. This is
   * what makes /join "just work" across servers on very different Bedrock
   * versions — old ones like 1.17.x, current ones like 1.26.x — without
   * needing version: passed manually each time. Returns null (never
   * throws) if the ping fails/times out, so callers can safely fall back
   * to the usual TESTED_LATEST_VERSION default.
   */
  async _detectServerVersion(host, port) {
    const pong = await resolver.pingServer(bedrock, host, port, {
      log: (m) => console.log(`[Client] version auto-detect: ${m}`),
    });
    if (!pong) return null;
    const m = resolver.mapToSupported(resolver.getSupportedMap(), { version: pong.version, protocol: pong.protocol });
    return m.version || null;
  }

  _commandVersionField() {
    return this._isAtLeast('1.21.130') ? '52' : 52;
  }

  _isAtLeast(minVersion) {
    const current = this._parseVersion(this._activeVersion || this.config.server?.version || TESTED_LATEST_VERSION);
    const minimum = this._parseVersion(minVersion);

    for (let i = 0; i < Math.max(current.length, minimum.length); i++) {
      const a = current[i] || 0;
      const b = minimum[i] || 0;
      if (a > b) return true;
      if (a < b) return false;
    }

    return true;
  }

  _parseVersion(version) {
    const resolved = this._resolveVersion(version);
    return String(resolved).split('.').map((part) => Number.parseInt(part, 10) || 0);
  }

  // ── Event wiring ───────────────────────────────────────────────────────────

  _startPlayKeepAlive() {
    this._stopPlayKeepAlive();
    this._clientTick = 0n;
    this._lastInputError = null;

    this._inputTimer = setInterval(() => {
      this._sendPlayerAuthInput();
    }, INPUT_TICK_INTERVAL_MS);

    if (this._usesLegacyTickSync()) {
      this._tickSyncTimer = setInterval(() => {
        this._sendTickSync();
      }, TICK_SYNC_INTERVAL_MS);
    }

    this._sendTickSync();
    this._sendPlayerAuthInput();
  }

  _stopPlayKeepAlive() {
    if (this._inputTimer) {
      clearInterval(this._inputTimer);
      this._inputTimer = null;
    }
    if (this._tickSyncTimer) {
      clearInterval(this._tickSyncTimer);
      this._tickSyncTimer = null;
    }
  }

  _sendTickSync() {
    if (!this._connected || !this._client) return;
    if (!this._usesLegacyTickSync()) return;

    try {
      this._client.queue('tick_sync', {
        request_time: BigInt(Date.now()),
        response_time: 0n,
      });
    } catch (e) {
      this._logKeepAliveError('tick_sync', e);
    }
  }

  _sendPlayerAuthInput() {
    if (!this._connected || !this._client) return;
    if (!this._isAtLeast('1.21.80')) return;

    const player = this.state.player || {};
    const input = this._gameplayInput || {};
    const pending = this._pendingAuthFrames.shift() || {};
    const pos = this._normaliseVec3(input.position || player.position, { x: 0, y: 80, z: 0 });
    const pitch = Number(input.pitch ?? player.rotation?.pitch ?? player.rotation?.x ?? 0);
    const yaw = Number(input.yaw ?? player.rotation?.yaw ?? player.rotation?.z ?? 0);
    const moveVector = this._normaliseVec2(input.moveVector, { x: 0, z: 0 });
    const rawMoveVector = this._normaliseVec2(input.rawMoveVector || input.moveVector, moveVector);
    const inputData = {
      ...(this._persistentInputData || {}),
      ...(input.inputData || {}),
      ...(pending.inputData || {}),
    };
    if (this._pendingTeleportAck) {
      inputData.handled_teleport = true;
      this._pendingTeleportAck = false;
    }
    const delta = this._normaliseVec3(input.delta, { x: 0, y: 0, z: 0 });
    const tick = this._clientTick++;

    try {
      const payload = {
        pitch,
        yaw,
        position: pos,
        move_vector: moveVector,
        head_yaw: yaw,
        input_data: inputData,
        input_mode: 'mouse',
        play_mode: 'normal',
        interaction_model: 'crosshair',
        interact_rotation: { x: pitch, z: yaw },
        tick,
        delta,
        analogue_move_vector: moveVector,
        camera_orientation: this._cameraOrientation(pitch, yaw),
        raw_move_vector: rawMoveVector,
      };

      if (pending.transaction) payload.transaction = pending.transaction;
      if (pending.itemStackRequest) payload.item_stack_request = pending.itemStackRequest;
      if (pending.blockAction) payload.block_action = pending.blockAction;

      this._client.queue('player_auth_input', payload);
    } catch (e) {
      this._logKeepAliveError('player_auth_input', e);
    }
  }

  _normaliseVec3(value, fallback) {
    return {
      x: Number.isFinite(Number(value?.x)) ? Number(value.x) : fallback.x,
      y: Number.isFinite(Number(value?.y)) ? Number(value.y) : fallback.y,
      z: Number.isFinite(Number(value?.z)) ? Number(value.z) : fallback.z,
    };
  }

  _normaliseVec2(value, fallback) {
    return {
      x: Number.isFinite(Number(value?.x)) ? Number(value.x) : fallback.x,
      z: Number.isFinite(Number(value?.z)) ? Number(value.z) : fallback.z,
    };
  }

  _sameRuntimeId(a, b) {
    if (a === undefined || a === null || b === undefined || b === null) return false;
    return String(a) === String(b);
  }

  // WindowID decodes via a mapper, so a window may surface as a string ('first')
  // or a raw number (unmapped ids). Compare loosely so both forms match.
  _sameWindow(a, b) {
    if (a === undefined || a === null || b === undefined || b === null) return false;
    return String(a) === String(b);
  }

  _normaliseBlockPos(value) {
    return {
      x: Math.floor(Number(value?.x) || 0),
      y: Math.floor(Number(value?.y) || 0),
      z: Math.floor(Number(value?.z) || 0),
    };
  }

  _isFiniteVec3(value) {
    return Number.isFinite(Number(value?.x)) &&
      Number.isFinite(Number(value?.y)) &&
      Number.isFinite(Number(value?.z));
  }

  _vecDistanceSq(a, b) {
    if (!this._isFiniteVec3(a) || !this._isFiniteVec3(b)) return Infinity;
    const dx = Number(a.x) - Number(b.x);
    const dy = Number(a.y) - Number(b.y);
    const dz = Number(a.z) - Number(b.z);
    return dx * dx + dy * dy + dz * dz;
  }

  _packetTick(value) {
    if (value === undefined || value === null) return null;
    try {
      return typeof value === 'bigint' ? value : BigInt(value);
    } catch {
      return null;
    }
  }

  _isBogusOriginPosition(position) {
    const current = this.state.player?.position;
    if (!this._isFiniteVec3(position) || !this._isFiniteVec3(current)) return false;

    const candidateNearOrigin = Math.abs(Number(position.x)) < 8 && Math.abs(Number(position.z)) < 8;
    const currentInRealWorld = Math.abs(Number(current.x)) > 1000 || Math.abs(Number(current.z)) > 1000;
    return candidateNearOrigin && currentInRealWorld;
  }

  _isPlausibleCorrectionPosition(position) {
    if (!this._isFiniteVec3(position)) return false;
    if (this._isBogusOriginPosition(position)) return false;

    const current = this.state.player?.position;
    if (!this._isFiniteVec3(current)) return true;

    // Movement prediction corrections are not server teleports. If one suddenly
    // decodes hundreds of blocks away, it is stale/misdecoded and should not
    // become the gameplay position.
    return this._vecDistanceSq(position, current) < 128 * 128;
  }

  _isStaleMoveAfterCorrection(packet) {
    if (!this._hasMoveCorrection || !this._lastCorrectionPosition) return false;

    const tick = this._packetTick(packet.tick);
    if (tick !== null && this._lastCorrectionTick !== null && tick <= this._lastCorrectionTick) {
      return true;
    }

    const age = Date.now() - this._lastCorrectionAt;
    const distanceFromCorrection = this._vecDistanceSq(packet.position, this._lastCorrectionPosition);
    if (this._gameplayInput && age < 3000 && distanceFromCorrection > 0.25) return true;

    // DonutSMP/Geyser can repeat the pre-correction position as a teleport for a
    // short time. Real teleports are usually larger and should still be accepted.
    return age < 3000 && distanceFromCorrection > 0.25 && distanceFromCorrection < 64;
  }

  _buildUseItemData({ actionType, position, face, clickPos, blockRuntimeId, clientPrediction }) {
    const player = this.state.player || {};
    const blockPos = this._normaliseBlockPos(position);
    return {
      action_type: actionType,
      trigger_type: 'player_input',
      block_position: blockPos,
      face,
      hotbar_slot: Number(this.state.inventory?.heldSlot || 0),
      held_item: this._getHeldItem(),
      // Bedrock item-use transactions carry the head/eye position. Sending
      // feet position causes DonutSMP/Geyser to silently ignore block clicks.
      player_pos: this._eyePosition(player.position),
      click_pos: this._normaliseVec3(clickPos, { x: 0.5, y: 0.5, z: 0.5 }),
      block_runtime_id: Number(blockRuntimeId || 0),
      client_prediction: clientPrediction,
      client_cooldown_state: 'off',
    };
  }

  _getHeldItem() {
    const slots = this.state.inventory?.slots || [];
    const heldSlot = Number(this.state.inventory?.heldSlot || 0);
    const item = slots[heldSlot] || null;
    if (!item || Number(item.network_id ?? item.networkId ?? 0) === 0) {
      return { network_id: 0 };
    }
    return item.raw || item;
  }

  _buildMineStackRequest() {
    const heldSlot = Number(this.state.inventory?.heldSlot || 0);
    const held = this._getHeldItem();
    const requestId = this._nextStackRequestId++;
    return {
      request_id: requestId,
      actions: [{
        type_id: 'mine_block',
        hotbar_slot: heldSlot,
        predicted_durability: this._predictedMineDurability(held),
        network_id: this._readItemStackId(held),
      }],
      custom_names: [],
      cause: 'chat_public',
    };
  }

  _eyePosition(position) {
    const pos = this._normaliseVec3(position, { x: 0, y: 80, z: 0 });
    return {
      x: pos.x,
      y: pos.y + 1.62,
      z: pos.z,
    };
  }

  _readItemStackId(item) {
    const value = item?.stack_id ?? item?.stackId ?? item?.stack_net_id ?? item?.stackNetId;
    if (value && typeof value === 'object') {
      return Number(value.id ?? value.stack_id ?? value.stackId ?? value.value ?? 0) || 0;
    }
    return Number(value ?? item?.network_id ?? item?.networkId ?? 0) || 0;
  }

  _readItemDurability(item) {
    const nbtDamage = item?.extra?.nbt?.nbt?.value?.Damage?.value ??
      item?.raw?.extra?.nbt?.nbt?.value?.Damage?.value;
    const damage = Number(nbtDamage ?? item?.metadata ?? item?.damage ?? 0);
    return Number.isFinite(damage) ? damage : 0;
  }

  _predictedMineDurability(item) {
    if (!item || Number(item.network_id ?? item.networkId ?? 0) === 0) return 0;
    return this._readItemDurability(item) + 1;
  }

  _cameraOrientation(pitch, yaw) {
    const pitchRad = pitch * Math.PI / 180;
    const yawRad = yaw * Math.PI / 180;
    const cosPitch = Math.cos(pitchRad);

    return {
      x: -Math.sin(yawRad) * cosPitch,
      y: -Math.sin(pitchRad),
      z: Math.cos(yawRad) * cosPitch,
    };
  }

  _logKeepAliveError(packetName, error) {
    const message = error?.message || String(error);
    const key = `${packetName}:${message}`;
    if (this._lastInputError === key) return;

    this._lastInputError = key;
    console.warn(`[Client] Keepalive ${packetName} failed: ${message}`);
  }

  _usesLegacyTickSync() {
    return !this._isAtLeast('1.20.81');
  }

  _toSignedI64(value) {
    if (Array.isArray(value) || (value && typeof value === 'object' && 0 in value && 1 in value)) {
      const unsigned = (BigInt(value[0]) << 32n) | BigInt.asUintN(32, BigInt(value[1]));
      return BigInt.asIntN(64, unsigned);
    }

    const raw = typeof value === 'bigint' ? value : BigInt(value);
    return BigInt.asIntN(64, raw);
  }

  _networkLatencyResponseTimestamp(value) {
    const scale = BigInt(this.config.protocol?.networkStackLatencyScale || 1);
    return BigInt.asUintN(64, this._toSignedI64(value) * scale);
  }

  _wireEvents() {
    const c = this._client;

    // Swallow unhandled errors on the bedrock client itself
    c.on('error', (err) => {
      const e = err instanceof Error ? err : new Error(String(err));
      // Don't log or re-emit harmless NBT packet-decode noise (chunk/entity data
      // the library can't parse). Tags 103/116 are ASCII chars misread as NBT IDs.
      const msg = e.message;
      const isNbtNoise = (
        /Invalid tag:\s*\d+\s*>\s*\d+/.test(msg) ||
        /Missing characters in string/.test(msg) ||
        /Read error for undefined/.test(msg)
      );
      if (isNbtNoise) {
        // Usually harmless chunk/entity NBT noise — BUT a burst of these
        // BEFORE the player spawns is the classic symptom of a server/client
        // version mismatch (bedrock-protocol issue #841). Count them so the
        // connect watchdog can tell the two apart.
        if (this._connecting) this._loginDecodeErrors++;
        return;
      }
      console.error('[Client] Error:', msg);
      this.emit('error', e);
      this.emit('_error', e);
    });

    c.on('connect', () => {
      console.log('[Client] RakNet connected — login sequence starting');
      this.state.setStatus('connected');
      // Capture the authenticated Microsoft/Xbox identity (if online mode) —
      // by 'connect' time, XBL auth has already fully resolved, so
      // c.profile is populated. Used by discord/control.js as a barrier
      // against logging the same account into two sessions at once.
      this.profile = c.profile ? { xuid: c.profile.xuid, uuid: c.profile.uuid, name: c.profile.name } : null;
      this.emit('connected');
    });

    // The library ignores failure statuses in play_status, so a version
    // mismatch used to look like a silent hang. failed_client = the server
    // thinks OUR client is too old (try a newer version); failed_spawn = our
    // client is too new for it (try an older one).
    c.on('play_status', (pkt) => {
      const status = pkt?.status;
      if (status !== 'failed_client' && status !== 'failed_spawn') return;
      const tooOld = status === 'failed_client';
      const err = new Error(tooOld
        ? `Server rejected client version ${this._activeVersion}: client is OUTDATED (play_status ${status})`
        : `Server rejected client version ${this._activeVersion}: client is TOO NEW for this server (play_status ${status})`);
      err.code = 'VERSION_MISMATCH';
      err.direction = tooOld ? 'newer' : 'older';
      this._diag(err.message, 'warn');
      this.emit('_error', err);
    });

    c.on('login', () => {
      console.log('[Client] Login accepted');
      this.state.setStatus('logged_in');
      this.emit('loggedIn');
    });

    c.on('spawn', () => {
      console.log('[Client] ✓ Spawned — bot is PLAYING');
      this._connected = true;
      this.state.setStatus('playing');
      this._startPlayKeepAlive();
      this.emit('spawn');
      this.emit('_spawn');
    });

    c.on('start_game', (packet) => {
      console.log('[Client] start_game received');
      this._hasMoveCorrection = false;
      this._lastCorrectionAt = 0;
      this._lastCorrectionTick = null;
      this._lastCorrectionPosition = null;
      if (this.state.player) {
        this.state.player.entityRuntimeId = packet.runtime_entity_id;
        if (packet.player_position) {
          this.state.player.position = this._normaliseVec3(packet.player_position, this.state.player.position);
        }
        if (packet.rotation) {
          this.state.player.rotation = {
            pitch: Number(packet.rotation.x ?? 0),
            yaw: Number(packet.rotation.z ?? 0),
          };
        }
      }
      this.emit('gameStart', packet);
    });

    c.on('text', (packet) => {
      this.emit('chat', {
        type:    packet.type,
        sender:  packet.source_name,
        message: packet.message,
      });
    });

    c.on('update_attributes', (packet) => {
      for (const attr of (packet.attributes || [])) {
        if (attr.name === 'minecraft:health') {
          if (this.state.player) this.state.player.health = attr.current;
          this.emit('health', attr.current);
        }
      }
    });

    // Death/respawn handshake — was missing entirely before. When the
    // player dies, the server sends `respawn` with state 0
    // (searching_for_spawn), then state 1 (ready_to_spawn). The CLIENT is
    // required to reply with its own `respawn` packet at state 2
    // (client_ready_to_spawn) — without it, the server never finishes
    // reviving the player: they stay invisible, chat gets disabled, and
    // neither a teleport nor a kick fixes it, because the underlying issue
    // is this handshake never completing, not the player's position or
    // liveness flag. "Instant respawn" only skips the death UI/delay on
    // real clients — it doesn't skip this protocol-level acknowledgement.
    c.on('respawn', (packet) => {
      if (packet.state !== 0 && packet.state !== 1) return; // 2 = client_ready_to_spawn, never sent by the server
      console.log('[Client] Respawn requested by server — sending client-ready acknowledgement...');
      this._client.queue('respawn', {
        position: packet.position,
        state: 2, // client_ready_to_spawn
        runtime_entity_id: packet.runtime_entity_id,
      });
      this.emit('respawned');
    });

    c.on('move_player', (packet) => {
      if (this._sameRuntimeId(packet.runtime_id, this.state.player?.entityRuntimeId)) {
        const isTeleport = packet.mode === 'teleport' || packet.mode === 'reset';
        const shouldUpdatePosition =
          this.state.player &&
          !this._isBogusOriginPosition(packet.position) &&
          !this._isStaleMoveAfterCorrection(packet) &&
          (!this._hasMoveCorrection || isTeleport);

        if (shouldUpdatePosition) {
          this.state.player.position = packet.position;
          this.state.player.rotation = {
            pitch: Number(packet.pitch ?? this.state.player.rotation?.pitch ?? 0),
            yaw: Number(packet.yaw ?? this.state.player.rotation?.yaw ?? 0),
          };
        }
        if (isTeleport) {
          this._pendingTeleportAck = true;
        }
        this.emit('move', packet.position);
      }
    });

    c.on('correct_player_move_prediction', (packet) => {
      if (packet.prediction_type === 'player' && this.state.player && this._isPlausibleCorrectionPosition(packet.position)) {
        this._hasMoveCorrection = true;
        this._lastCorrectionAt = Date.now();
        this._lastCorrectionTick = this._packetTick(packet.tick);
        this._lastCorrectionPosition = this._normaliseVec3(packet.position, this.state.player.position);
        this.state.player.position = this._lastCorrectionPosition;
        this.state.player.onGround = Boolean(packet.on_ground);
        if (packet.rotation) {
          this.state.player.rotation = {
            pitch: Number(packet.rotation.x ?? this.state.player.rotation?.pitch ?? 0),
            yaw: Number(packet.rotation.z ?? this.state.player.rotation?.yaw ?? 0),
          };
        }
      }
      this.emit('moveCorrection', packet);
    });

    c.on('set_entity_motion', (packet) => {
      if (this._sameRuntimeId(packet.runtime_entity_id, this.state.player?.entityRuntimeId) && this.state.player) {
        this.state.player.velocity = packet.velocity;
      }
      this.emit('entityMotion', packet);
    });

    c.on('level_chunk', (packet) => {
      this.emit('levelChunk', packet);
    });

    c.on('update_block', (packet) => {
      this.emit('updateBlock', packet);
    });

    c.on('block_event', (packet) => {
      this.emit('blockEvent', packet);
    });

    c.on('container_open', (packet) => {
      this._openContainer = {
        windowId:    packet.window_id,
        windowType:  packet.window_type,
        runtimeId:   packet.runtime_entity_id,
        coordinates: packet.coordinates,
        slots:       [],
        openedAt:    Date.now(),
      };
      this.emit('containerOpen', this._openContainer);
    });

    c.on('container_close', (packet) => {
      const closed = this._openContainer;
      this._openContainer = null;

      // Bedrock protocol: when the server sends container_close (server: true),
      // the client MUST echo back its own container_close to acknowledge.
      // DonutSMP/Geyser requires this even for a close the client initiated
      // (ESC) — without the ACK the server keeps the container half-open and
      // refuses to open the next /sell GUI, which then aborts and disconnects.
      if (packet.server) {
        try {
          c.queue('container_close', {
            window_id:   packet.window_id,
            window_type: closed?.windowType ?? packet.window_type ?? 'container',
            server:      false,  // false = client acknowledging the server's close
          });
        } catch (_) { /* best-effort — connection may already be gone */ }
      }

      this.emit('containerClose', { windowId: packet.window_id, server: packet.server, container: closed });
    });

    c.on('inventory_content', (packet) => {
      const slots = (packet.input || []).map((item) => ({ ...item, raw: item }));
      if (packet.window_id === 'inventory' || packet.window_id === 0) {
        this.state.setInventory(slots, this.state.inventory?.heldSlot || 0);
      } else if (this._openContainer && this._sameWindow(packet.window_id, this._openContainer.windowId)) {
        // Full content of the open server container (e.g. sell GUI).
        this._openContainer.slots = slots;
        this._openContainer.container = packet.container;
        this.emit('containerContent', { windowId: packet.window_id, slots, container: packet.container });
      }
      this.emit('inventoryContent', packet);
    });

    c.on('inventory_slot', (packet) => {
      if (packet.window_id === 'inventory' || packet.window_id === 0) {
        const slots = [...(this.state.inventory?.slots || [])];
        slots[Number(packet.slot)] = { ...(packet.item || {}), raw: packet.item };
        this.state.setInventory(slots, this.state.inventory?.heldSlot || 0);
      } else if (this._openContainer && this._sameWindow(packet.window_id, this._openContainer.windowId)) {
        const idx = Number(packet.slot);
        this._openContainer.slots[idx] = { ...(packet.item || {}), raw: packet.item };
        this.emit('containerSlot', { windowId: packet.window_id, slot: idx, item: packet.item });
      }
      this.emit('inventorySlot', packet);
    });

    c.on('player_hotbar', (packet) => {
      if (Number.isFinite(Number(packet.selected_slot))) {
        this.state.inventory.heldSlot = Number(packet.selected_slot);
      }
      this.emit('playerHotbar', packet);
    });

    c.on('item_stack_response', (packet) => {
      this.emit('itemStackResponse', packet);
    });

    c.on('network_chunk_publisher_update', (packet) => {
      this.emit('chunkPublisherUpdate', packet);
    });

    c.on('add_item_entity', (packet) => {
      this.emit('addItemEntity', packet);
    });

    c.on('take_item_entity', (packet) => {
      this.emit('takeItemEntity', packet);
    });

    c.on('network_stack_latency', (packet) => {
      if (packet.needs_response || packet.from_server || this.config.protocol?.networkStackLatencyScale) {
        try {
          c.write('network_stack_latency', {
            timestamp: this._networkLatencyResponseTimestamp(packet.timestamp),
            needs_response: 0,
          });
        } catch (e) {
          this._logKeepAliveError('network_stack_latency', e);
        }
      }
    });

    c.on('kick', (reason) => {
      const msg = this._extractDisconnectReason(reason, 'Kicked');
      console.warn('[Client] Kicked:', msg);
      this._connected = false;
      this._stopPlayKeepAlive();
      this.state.setDisconnectReason(msg);
      this.emit('kicked', { message: msg });
      this.emit('_kicked', msg);
    });

    c.on('disconnect', (info) => {
      const reason = this._extractDisconnectReason(info, 'Disconnected');
      console.warn('[Client] Disconnected:', reason);
      this._connected = false;
      this._stopPlayKeepAlive();
      this.state.setStatus('disconnected');
      this.state.setDisconnectReason(reason);
      this.emit('disconnected', { reason });
    });

    c.on('close', () => {
      if (this._connected) {
        this._connected = false;
        this._stopPlayKeepAlive();
        this.state.setStatus('disconnected');
        this.emit('disconnected', { reason: 'Connection closed' });
      } else {
        // Closed before spawn. RakNet failures always came with an 'error', but a
        // failed NetherNet negotiation (e.g. connecterror:14) only closes — without
        // this, connect() hung until its 300s timeout and the bot sat offline.
        // (Only for the CURRENT client: a destroyed one closing late must not fail the next attempt.)
        if (c === this._client) this.emit('_error', new Error('Connection closed before spawn'));
      }
    });

    // Re-emit raw packets ONLY if something is actually listening. On a busy
    // server this fires hundreds of times a second; with no consumer it is pure
    // overhead on a low-resource host, so skip the emit when unsubscribed.
    c.on('packet', (pkt) => {
      if (this.listenerCount('packet') > 0) this.emit('packet', pkt);
    });
  }

  _extractDisconnectReason(value, fallback) {
    if (typeof value === 'string' && value.trim()) return value;
    if (!value || typeof value !== 'object') return fallback;

    const candidates = [
      value.message,
      value.filtered_message,
      value.reason,
      value.error,
    ];

    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim() && candidate !== 'unknown') {
        return candidate;
      }
    }

    if (typeof value.reason === 'string' && value.reason.trim()) return value.reason;
    return fallback;
  }
}

module.exports = { BedrockProtocolClient, isCloudflareIp };
