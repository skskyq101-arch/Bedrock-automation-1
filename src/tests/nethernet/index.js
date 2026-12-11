'use strict';

/**
 * tests/nethernet/index.js — RakNet / NetherNet transport selection
 *
 *  • probeServer(): reads a NetherNet server's HTTPS /v1/join answer
 *  • real wiring: transport 'nethernet' builds a real bedrock-protocol client and
 *    POSTs its SDP offer (with a=… lines) to /v1/join/<id> over HTTPS
 *  • selection: auto order, fallback both ways, forced transports, remembered
 *    transport, Discord (logs channel) messages
 *
 * Run: npm run test:nethernet
 */

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';       // local self-signed cert
process.env.RAKNET_ANSWER_TIMEOUT_MS = '1500';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { execFileSync } = require('child_process');
const { probeServer, attachHttpSignalling } = require('../../protocol/nethernet_http');
const EventEmitter = require('events');
const { BedrockProtocolClient, isCloudflareIp } = require('../../protocol/client');
const { VersionCache } = require('../../protocol/version_resolver');
const diagnostics = require('../../diagnostics');
const logBus = require('../../discord/log_bus');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nn-test-'));
process.chdir(tmp);                                    // keep .auth_cache out of the repo

function makeCert() {
  const key = path.join(tmp, 'k.pem'); const crt = path.join(tmp, 'c.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt,
    '-days', '1', '-subj', '/CN=127.0.0.1'], { stdio: 'ignore' });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(crt) };
}

/** Fake NetherNet server's HTTPS endpoint. `join` decides the POST answer. */
function startHttps(info, join) {
  const posts = [];
  const srv = https.createServer(makeCert(), (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/join') {
      if (!info) { res.writeHead(404); return res.end('nope'); }
      res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(info));
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { posts.push({ url: req.url, type: req.headers['content-type'], ua: req.headers['user-agent'], body }); join(res); });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port, posts })));
}

function makeClient(port, server = {}) {
  const state = { setStatus() {}, setDisconnectReason() {}, player: {}, inventory: {} };
  const config = {
    server: { address: '127.0.0.1', port, version: '1.26.60', chunkRadius: 2, ...server },
    auth: { mode: 'offline', username: 'NNBot', profilesFolder: path.join(tmp, 'auth') },
    protocol: { raknetBackend: 'jsp-raknet' },
  };
  const c = new BedrockProtocolClient(config, state);
  c.sessionId = 'nn-test';
  // jsp-raknet already "tried" so the existing one-shot pure-JS retry doesn't add calls
  c._planVersion = async () => { c._backendOverride = 'jsp-raknet'; return { primary: '1.26.60', source: 'default', detected: null }; };
  return c;
}

const quiet = async (fn) => {
  const l = console.log; const w = console.warn; console.log = () => {}; console.warn = () => {};
  try { return await fn(); } finally { console.log = l; console.warn = w; }
};
const infos = []; logBus.bus.on('info', (m) => infos.push(m.message));
const fail = (msg, code) => Object.assign(new Error(msg), code ? { code } : {});

const NN_INFO = { protocol: 2225, version: '26.66', transportLayer: 2, onlineAuth: true };
const tests = {};

tests['probeServer: reads transportLayer/protocol; null for a non-NetherNet server'] = async () => {
  const a = await startHttps(NN_INFO, (res) => res.end('x'));
  const p = await probeServer('127.0.0.1', a.port, 2000);
  assert.strictEqual(p.transportLayer, 2); assert.strictEqual(p.protocol, 2225);
  a.srv.close();
  const b = await startHttps(null, (res) => res.end('x'));
  assert.strictEqual(await probeServer('127.0.0.1', b.port, 2000), null);
  b.srv.close();
  assert.strictEqual(await probeServer('127.0.0.1', 1, 500), null);      // closed port
};

tests['real wiring: nethernet transport POSTs a WebRTC offer to /v1/join/<id> (401 → clear error)'] = async () => {
  const s = await startHttps(NN_INFO, (res) => { res.writeHead(401); res.end(); });
  // Only the library's STUN/TURN host lookup is stubbed (it needs internet); the
  // real offer creation, HTTPS POST and error handling all run.
  const werift = require('nethernet/src/werift');
  const realResolve = werift.resolveIceServers;
  werift.resolveIceServers = async (servers) => servers;
  const c = makeClient(s.port, { transport: 'nethernet' });
  process.env.RAKNET_ANSWER_TIMEOUT_MS = '30000';     // ICE gathering (no STUN in a sandbox) takes a few seconds
  let err;
  try { await quiet(() => c.connect()); } catch (e) { err = e; } finally { process.env.RAKNET_ANSWER_TIMEOUT_MS = '1500'; werift.resolveIceServers = realResolve; }
  c.cleanup(); s.srv.close();
  assert.ok(err, 'must fail on 401');
  assert.ok(/NetherNet signalling rejected: HTTP 401/.test(err.message), err.message);
  assert.strictEqual(s.posts.length, 1);
  assert.ok(/^\/v1\/join\/\d+$/.test(s.posts[0].url), s.posts[0].url);
  assert.strictEqual(s.posts[0].type, 'application/sdp');
  assert.strictEqual(s.posts[0].ua, 'libhttpclient/1.0.0.0');
  assert.ok(/^v=0/.test(s.posts[0].body) && /a=candidate/.test(s.posts[0].body), 'SDP offer with inline ICE candidates');
  assert.ok(/HTTP 401/.test(diagnostics.explain(err, { address: 'x', port: 1 }) + diagnostics.explain(Object.assign(new Error('RakNet: x · NetherNet: y'), { code: 'NO_ANSWER', nethernetError: err }), {})));
};

