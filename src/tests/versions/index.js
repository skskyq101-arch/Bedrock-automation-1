'use strict';

/**
 * tests/versions/index.js — version auto-detect tests (no network needed)
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const resolver = require('../../protocol/version_resolver');
const { StateManager } = require('../../state');
const { BedrockProtocolClient } = require('../../protocol/client');

// A small synthetic table so expectations never drift with library updates.
const MAP = {
  '1.26.60': 2225,
  '1.26.40': 1000 + 40,   // deliberately not real ids — only ordering matters
  '1.26.30': 1000 + 30,
  '1.26.20': 975,
  '1.26.10': 944,
  '1.21.130': 898,
  '1.21.93': 819,
  '1.20.15': 594,
  '1.20.10': 594,
  '1.16.201': 422,
};
// Make protocol ids monotonic with version for the ladder tests.
MAP['1.26.40'] = 1400; MAP['1.26.30'] = 1300;

function tmpFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vcache-')), 'version_cache.json');
}

function makeClient() {
  const c = new BedrockProtocolClient({ server: { version: 'latest' }, auth: {}, protocol: {} }, new StateManager());
  c._versionCache = new resolver.VersionCache(tmpFile());
  return c;
}

const tests = {
  // ── mapping ───────────────────────────────────────────────────────────────
  'map: exact protocol id wins': () => {
    const r = resolver.mapToSupported(MAP, { version: '1.26.60', protocol: '2225' });
    assert.strictEqual(r.version, '1.26.60');
    assert.strictEqual(r.how, 'protocol');
  },

  'map: unknown patch build (1.26.62) with known protocol maps to 1.26.60': () => {
    const r = resolver.mapToSupported(MAP, { version: '1.26.62', protocol: 2225 });
    assert.strictEqual(r.version, '1.26.60');
    assert.strictEqual(r.libraryOutdated, false);
  },

  'map: shared protocol prefers the version the pong named': () => {
    assert.strictEqual(resolver.mapToSupported(MAP, { version: '1.20.15', protocol: 594 }).version, '1.20.15');
    assert.strictEqual(resolver.mapToSupported(MAP, { version: '1.20.10', protocol: 594 }).version, '1.20.10');
  },

  'map: server newer than library → newest supported + libraryOutdated flag': () => {
    const r = resolver.mapToSupported(MAP, { version: '1.26.70', protocol: 2259 });
    assert.strictEqual(r.version, '1.26.60');
    assert.strictEqual(r.libraryOutdated, true);
  },

  'map: version-only pong (no protocol) uses nearest lower': () => {
    assert.strictEqual(resolver.mapToSupported(MAP, { version: '1.21.95' }).version, '1.21.93');
    assert.strictEqual(resolver.mapToSupported(MAP, { version: '1.26.20' }).version, '1.26.20');
    assert.strictEqual(resolver.mapToSupported(MAP, { version: '1.26.99' }).libraryOutdated, true);
  },

  'map: older than anything supported → oldest supported': () => {
    assert.strictEqual(resolver.mapToSupported(MAP, { version: '1.12.0' }).version, '1.16.201');
  },

  'map: protocol between known ids → nearest lower protocol': () => {
    const r = resolver.mapToSupported(MAP, { version: '', protocol: 1000 });
    assert.strictEqual(r.version, '1.26.20');   // 975 is the highest id <= 1000
    assert.strictEqual(r.how, 'nearest-protocol');
  },

  'map: garbage pong → null (caller falls back)': () => {
    assert.strictEqual(resolver.mapToSupported(MAP, {}).version, null);
    assert.strictEqual(resolver.mapToSupported({}, { version: '1.26.60' }).version, null);
  },

  'clamp: typed 1.26.62 never throws "Unsupported version"': () => {
    assert.strictEqual(resolver.clampToSupported(MAP, '1.26.62').version, '1.26.60');
    assert.strictEqual(resolver.clampToSupported(MAP, '1.26.20').how, 'exact');
  },

  'map against the REAL installed bedrock-protocol table': () => {
    const real = resolver.getSupportedMap();
    assert(Object.keys(real).length > 20, 'supported table should not be empty');
    const r = resolver.mapToSupported(real, { version: '1.26.62', protocol: 2225 });
    assert(r.version && real[r.version], `mapped version must be accepted by the library, got ${r.version}`);
  },

  // ── candidates ────────────────────────────────────────────────────────────
  'candidates: primary first, no duplicates, bounded': () => {
    const c = resolver.buildCandidates(MAP, '1.26.20', { direction: 'unknown', max: 4 });
    assert.strictEqual(c[0], '1.26.20');
    assert.strictEqual(new Set(c).size, c.length);
    assert(c.length <= 4);
  },

  'candidates: "newer" tries the next newer version first': () => {
    const c = resolver.buildCandidates(MAP, '1.26.20', { direction: 'newer' });
    assert.strictEqual(c[1], '1.26.30');
  },

  'candidates: "older" tries the next older version first': () => {
    const c = resolver.buildCandidates(MAP, '1.26.20', { direction: 'older' });
    assert.strictEqual(c[1], '1.26.10');
  },

  'candidates: shared-protocol versions are not retried as separate attempts': () => {
    const c = resolver.buildCandidates(MAP, '1.20.15', { direction: 'unknown', max: 10 });
    assert(!(c.includes('1.20.15') && c.includes('1.20.10')));
  },

  // ── failure classification ────────────────────────────────────────────────
  'classify: outdated client → newer': () => {
    assert.strictEqual(resolver.classifyVersionFailure(new Error('Kicked: Outdated client! Please use 1.26.60')).direction, 'newer');
  },

  'classify: outdated server → older': () => {
    assert.strictEqual(resolver.classifyVersionFailure(new Error('Kicked: Outdated server!')).direction, 'older');
  },

  'classify: VERSION_MISMATCH code is honoured': () => {
    const e = new Error('x'); e.code = 'VERSION_MISMATCH'; e.direction = 'older';
    assert.strictEqual(resolver.classifyVersionFailure(e).direction, 'older');
  },

  'classify: timeouts, bans and auth errors are NOT version problems': () => {
    assert.strictEqual(resolver.classifyVersionFailure(new Error('Connect timed out')), null);
    assert.strictEqual(resolver.classifyVersionFailure(new Error('Kicked: You are banned')), null);
    assert.strictEqual(resolver.classifyVersionFailure(new Error('Connection timed out (300s)')), null);
    assert.strictEqual(resolver.classifyVersionFailure(new Error('Xbox auth token expired')), null);
  },

  // ── cache ─────────────────────────────────────────────────────────────────
  'cache: persists across instances, case-insensitive host, forget works': () => {
    const f = tmpFile();
    const a = new resolver.VersionCache(f);
    a.set('Play.Example.NET', 19132, '1.26.40');
    const b = new resolver.VersionCache(f);
    assert.strictEqual(b.get('play.example.net', 19132), '1.26.40');
    assert.strictEqual(b.get('play.example.net', 25565), null);
    b.forget('play.example.net', 19132);
    assert.strictEqual(new resolver.VersionCache(f).get('play.example.net', 19132), null);
  },

  'cache: corrupt file is ignored, not fatal': () => {
    const f = tmpFile();
    fs.writeFileSync(f, '{not json');
    assert.strictEqual(new resolver.VersionCache(f).get('a.b', 19132), null);
  },

  // ── ping retries ──────────────────────────────────────────────────────────
  'ping: retries after failures and returns the first good pong': async () => {
    let n = 0;
    const fake = { ping: async () => { n++; if (n < 3) throw new Error('Ping timed out'); return { version: '1.26.60', protocol: '2225' }; } };
    const pong = await resolver.pingServer(fake, '1.2.3.4', 19132, { attempts: 3, timeout: 50 });
    assert.strictEqual(n, 3);
    assert.strictEqual(pong.version, '1.26.60');
  },

  'ping: returns null (never throws) when every attempt fails': async () => {
    const fake = { ping: async () => { throw new Error('nope'); } };
    assert.strictEqual(await resolver.pingServer(fake, 'x', 1, { attempts: 2, timeout: 50 }), null);
  },

  // ── client integration (stubbed network) ─────────────────────────────────
  'client plan: ping result is mapped onto a supported version': async () => {
    const c = makeClient();
    const orig = resolver.pingServer;
    resolver.pingServer = async () => ({ version: '1.26.62', protocol: '2225' });
    try {
      const map = resolver.getSupportedMap();
      const plan = await c._planVersion({ address: 'h', resolvedHost: '1.1.1.1', port: 19132, requested: 'latest', autoMode: true, map });
      assert.strictEqual(plan.source, 'ping');
      assert(map[plan.primary], 'primary must be a version the library accepts');
      assert.strictEqual(c.getVersionInfo().detected, '1.26.62');
    } finally { resolver.pingServer = orig; }
  },

  'client plan: failed ping falls back to the cached working version': async () => {
    const c = makeClient();
    c._versionCache.set('h', 19132, '1.26.20');
    const orig = resolver.pingServer;
    resolver.pingServer = async () => null;
    try {
      const plan = await c._planVersion({ address: 'h', resolvedHost: '1.1.1.1', port: 19132, requested: 'latest', autoMode: true, map: resolver.getSupportedMap() });
      assert.strictEqual(plan.source, 'cache');
      assert.strictEqual(plan.primary, '1.26.20');
    } finally { resolver.pingServer = orig; }
  },

  'client plan: failed ping + empty cache uses a library-supported default': async () => {
    const c = makeClient();
    const orig = resolver.pingServer;
    resolver.pingServer = async () => null;
    try {
      const map = resolver.getSupportedMap();
      const plan = await c._planVersion({ address: 'h', resolvedHost: '1.1.1.1', port: 19132, requested: 'latest', autoMode: true, map });
      assert.strictEqual(plan.source, 'default');
      assert(map[plan.primary]);
    } finally { resolver.pingServer = orig; }
  },

  'client plan: manual version unknown to the library is clamped, not thrown': async () => {
    const c = makeClient();
    const map = resolver.getSupportedMap();
    const plan = await c._planVersion({ address: 'h', resolvedHost: '1.1.1.1', port: 19132, requested: '1.26.62', autoMode: false, map });
    assert(map[plan.primary]);
    assert.strictEqual(c.getVersionInfo().mode, 'manual');
  },

  'client connect: "outdated client" retries a newer version, then caches it': async () => {
    const c = makeClient();
    c.config.server = { address: '127.0.0.1', port: 19132, version: 'latest' };
    const map = resolver.getSupportedMap();
    const calls = [];
    c._planVersion = async () => ({ primary: '1.26.20', source: 'ping', detected: '1.26.20' });
    c._connectOnce = async ({ version }) => {
      calls.push(version);
      if (calls.length === 1) { const e = new Error('Server rejected client'); e.code = 'VERSION_MISMATCH'; e.direction = 'newer'; throw e; }
    };
    await c.connect();
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[0], '1.26.20');
    assert(resolver.compareVersions(calls[1], calls[0]) > 0, `second try should be newer: ${calls}`);
    assert(map[calls[1]]);
    assert.strictEqual(c._versionCache.get('127.0.0.1', 19132), calls[1]);
  },

  'client connect: a plain timeout is NOT retried with other versions': async () => {
    const c = makeClient();
    // transport 'raknet' = RakNet only (the default 'auto' would go on to try NetherNet after a timeout)
    c.config.server = { address: '127.0.0.1', port: 19132, version: 'latest', transport: 'raknet' };
    let n = 0;
    c._planVersion = async () => ({ primary: '1.26.60', source: 'ping' });
    c._connectOnce = async () => { n++; throw new Error('Connect timed out'); };
    await assert.rejects(() => c.connect(), /timed out/);
    assert.strictEqual(n, 1);
  },

  'client connect: manual version is never auto-changed': async () => {
    const c = makeClient();
    c.config.server = { address: '127.0.0.1', port: 19132, version: '1.26.20' };
    let n = 0;
    c._planVersion = async () => ({ primary: '1.26.20', source: 'explicit' });
    c._connectOnce = async () => { n++; const e = new Error('x'); e.code = 'VERSION_MISMATCH'; e.direction = 'newer'; throw e; };
    await assert.rejects(() => c.connect(), /x/);
    assert.strictEqual(n, 1);
  },

  'client connect: stops after VERSION_MAX_ATTEMPTS': async () => {
    const c = makeClient();
    c.config.server = { address: '127.0.0.1', port: 19132, version: 'latest' };
    let n = 0;
    c._planVersion = async () => ({ primary: '1.26.20', source: 'ping' });
    c._connectOnce = async () => { n++; const e = new Error('mismatch'); e.code = 'VERSION_MISMATCH'; e.direction = 'unknown'; throw e; };
    await assert.rejects(() => c.connect(), /mismatch/);
    assert(n >= 2 && n <= 6, `expected 2-6 attempts, got ${n}`);
  },

  'client connect: unknown mismatch alternates around the first choice': async () => {
    const c = makeClient();
    c.config.server = { address: '127.0.0.1', port: 19132, version: 'latest' };
    const seen = [];
    c._planVersion = async () => ({ primary: '1.26.20', source: 'ping' });
    c._connectOnce = async ({ version }) => { seen.push(version); const e = new Error('m'); e.code = 'VERSION_MISMATCH'; e.direction = 'unknown'; throw e; };
    await assert.rejects(() => c.connect(), /m/);
    assert.strictEqual(seen[0], '1.26.20');
    assert(resolver.compareVersions(seen[1], seen[0]) < 0, 'second try is the closest OLDER version');
    assert(resolver.compareVersions(seen[2], seen[0]) > 0, 'third try is the closest NEWER version');
  },

  // ── cancellation / overlapping connects (regression for the /join + /leave race) ──
  'connect: a newer connect() cancels the older one and never touches its client': async () => {
    const c = makeClient();
    c.config.server = { address: '127.0.0.1', port: 19132, version: 'latest' };
    let calls = 0;
    c._planVersion = async () => { const n = ++calls; await new Promise((r) => setTimeout(r, n === 1 ? 150 : 5)); return { primary: '1.26.20', source: 'ping' }; };
    let once = 0;
    c._connectOnce = async () => { once++; };
    const first = c.connect();
    await new Promise((r) => setTimeout(r, 20));
    const second = c.connect();
    await assert.rejects(() => first, (e) => e.code === 'CONNECT_ABORTED');
    await second;
    assert.strictEqual(once, 1, 'only the newest attempt may connect');
  },

  'connect: disconnect() (manual /leave) during planning cancels the attempt': async () => {
    const c = makeClient();
    c.config.server = { address: '127.0.0.1', port: 19132, version: 'latest' };
    c._planVersion = async () => { await new Promise((r) => setTimeout(r, 100)); return { primary: '1.26.20', source: 'ping' }; };
    let once = 0;
    c._connectOnce = async () => { once++; };
    const p = c.connect();
    await new Promise((r) => setTimeout(r, 20));
    await c.disconnect('Manual leave');
    await assert.rejects(() => p, (e) => e.code === 'CONNECT_ABORTED');
    assert.strictEqual(once, 0);
  },

  'connect: abort rejects a login that is already in flight': async () => {
    const bedrock = require('bedrock-protocol');
    const EventEmitter = require('events');
    const real = bedrock.createClient;
    bedrock.createClient = () => Object.assign(new EventEmitter(), { close() {}, write() {} });
    try {
      const c = makeClient();
      c.config.server = { address: '127.0.0.1', port: 19132, version: '1.26.20' };
      const p = c.connect();
      await new Promise((r) => setTimeout(r, 50));
      c._abortPendingConnect('test');
      await assert.rejects(() => p, (e) => e.code === 'CONNECT_ABORTED');
    } finally { bedrock.createClient = real; }
  },

  'plan: typed Java port 25565 with no answer → falls back to Bedrock 19132 if it answers': async () => {
    const c = makeClient();
    c.config.server = { address: 'h', port: 25565, version: 'latest' };
    const orig = resolver.pingServer;
    resolver.pingServer = async (_b, _h, port) => (port === 19132 ? { version: '1.26.60', protocol: '2225' } : null);
    try {
      const plan = await c._planVersion({ address: 'h', resolvedHost: '1.1.1.1', port: 25565, requested: 'latest', autoMode: true, map: resolver.getSupportedMap() });
      assert.strictEqual(plan.port, 19132);
      assert.strictEqual(c.config.server.port, 19132);
      assert.strictEqual(plan.source, 'ping');
    } finally { resolver.pingServer = orig; }
  },

  'plan: a non-Java port is never silently changed': async () => {
    const c = makeClient();
    c.config.server = { address: 'h', port: 30000, version: 'latest' };
    const orig = resolver.pingServer;
    resolver.pingServer = async () => null;
    try {
      const plan = await c._planVersion({ address: 'h', resolvedHost: '1.1.1.1', port: 30000, requested: 'latest', autoMode: true, map: resolver.getSupportedMap() });
      assert.strictEqual(plan.port, undefined);
      assert.strictEqual(c.config.server.port, 30000);
    } finally { resolver.pingServer = orig; }
  },

  'connect: a server that never answers fails fast as NO_ANSWER (not "login stalled")': async () => {
    process.env.RAKNET_ANSWER_TIMEOUT_MS = '120';
    const bedrock = require('bedrock-protocol');
    const EventEmitter = require('events');
    const real = bedrock.createClient;
    bedrock.createClient = () => Object.assign(new EventEmitter(), { close() {}, write() {} });
    try {
      const c = makeClient();
      c.config.server = { address: 'dead.example', port: 19132, version: '1.26.20' };
      c.config.auth = { mode: 'offline', username: 'x' };
      await assert.rejects(() => c.connect(), (e) => e.code === 'NO_ANSWER' && /never replied/.test(e.message));
    } finally { bedrock.createClient = real; delete process.env.RAKNET_ANSWER_TIMEOUT_MS; }
  },

  'connect: a first packet from the server cancels the no-answer timeout': async () => {
    process.env.RAKNET_ANSWER_TIMEOUT_MS = '150';
    process.env.LOGIN_SPAWN_TIMEOUT_MS = '99999';
    const bedrock = require('bedrock-protocol');
    const EventEmitter = require('events');
    const real = bedrock.createClient;
    let fake;
    bedrock.createClient = () => (fake = Object.assign(new EventEmitter(), { close() {}, write() {} }));
    try {
      const c = makeClient();
      c.config.server = { address: 'slow.example', port: 19132, version: '1.26.20' };
      c.config.auth = { mode: 'offline', username: 'x' };
      const p = c.connect();
      await new Promise((r) => setTimeout(r, 40));
      fake.emit('packet', { data: { name: 'network_settings' } });
      let settled = false;
      p.then(() => { settled = true; }, () => { settled = true; });
      await new Promise((r) => setTimeout(r, 300));
      assert.strictEqual(settled, false, 'answered server must not be failed as NO_ANSWER');
      c._abortPendingConnect('test');
      await assert.rejects(() => p, (e) => e.code === 'CONNECT_ABORTED');
    } finally { bedrock.createClient = real; delete process.env.RAKNET_ANSWER_TIMEOUT_MS; delete process.env.LOGIN_SPAWN_TIMEOUT_MS; }
  },

  // ── plain-UDP ping / JS-backend fallback ─────────────────────────────────
  'udpPing: gets a real pong from a real bedrock-protocol server': async () => {
    const bedrock = require('bedrock-protocol');
    const port = 20100 + Math.floor(Math.random() * 400);
    const server = bedrock.createServer({ host: '127.0.0.1', port, version: '1.26.30', offline: true, raknetBackend: 'jsp-raknet', maxPlayers: 7 });
    try {
      await new Promise((r) => setTimeout(r, 300));
      const ad = await resolver.udpPing('127.0.0.1', port, 2000);
      assert(ad, 'expected a pong');
      assert.strictEqual(ad.version, '1.26.30');
      assert.strictEqual(Number(ad.protocol), resolver.getSupportedMap()['1.26.30']);
      assert.strictEqual(Number(ad.playersMax), 7);
      assert(ad.latencyMs >= 0);
    } finally { try { server.close(); } catch {} }
  },

  'udpPing: nothing listening → null, never throws, respects the timeout': async () => {
    const t0 = Date.now();
    const ad = await resolver.udpPing('127.0.0.1', 20999, 400);
    assert.strictEqual(ad, null);
    assert(Date.now() - t0 < 1500);
  },

  'cache: backend is remembered and cleared again': () => {
    const f = tmpFile();
    const c = new resolver.VersionCache(f);
    c.set('h', 19132, '1.26.60', 'jsp-raknet');
    assert.strictEqual(new resolver.VersionCache(f).getBackend('h', 19132), 'jsp-raknet');
    c.set('h', 19132, '1.26.60', null);
    assert.strictEqual(new resolver.VersionCache(f).getBackend('h', 19132), null);
  },

  'plan: native ping fails but plain UDP answers → pure-JS backend is selected': async () => {
    const c = makeClient();
    c.config.server = { address: 'h', port: 19132, version: 'latest' };
    const o1 = resolver.pingServer, o2 = resolver.udpPingRetry;
    resolver.pingServer = async () => null;
    resolver.udpPingRetry = async () => ({ version: '1.26.60', protocol: '2225' });
    try {
      const plan = await c._planVersion({ address: 'h', resolvedHost: '1.1.1.1', port: 19132, requested: 'latest', autoMode: true, map: resolver.getSupportedMap() });
      assert.strictEqual(c._backendOverride, 'jsp-raknet');
      assert.strictEqual(plan.source, 'ping');
      assert.strictEqual(c.getVersionInfo().backend, 'jsp-raknet');
    } finally { resolver.pingServer = o1; resolver.udpPingRetry = o2; }
  },

  'plan: nothing answers on either path → default backend, falls through to cache/default': async () => {
    const c = makeClient();
    c.config.server = { address: 'h', port: 19132, version: 'latest' };
    const o1 = resolver.pingServer, o2 = resolver.udpPingRetry;
    resolver.pingServer = async () => null;
    resolver.udpPingRetry = async () => null;
    try {
      const plan = await c._planVersion({ address: 'h', resolvedHost: '1.1.1.1', port: 19132, requested: 'latest', autoMode: true, map: resolver.getSupportedMap() });
      assert.strictEqual(c._backendOverride, null);
      assert.strictEqual(plan.source, 'default');
    } finally { resolver.pingServer = o1; resolver.udpPingRetry = o2; }
  },

  'plan: native ping works → backend override is cleared (stale cache cannot stick)': async () => {
    const c = makeClient();
    c._versionCache.set('h', 19132, '1.26.60', 'jsp-raknet');
    c._backendOverride = 'jsp-raknet';
    const o1 = resolver.pingServer;
    resolver.pingServer = async () => ({ version: '1.26.60', protocol: '2225' });
    try {
      await c._planVersion({ address: 'h', resolvedHost: '1.1.1.1', port: 19132, requested: 'latest', autoMode: true, map: resolver.getSupportedMap() });
      assert.strictEqual(c._backendOverride, null);
    } finally { resolver.pingServer = o1; }
  },

  'connect: NO_ANSWER is retried ONCE with the pure-JS backend, same version': async () => {
    const c = makeClient();
    c.config.server = { address: '127.0.0.1', port: 19132, version: 'latest' };
    const seen = [];
    c._planVersion = async () => ({ primary: '1.26.60', source: 'default' });
    c._connectOnce = async ({ version }) => {
      seen.push([version, c._backendOverride]);
      if (seen.length === 1) { const e = new Error('no answer'); e.code = 'NO_ANSWER'; throw e; }
    };
    await c.connect();
    assert.deepStrictEqual(seen, [['1.26.60', null], ['1.26.60', 'jsp-raknet']]);
    assert.strictEqual(c._versionCache.getBackend('127.0.0.1', 19132), 'jsp-raknet', 'working backend remembered for next time');
  },

  'connect: NO_ANSWER on both backends fails after exactly two tries (no loop)': async () => {
    const c = makeClient();
    // transport 'raknet' = RakNet only (the default 'auto' would go on to try NetherNet afterwards)
    c.config.server = { address: '127.0.0.1', port: 19132, version: 'latest', transport: 'raknet' };
    let n = 0;
    c._planVersion = async () => ({ primary: '1.26.60', source: 'default' });
    c._connectOnce = async () => { n++; const e = new Error('no answer'); e.code = 'NO_ANSWER'; throw e; };
    await assert.rejects(() => c.connect(), (e) => e.code === 'NO_ANSWER');
    assert.strictEqual(n, 2);
  },

  'connect: the backend override really reaches bedrock.createClient': async () => {
    const bedrock = require('bedrock-protocol');
    const EventEmitter = require('events');
    const real = bedrock.createClient;
    let captured = null;
    bedrock.createClient = (o) => { captured = o; return Object.assign(new EventEmitter(), { close() {}, write() {} }); };
    try {
      const c = makeClient();
      c.config.server = { address: '127.0.0.1', port: 19132, version: '1.26.20' };
      c.config.auth = { mode: 'offline', username: 'x' };
      c._versionCache.set('127.0.0.1', 19132, '1.26.20', 'jsp-raknet');
      const p = c.connect();
      await new Promise((r) => setTimeout(r, 60));
      assert.strictEqual(captured.raknetBackend, 'jsp-raknet');
      c._abortPendingConnect('test');
      await assert.rejects(() => p, (e) => e.code === 'CONNECT_ABORTED');
    } finally { bedrock.createClient = real; }
  },

  '/ping diagnose(): every combination gives the right advice': () => {
    const { diagnose } = require('../../discord/ping_command');
    assert(/server answers/.test(diagnose({ native: { ok: true }, udp: {} })));
    assert(/pure-JS RakNet backend/.test(diagnose({ native: { ok: false }, udp: {} })));
    assert(/No answer at all/.test(diagnose({ native: { ok: false }, udp: null })));
    assert(/Native RakNet works/.test(diagnose({ native: { ok: true }, udp: null })));
  },
};

async function run() {
  let passed = 0, failed = 0;
  console.log('\n[Version Auto-detect Tests]\n');
  for (const [name, fn] of Object.entries(tests)) {
    try {
      await fn();
      console.log(`  ✓ ${name}`);
      passed++;
    } catch (e) {
      console.log(`  ✕ ${name}`);
      console.log(`    ${e.message}`);
      failed++;
    }
  }
  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  return failed === 0;
}

if (require.main === module) run().then((ok) => process.exit(ok ? 0 : 1));
module.exports = { tests, run };
