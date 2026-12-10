'use strict';

/**
 * tests/diagnostics/index.js — timeline, environment checks, reports, live debug
 */

const assert = require('assert');
const diagnostics = require('../../diagnostics');
const { bus } = require('../../discord/log_bus');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function capture() {
  const got = [];
  const onInfo = (m) => got.push({ kind: 'info', ...m });
  const onErr = (m) => got.push({ kind: 'error', ...m });
  bus.on('info', onInfo); bus.on('error', onErr);
  return { got, stop: () => { bus.removeListener('info', onInfo); bus.removeListener('error', onErr); } };
}

const iface = (name, address, internal = false) => ({ [name]: [{ family: 'IPv4', address, internal }] });

const tests = {
  'timeline: keeps only the latest events and is per session': () => {
    diagnostics.clearTimeline('t1'); diagnostics.clearTimeline('t2');
    for (let i = 0; i < diagnostics.MAX_EVENTS + 10; i++) diagnostics.record('t1', `e${i}`);
    diagnostics.record('t2', 'other');
    const tl = diagnostics.getTimeline('t1');
    assert.strictEqual(tl.length, diagnostics.MAX_EVENTS);
    assert.strictEqual(tl[tl.length - 1].text, `e${diagnostics.MAX_EVENTS + 9}`);
    assert.strictEqual(diagnostics.getTimeline('t2').length, 1);
  },

  'env: old Node is flagged': () => {
    const e = diagnostics.environment({ nodeVersion: 'v20.11.0', interfaces: iface('Ethernet', '192.168.1.5'), platform: 'win32' });
    assert(e.warnings.some((w) => /too old/.test(w) && /24/.test(w)));
    const ok = diagnostics.environment({ nodeVersion: 'v24.1.0', interfaces: iface('Ethernet', '192.168.1.5'), platform: 'win32' });
    assert(!ok.warnings.some((w) => /too old/.test(w)));
  },

  'env: WSL is detected (proc version and env var)': () => {
    const a = diagnostics.environment({ platform: 'linux', nodeVersion: 'v24.0.0', interfaces: iface('eth0', '172.20.1.2'), readProcVersion: () => 'Linux version 5.15 microsoft-standard-WSL2', env: {} });
    assert(a.warnings.some((w) => /WSL/.test(w)));
    const b = diagnostics.environment({ platform: 'linux', nodeVersion: 'v24.0.0', interfaces: iface('eth0', '10.0.0.2'), readProcVersion: () => 'Linux version 6.1 generic', env: { WSL_DISTRO_NAME: 'Ubuntu' } });
    assert(b.warnings.some((w) => /WSL/.test(w)));
    const c = diagnostics.environment({ platform: 'linux', nodeVersion: 'v24.0.0', interfaces: iface('eth0', '10.0.0.2'), readProcVersion: () => 'Linux version 6.1 generic', env: {} });
    assert(!c.warnings.some((w) => /WSL/.test(w)));
    const w = diagnostics.environment({ platform: 'win32', nodeVersion: 'v24.0.0', interfaces: iface('Wi-Fi', '192.168.0.9'), env: {} });
    assert(!w.warnings.some((x) => /WSL/.test(x)), 'WSL check never fires on Windows itself');
  },

  'env: VPN / virtual adapters are listed, normal ones are not flagged': () => {
    const interfaces = { ...iface('Wi-Fi', '192.168.1.8'), ...iface('WARP', '172.16.0.2'), ...iface('vEthernet (WSL)', '172.27.0.1'), ...iface('Loopback', '127.0.0.1', true) };
    const e = diagnostics.environment({ nodeVersion: 'v24.0.0', platform: 'win32', interfaces });
    const warn = e.warnings.find((w) => /VPN/.test(w));
    assert(warn && /WARP/.test(warn) && /vEthernet/.test(warn));
    assert(!/Wi-Fi/.test(warn), 'the real adapter is not blamed');
    assert(e.lines.some((l) => /Wi-Fi 192\.168\.1\.8/.test(l)));
    const clean = diagnostics.environment({ nodeVersion: 'v24.0.0', platform: 'win32', interfaces: iface('Wi-Fi', '192.168.1.8') });
    assert(!clean.warnings.some((w) => /VPN/.test(w)));
  },

  'env: no usable adapter is reported': () => {
    const e = diagnostics.environment({ nodeVersion: 'v24.0.0', platform: 'win32', interfaces: iface('Loopback', '127.0.0.1', true) });
    assert(e.warnings.some((w) => /No active IPv4/.test(w)));
  },

  'explain: each failure class gets specific advice': () => {
    const noAns = diagnostics.explain(Object.assign(new Error('x'), { code: 'NO_ANSWER' }), { address: 'a.b', port: 19132 });
    assert(/Firewall/i.test(noAns) && /VPN/.test(noAns) && /WSL/.test(noAns) && /\/ping/.test(noAns) && /a\.b:19132/.test(noAns));
    assert(/timed out|never answered/i.test(diagnostics.explain(new Error('Connect timed out'))) || /Firewall/.test(diagnostics.explain(new Error('Connect timed out'))));
    assert(/banned/.test(diagnostics.explain(new Error('Kicked: You are banned'))));
    assert(/whitelist/i.test(diagnostics.explain(new Error('Kicked: not whitelisted'))));
    assert(/full/.test(diagnostics.explain(new Error('Kicked: server is full'))));
    assert(/version/i.test(diagnostics.explain(Object.assign(new Error('x'), { code: 'VERSION_MISMATCH' }))));
    assert(/Microsoft/.test(diagnostics.explain(new Error('XSTS auth failed'))));
    assert(/cancelled on purpose/.test(diagnostics.explain(Object.assign(new Error('x'), { code: 'CONNECT_ABORTED' }))));
    assert(/Unknown failure/.test(diagnostics.explain(new Error('something odd'))));
  },

  'report: contains failure, advice, timeline and environment; fits one embed': () => {
    diagnostics.clearTimeline('r1');
    for (let i = 0; i < 60; i++) diagnostics.record('r1', `step ${i} ${'x'.repeat(120)}`);
    const text = diagnostics.buildReport('r1', {
      error: Object.assign(new Error('No answer from h:19132 after 45s'), { code: 'NO_ANSWER' }),
      address: 'h', port: 19132, title: '/join failed',
      envOverride: { lines: ['Node v24.0.0 on win32/x64'], warnings: ['VPN / virtual adapter(s) active: WARP 172.16.0.2.'] },
    });
    assert(/\/join failed/.test(text) && /No answer from h:19132/.test(text));
    assert(/Firewall/.test(text) && /Timeline/.test(text) && /Environment/.test(text) && /Found on your machine/.test(text) && /WARP/.test(text));
    assert(text.length <= 3900, `report too long: ${text.length}`);
  },

  'report: works with no error and no events': () => {
    diagnostics.clearTimeline('r2');
    const text = diagnostics.buildReport('r2', { address: 'h', port: 1, envOverride: { lines: ['x'], warnings: [] } });
    assert(/Connection report/.test(text) && !/What failed/.test(text) && !/Timeline/.test(text));
  },

  'postReport: goes to the logs bus, rate-limited unless forced, can be info': () => {
    const cap = capture();
    try {
      const opts = { error: new Error('boom'), address: 'h', port: 1, envOverride: { lines: ['x'], warnings: [] } };
      assert.strictEqual(diagnostics.postReport('p1', opts), true);
      assert.strictEqual(diagnostics.postReport('p1', opts), false, 'second one within a minute is suppressed');
      assert.strictEqual(diagnostics.postReport('p1', opts, { force: true }), true);
      assert.strictEqual(diagnostics.postReport('p2', opts, { level: 'info' }), true);
      const kinds = cap.got.map((g) => `${g.sessionId}:${g.kind}`);
      assert.deepStrictEqual(kinds, ['p1:error', 'p1:error', 'p2:info']);
      assert(/boom/.test(cap.got[0].message));
    } finally { cap.stop(); }
  },

  'debug on: events are posted live; off: they are only recorded': () => {
    const cap = capture();
    try {
      diagnostics.setDebug('d1', true);
      assert.strictEqual(diagnostics.isDebug('d1'), true);
      diagnostics.record('d1', 'native ping: attempt 1/3 failed (Ping timed out)');
      assert.strictEqual(cap.got.length, 1);
      assert(/Ping timed out/.test(cap.got[0].message) && cap.got[0].kind === 'info' && cap.got[0].sessionId === 'd1');
      diagnostics.setDebug('d1', false);
      diagnostics.record('d1', 'silent');
      assert.strictEqual(cap.got.length, 1);
      assert(diagnostics.getTimeline('d1').some((e) => e.text === 'silent'), 'still recorded for /debug report');
    } finally { cap.stop(); diagnostics.setDebug('d1', false); }
  },

  'debug on: live output is rate-limited so the channel is not flooded': () => {
    const cap = capture();
    try {
      diagnostics.setDebug('d2', true);
      for (let i = 0; i < 200; i++) diagnostics.record('d2', `line ${i}`);
      assert(cap.got.length <= 32, `expected at most ~31 live posts, got ${cap.got.length}`);
      assert(cap.got.some((g) => /pausing live lines/.test(g.message)), 'tells you it paused');
      assert(diagnostics.getTimeline('d2').length > 0);
    } finally { cap.stop(); diagnostics.setDebug('d2', false); }
  },

  'client: connection steps land in the session timeline': async () => {
    const { StateManager } = require('../../state');
    const { BedrockProtocolClient } = require('../../protocol/client');
    const resolver = require('../../protocol/version_resolver');
    diagnostics.clearTimeline('cl1');
    const c = new BedrockProtocolClient({ server: { address: '127.0.0.1', port: 19132, version: 'latest' }, auth: { mode: 'offline', username: 'x' }, protocol: {} }, new StateManager());
    c.sessionId = 'cl1';
    c._versionCache = new resolver.VersionCache(require('path').join(require('os').tmpdir(), `dv-${Date.now()}.json`));
    const o1 = resolver.pingServer, o2 = resolver.udpPingRetry;
    resolver.pingServer = async (_b, _h, _p, o) => { o?.log?.('attempt 1/3 failed (Ping timed out)'); return null; };
    resolver.udpPingRetry = async () => null;
    c._connectOnce = async () => { throw Object.assign(new Error('No answer'), { code: 'NO_ANSWER' }); };
    try { await c.connect().catch(() => {}); } finally { resolver.pingServer = o1; resolver.udpPingRetry = o2; }
    const text = diagnostics.getTimeline('cl1').map((e) => e.text).join('\n');
    assert(/DNS 127\.0\.0\.1/.test(text), text);
    assert(/native ping: attempt 1\/3 failed \(Ping timed out\)/.test(text), text);
    assert(/No ping answer/.test(text), text);
  },
};

async function run() {
  let passed = 0, failed = 0;
  console.log('\n[Diagnostics Tests]\n');
  for (const [name, fn] of Object.entries(tests)) {
    try { await fn(); console.log(`  ✓ ${name}`); passed++; } catch (e) {
      console.log(`  ✕ ${name}`);
      console.log(`    ${e.stack ? e.stack.split('\n').slice(0, 3).join('\n    ') : e.message}`);
      failed++;
    }
  }
  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  return failed === 0;
}

if (require.main === module) run().then((ok) => process.exit(ok ? 0 : 1));
module.exports = { tests, run };