tests['auto: server announcing NetherNet → NetherNet FIRST, RakNet never touched; remembered'] = async () => {
  const s = await startHttps(NN_INFO, (res) => res.end('x'));
  const c = makeClient(s.port);
  const calls = [];
  c._connectOnce = async ({ transport, version }) => { calls.push(`${transport}:${version}`); };
  await quiet(() => c.connect());
  s.srv.close();
  assert.deepStrictEqual(calls, ['nethernet:1.26.60']);                 // protocol 2225 → 1.26.60
  assert.strictEqual(new VersionCache().getTransport('127.0.0.1', s.port), 'nethernet');
  assert.strictEqual(c.getVersionInfo().transport, 'nethernet');
};

tests['auto: plain RakNet server (no HTTPS) → RakNet only'] = async () => {
  const c = makeClient(1);                                   // nothing listens on TCP 1
  const calls = [];
  c._connectOnce = async ({ transport }) => { calls.push(transport); };
  await quiet(() => c.connect());
  assert.deepStrictEqual(calls, ['raknet']);
  assert.strictEqual(new VersionCache().getTransport('127.0.0.1', 1), null);
};

tests['auto: RakNet fails (no answer) → NetherNet joins; Discord logs channel told'] = async () => {
  const c = makeClient(2);
  infos.length = 0;
  const calls = [];
  c._connectOnce = async ({ transport }) => { calls.push(transport); if (transport === 'raknet') throw fail('No answer from x after 45s', 'NO_ANSWER'); };
  await quiet(() => c.connect());
  assert.deepStrictEqual(calls, ['raknet', 'nethernet']);
  assert.ok(infos.some((m) => /RakNet could not join/.test(m)));
  assert.ok(infos.some((m) => /over \*\*NetherNet\*\*/.test(m)));
  assert.strictEqual(new VersionCache().getTransport('127.0.0.1', 2), 'nethernet');
};

tests['auto: both fail → ONE combined error (both reasons) + NetherNet failure reported'] = async () => {
  const c = makeClient(3);
  infos.length = 0;
  c._connectOnce = async ({ transport }) => { throw transport === 'raknet' ? fail('No answer from x', 'NO_ANSWER') : fail('NetherNet signalling rejected: HTTP 404'); };
  let err; try { await quiet(() => c.connect()); } catch (e) { err = e; }
  assert.ok(err && err.raknetError && err.nethernetError);
  assert.strictEqual(err.code, 'NO_ANSWER');
  assert.ok(/RakNet: .*NetherNet: .*404/.test(err.message));
  assert.ok(infos.some((m) => /NetherNet also failed/.test(m)));
  assert.ok(/NetherNet \(the fallback\) failed too/.test(diagnostics.explain(err, { address: 'x', port: 3 })));
};

tests['a kick does NOT switch transport (server was reached)'] = async () => {
  const c = makeClient(4);
  const calls = [];
  c._connectOnce = async ({ transport }) => { calls.push(transport); throw fail('Kicked: You are banned'); };
  let err; try { await quiet(() => c.connect()); } catch (e) { err = e; }
  assert.deepStrictEqual(calls, ['raknet']);
  assert.ok(/Kicked/.test(err.message) && !err.nethernetError);
};

tests['forced transports: raknet never tries NetherNet; nethernet never tries RakNet'] = async () => {
  const a = makeClient(5, { transport: 'raknet' }); const ca = [];
  a._connectOnce = async ({ transport }) => { ca.push(transport); throw fail('No answer', 'NO_ANSWER'); };
  await quiet(() => a.connect()).catch(() => {});
  assert.deepStrictEqual(ca, ['raknet']);
  const b = makeClient(6, { transport: 'nethernet' }); const cb = [];
  b._connectOnce = async ({ transport }) => { cb.push(transport); throw fail('NetherNet signalling rejected: HTTP 401'); };
  await quiet(() => b.connect()).catch(() => {});
  assert.deepStrictEqual(cb, ['nethernet']);
};

