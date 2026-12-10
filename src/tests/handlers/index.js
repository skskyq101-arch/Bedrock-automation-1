'use strict';

/**
 * tests/handlers/index.js — Encryption Tests
 *
 * Previously also tested NetworkSettings/ResourcePacks/PlayStatus/ChunkRadius
 * handlers from src/protocol/handlers/ — that whole subsystem was dead code
 * (a parallel packet-serialization implementation never actually wired into
 * protocol/client.js, which builds and sends every packet directly via
 * bedrock-protocol's own client instead) and was removed along with its
 * tests. EncryptionSession (transport/encryption.js) is real, used code, so
 * those tests stay.
 */

const assert  = require('assert');
const crypto  = require('crypto');
const { EncryptionSession } = require('../../transport/encryption');

const tests = {
  'Encryption: inactive session returns plaintext unchanged': () => {
    const enc = new EncryptionSession();
    const plain = Buffer.from('hello world');
    assert(enc.encrypt(plain).equals(plain));
    assert(enc.decrypt(plain).equals(plain));
  },

  'Encryption: activate → encrypt → decrypt roundtrip': () => {
    const key = crypto.randomBytes(32);
    const iv  = crypto.randomBytes(16);

    const enc1 = new EncryptionSession();
    const enc2 = new EncryptionSession();
    enc1.activate(key, iv);
    enc2.activate(key, iv);

    const plain      = Buffer.from('test payload 12345');
    const ciphertext = enc1.encrypt(plain);
    const recovered  = enc2.decrypt(ciphertext);

    assert(!ciphertext.equals(plain), 'Ciphertext must differ from plaintext');
    assert(recovered.equals(plain),   'Decrypted must equal original');
  },

  'Encryption: different keys produce different ciphertext': () => {
    const plain  = Buffer.from('same data');
    const iv     = crypto.randomBytes(16);

    const enc1 = new EncryptionSession();
    const enc2 = new EncryptionSession();
    enc1.activate(crypto.randomBytes(32), iv);
    enc2.activate(crypto.randomBytes(32), iv);

    const c1 = enc1.encrypt(plain);
    const c2 = enc2.encrypt(Buffer.from(plain));
    assert(!c1.equals(c2), 'Different keys must produce different ciphertext');
  },

  'Encryption: parseHandshakePacket extracts x5u and salt': () => {
    // Build a fake handshake: varuint(len) + jwt_string
    const header  = Buffer.from(JSON.stringify({ alg: 'ES384', x5u: 'dGVzdA==' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ salt: 'c2FsdA==' })).toString('base64url');
    const sig     = 'fakesig';
    const jwt     = `${header}.${payload}.${sig}`;

    const { writeVarint } = require('../../transport/packet_router');
    const jwtBuf = Buffer.from(jwt, 'utf8');
    const buf    = Buffer.concat([writeVarint(jwtBuf.length), jwtBuf]);

    const result = EncryptionSession.parseHandshakePacket(buf);
    assert.strictEqual(result.serverPublicKeyB64, 'dGVzdA==');
    assert.strictEqual(result.saltB64,            'c2FsdA==');
  },

  'Encryption: isActive false before activate, true after': () => {
    const enc = new EncryptionSession();
    assert.strictEqual(enc.isActive(), false);
    enc.activate(crypto.randomBytes(32), crypto.randomBytes(16));
    assert.strictEqual(enc.isActive(), true);
  },
};

async function run() {
  let passed = 0, failed = 0;
  console.log('\n[Encryption Tests]\n');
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
