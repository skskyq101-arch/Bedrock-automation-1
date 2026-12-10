'use strict';

/**
 * auth_cache_sync.js — lets each bot's `.auth_cache/<botId>/` survive
 * Render's Free plan, which has no persistent disk (every restart wipes the
 * filesystem).
 *
 * Flow, per bot:
 *   1. First deploy: no MC_AUTH_CACHE_B64_<BOTID> env var set → normal
 *      Microsoft device-code login happens once for that bot.
 *   2. Right after that bot's first successful login, this prints a line
 *      like `MC_AUTH_CACHE_B64_BOT1=<blob>` to the logs. Copy that value
 *      into a Render env var with that exact name.
 *   3. Every future boot: restoreFromEnv(botId) writes that blob back to
 *      `.auth_cache/<botId>/` BEFORE connecting, so no login is needed
 *      again — as long as the underlying Microsoft refresh token is valid.
 *
 * If you ever see a login prompt again for a bot, its refresh token expired
 * (or the env var wasn't set) — just repeat step 2/3 with the new blob.
 */

const fs = require('fs');
const path = require('path');
const { reportError, reportInfo } = require('./discord/log_bus');

function cacheDir(botId) {
  return path.join(process.cwd(), '.auth_cache', botId);
}

function envVarName(botId) {
  return `MC_AUTH_CACHE_B64_${botId.toUpperCase()}`;
}

function walk(dir, base = dir, out = {}) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, base, out);
    else out[path.relative(base, full)] = fs.readFileSync(full, 'utf8');
  }
  return out;
}

/** Call once per bot at boot, before that bot's first connect(). */
function restoreFromEnv(botId, logger = console) {
  const envVar = envVarName(botId);
  const b64 = process.env[envVar];
  if (!b64) return false;
  try {
    const files = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    const dir = cacheDir(botId);
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    (logger.info || console.log).call(logger, `[AuthCacheSync:${botId}] Restored ${Object.keys(files).length} file(s) from ${envVar} — skipping login if the token is still valid.`);
    return true;
  } catch (e) {
    (logger.warn || logger.error || console.warn).call(logger, `[AuthCacheSync:${botId}] Failed to restore from ${envVar}: ${e.message}`);
    reportError(botId, `Auth cache restore failed — ${envVar} is set but couldn't be applied (${e.message}). This session will likely need a fresh Microsoft login.`);
    return false;
  }
}

/** Call once after a bot's first successful spawn each process run. */
function dumpToEnvValue(botId, logger = console) {
  const files = walk(cacheDir(botId));
  if (!Object.keys(files).length) return null;
  const b64 = Buffer.from(JSON.stringify(files), 'utf8').toString('base64');
  const envVar = envVarName(botId);
  const log = logger.info || console.log;
  log.call(logger, `[AuthCacheSync:${botId}] Copy this into a Render env var named ${envVar} so future restarts skip login:`);
  console.log(`\n${envVar}=${b64}\n`);
  // Also push to the Discord logs channel (/setlogschannel) — Discord embeds
  // cap out around 4096 chars, so truncate with a note if it's too long
  // rather than silently cutting the actual copyable value in half.
  const full = `${envVar}=${b64}`;
  const forDiscord = full.length > 3900
    ? `${full.slice(0, 3900)}...\n⚠️ Truncated — copy the full value from the server logs instead.`
    : full;
  reportInfo(botId, `🔐 Auth cache ready. Paste this into Render:\n\`\`\`\n${forDiscord}\n\`\`\``);
  return b64;
}

module.exports = { restoreFromEnv, dumpToEnvValue, cacheDir, envVarName };