tests['remembered NetherNet is tried first; if it breaks RakNet gets its chance and memory clears'] = async () => {
  new VersionCache().set('127.0.0.1', 7, '1.26.60', null, 'nethernet');
  const c = makeClient(7); const calls = [];
  c._connectOnce = async ({ transport }) => { calls.push(transport); if (transport === 'nethernet') throw fail('Connection closed before spawn'); };
  await quiet(() => c.connect());
  assert.deepStrictEqual(calls, ['nethernet', 'raknet']);
  assert.strictEqual(new VersionCache().getTransport('127.0.0.1', 7), null);
};

tests['closed-before-spawn rejects the attempt (no 300s hang) — current client only'] = async () => {
  const src = fs.readFileSync(path.join(__dirname, '../../protocol/client.js'), 'utf8');
  assert.ok(/if \(c === this\._client\) this\.emit\('_error', new Error\('Connection closed before spawn'\)\)/.test(src));
};

tests['signalling failure after the attempt was abandoned never crashes the process (unhandled rejection)'] = async () => {
  const { SignalType } = require('nethernet/src/signalling');
  const s = await startHttps(NN_INFO, (res) => { res.writeHead(500); res.end(); });
  const mk = () => {
    const nn = { rtcConnection: { iceGatheringState: 'complete', localDescription: { sdp: 'v=0\r\n' } }, networkId: 1n, connectionId: 1n, serverNetworkId: 1n, handleSignal() {}, identity: null };
    const client = new EventEmitter();             // NO 'error' listener: emit('error') would throw
    client.connection = { nethernet: nn };
    attachHttpSignalling(client, { host: '127.0.0.1', port: s.port });
    return { client, nn };
  };
  // (a) no listener left → must resolve, not reject
  const a = mk();
  await a.nn.signalHandler({ type: SignalType.ConnectRequest });
  // (b) client already closed → silent, nothing emitted
  const b = mk(); b.client._closed = true; let emitted = 0; b.client.on('error', () => { emitted++; });
  await b.nn.signalHandler({ type: SignalType.ConnectRequest });
  assert.strictEqual(emitted, 0);
  // (c) live client with a listener still gets the real reason
  const c = mk(); let got = null; c.client.on('error', (e) => { got = e; });
  await c.nn.signalHandler({ type: SignalType.ConnectRequest });
  assert.ok(/HTTP 500/.test(got?.message), got?.message);
  s.srv.close();
};

tests['Cloudflare proxy addresses are recognised (bedrock.battlepie.net → 104.21.13.185)'] = () => {
  assert.ok(isCloudflareIp('104.21.13.185'));
  assert.ok(isCloudflareIp('172.67.1.1'));
  assert.ok(!isCloudflareIp('50.114.4.92'));          // CherryCraft / TCPShield
  assert.ok(!isCloudflareIp('127.0.0.1'));
  assert.ok(!isCloudflareIp('play.example.com'));
};

tests['ICE candidates with a hostname are resolved to IPv4 (Geyser / BattlePie)'] = async () => {
  const { resolveCandidateHosts } = require('../../protocol/nethernet_http');
  const sdp = 'v=0\r\na=candidate:1 1 udp 2130706431 localhost 19132 typ host\r\na=candidate:2 1 udp 1 10.0.0.1 19133 typ host\r\n';
  const out = await resolveCandidateHosts(sdp);
  assert.ok(out.includes(' 127.0.0.1 19132 typ host'), out);
  assert.ok(out.includes(' 10.0.0.1 19133 typ host'), out);
};

tests['A server newer than minecraft-data advertises its own protocol (BattlePie 26.70 = 2259)'] = () => {
  const resolver = require('../../protocol/version_resolver');
  const m = resolver.mapToSupported(resolver.getSupportedMap(), { version: '26.70', protocol: 2259 });
  assert.ok(m.libraryOutdated && m.version, JSON.stringify(m));
  const c = new BedrockProtocolClient({ server: { address: 'x', port: 443 }, auth: {} });
  c._versionInfo = { active: m.version, protocol: 2259, libraryOutdated: true };
  const bedrock = require('bedrock-protocol');
  const orig = bedrock.createClient;
  let opts = null;
  bedrock.createClient = () => { const e = new EventEmitter(); e.options = {}; e.connection = {}; opts = e.options; return e; };
  try { c._connectOnce({ version: m.version, resolvedHost: '127.0.0.1', address: 'x', port: 443 }).catch(() => {}); } finally { bedrock.createClient = orig; }
  assert.strictEqual(opts.protocolVersion, 2259);
  c._abortPendingConnect?.('test done');
  c._destroyClient?.();
};

(async () => {
  let passed = 0; let failed = 0;
  console.log('\n[Transport Tests: RakNet / NetherNet]\n');
  for (const [name, fn] of Object.entries(tests)) {
    try { await fn(); console.log(`  ✓ ${name}`); passed++; } catch (e) { console.log(`  ✕ ${name}\n    ${e.stack?.split('\n').slice(0, 3).join('\n    ') || e.message}`); failed++; }
  }
  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})();
