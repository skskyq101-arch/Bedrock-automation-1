'use strict';

/**
 * Optional end-to-end check: spins up a REAL local bedrock-protocol server on
 * an older version and verifies that the bot's auto-detect walks down to it
 * after "client too new" rejections. Uses the pure-JS RakNet backend so it
 * needs no native module.   Run:  node src/tests/e2e_version.js [serverVersion]
 */
process.env.LOGIN_SPAWN_TIMEOUT_MS = process.env.LOGIN_SPAWN_TIMEOUT_MS || '4000';

const bedrock = require('bedrock-protocol');
const { StateManager } = require('../state');
const { BedrockProtocolClient } = require('../protocol/client');
const resolver = require('../protocol/version_resolver');
const os = require('os');
const path = require('path');
const fs = require('fs');

const SERVER_VERSION = process.argv[2] || '1.26.30';
const PORT = 19000 + Math.floor(Math.random() * 900);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const startServer = () => bedrock.createServer({
  host: '127.0.0.1', port: PORT, version: SERVER_VERSION, offline: true,
  raknetBackend: 'jsp-raknet', maxPlayers: 5,
});

(async () => {
  let server = startServer();

  const client = new BedrockProtocolClient({
    server: { address: '127.0.0.1', port: PORT, version: 'latest' },
    auth: { mode: 'offline', username: 'e2ebot' },
    protocol: { raknetBackend: 'jsp-raknet' },
  }, new StateManager());
  const cacheFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-')), 'c.json');
  client._versionCache = new resolver.VersionCache(cacheFile);

  const tried = [];
  const origOnce = client._connectOnce.bind(client);
  // bedrock-protocol's pure-JS test server stops answering after it has sent a
  // rejection, so give every attempt after the first a fresh server. (A real
  // Bedrock server keeps accepting new connections — this is only a harness quirk.)
  client._connectOnce = async (args) => {
    if (tried.length) {
      try { server.close(); } catch {}
      await sleep(400);
      server = startServer();
      await sleep(400);
    }
    tried.push(args.version);
    return origOnce(args);
  };

  let finalErr = null;
  try { await client.connect(); } catch (e) { finalErr = e; }

  console.log('\nserver version :', SERVER_VERSION);
  console.log('versions tried :', tried.join(' → '));
  console.log('final result   :', finalErr ? finalErr.message : 'spawned');
  const reached = tried[tried.length - 1] === SERVER_VERSION;
  const versionOk = !finalErr || !/VERSION|rejected|TOO NEW|OUTDATED/i.test(finalErr.message);
  console.log(reached && versionOk ? '\nE2E PASS — auto-detect found the right version' : '\nE2E FAIL');
  try { client.cleanup(); server.close(); } catch {}
  process.exit(reached && versionOk ? 0 : 1);
})();
