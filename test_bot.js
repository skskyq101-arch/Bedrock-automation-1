/**
 * test_bot.js — local terminal launcher for ONE session, for quick testing.
 *
 * Usage:
 *   node test_bot.js                     (uses session id "local")
 *   node test_bot.js myid                (custom session id -> .auth_cache/myid/)
 *   node test_bot.js myid myserver.config.js  (legacy config file, advanced use)
 *
 * This is a lightweight single-session runner for local testing only — it
 * has no Discord control. For real 24/7 use with Discord (/newsession,
 * /join, /setchannel, etc.), run `npm start` instead (see DEPLOY.md).
 *
 * First run: Microsoft login link shown here. After that, tokens are
 * cached in .auth_cache/<id>/ and reused automatically.
 *
 * In the CLI:
 *   Type a message → sends as chat
 *   /command       → sends as server command
 *   .help          → show all bot commands
 *   .join <ip> [port] → connect to a server
 *   .afk on        → enable anti-AFK
 *   .quit          → disconnect
 */
'use strict';

require('dotenv').config(); // load .env for local runs — no-op if none exists

const { BedrockBot }     = require('./src/main.js');
const { InteractiveCLI } = require('./src/cli/index.js');
const { AfkManager }     = require('./src/automation/afk.js');

const id = process.argv[2] || 'local';
const configFile = process.argv[3] || null;
const bot = new BedrockBot(configFile, configFile ? null : { id, username: id, server: null });

process.on('unhandledRejection', (e) => {
  console.error('\x1b[31m[Fatal]\x1b[0m', e?.message || e);
});

process.on('SIGINT', async () => {
  console.log('\nStopping bot...');
  await bot.stop();
  process.exit(0);
});

console.log('=== Bedrock-Bot v3 (local test runner) ===');
console.log(configFile ? `Config: ${configFile}` : `Session id: ${bot.id} (.auth_cache/${bot.id}/)`);
console.log(bot.autoConnect ? 'Connecting...\n' : 'No server set — use .join <ip> [port] to connect.\n');

bot.start().then(() => {
  const afk = new AfkManager(bot.protocol, bot.state);
  bot._cliAttached = true; // suppress duplicate chat logging in main.js
  const cli = new InteractiveCLI(bot);
  cli.setAfkManager(afk);
  cli.start();
  console.log('\x1b[32m✓ Ready. Type .help for commands.\x1b[0m\n');
}).catch((e) => {
  console.error('\x1b[31mFailed to start:\x1b[0m', e.message);
  console.log('The bot will try to reconnect automatically...');
});
