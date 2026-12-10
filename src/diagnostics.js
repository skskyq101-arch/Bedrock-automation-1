'use strict';

/**
 * diagnostics.js — "what is going wrong?" for join/connect problems, shown in
 * Discord (the /setlogschannel channel) instead of only in the terminal.
 *
 *   record(session, text)   keep a short timeline of connection events
 *                           (ping, version, connect, auth, first packet…).
 *                           With /debug on it is also posted live.
 *   postReport(...)         on a failed join: error + likely cause + the
 *                           timeline + the machine's environment (WSL, VPN
 *                           adapters, Node version…). Rate-limited.
 *   buildReport(...)        same text, for /debug report.
 *
 * It talks to Discord only through log_bus (no discord.js import).
 */

const os = require('os');
const fs = require('fs');
const { reportInfo, reportError } = require('./discord/log_bus');

const MAX_EVENTS = 40;
const LIVE_PER_MINUTE = 30;
const REPORT_COOLDOWN_MS = 60_000;
const REQUIRED_NODE_MAJOR = 24;

const timelines = new Map();    // session -> [{at, text}]
const debugOn = new Set();      // sessions with live debug
const liveWindow = new Map();   // session -> [timestamps]
const lastReportAt = new Map(); // session -> ts

const keyOf = (sid) => String(sid || '_');
const hhmmss = (t) => new Date(t).toISOString().slice(11, 19);
const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

// ── Timeline ────────────────────────────────────────────────────────────────

function record(sessionId, text) {
  const k = keyOf(sessionId);
  const at = Date.now();
  const list = timelines.get(k) || [];
  list.push({ at, text: String(text) });
  while (list.length > MAX_EVENTS) list.shift();
  timelines.set(k, list);

  if (debugOn.has(k)) {
    const win = (liveWindow.get(k) || []).filter((t) => at - t < 60_000);
    if (win.length < LIVE_PER_MINUTE) {
      win.push(at);
      reportInfo(sessionId, `🔧 \`${hhmmss(at)}\` ${clip(text, 500)}`);
    } else if (win.length === LIVE_PER_MINUTE) {
      win.push(at);
      reportInfo(sessionId, '🔧 (debug output is very chatty — pausing live lines for a minute; `/debug report` still has everything)');
    }
    liveWindow.set(k, win);
  }
}

function getTimeline(sessionId) {
  return (timelines.get(keyOf(sessionId)) || []).map((e) => ({ ...e }));
}

function clearTimeline(sessionId) { timelines.delete(keyOf(sessionId)); }

function setDebug(sessionId, on) {
  const k = keyOf(sessionId);
  if (on) debugOn.add(k); else { debugOn.delete(k); liveWindow.delete(k); }
}
const isDebug = (sessionId) => debugOn.has(keyOf(sessionId));

// ── Environment ─────────────────────────────────────────────────────────────

const VIRTUAL_ADAPTER_RE = /(^|[^a-z])(tun|tap|wg|wireguard|vpn|warp|zerotier|zt|tailscale|ppp|hamachi|proton|nord|mullvad|utun|vethernet|vmware|vmnet|virtualbox|vboxnet|docker|wsl|hyper-v|radmin)/i;

function packageVersion(name) {
  try { return require(`${name}/package.json`).version; } catch { return null; }
}

/**
 * Facts about the machine the bot runs on that commonly break UDP/RakNet.
 * Everything is injectable so it can be unit-tested.
 */
function environment({
  platform = process.platform, arch = process.arch, nodeVersion = process.version,
  env = process.env, interfaces = os.networkInterfaces(),
  readProcVersion = () => fs.readFileSync('/proc/version', 'utf8'),
} = {}) {
  const lines = [];
  const warnings = [];

  const major = Number.parseInt(String(nodeVersion).replace(/^v/, ''), 10);
  lines.push(`Node ${nodeVersion} on ${platform}/${arch}`);
  if (Number.isFinite(major) && major < REQUIRED_NODE_MAJOR) {
    warnings.push(`Node ${nodeVersion} is too old — bedrock-protocol 3.60+ needs Node ${REQUIRED_NODE_MAJOR}+. Install Node ${REQUIRED_NODE_MAJOR} LTS.`);
  }

  const bp = packageVersion('bedrock-protocol');
  const md = packageVersion('minecraft-data');
  const rn = packageVersion('raknet-native');
  lines.push(`bedrock-protocol ${bp || '?'} · minecraft-data ${md || '?'} · raknet-native ${rn || '?'}`);

  let wsl = false;
  if (platform === 'linux') {
    try { wsl = /microsoft|wsl/i.test(readProcVersion()); } catch { /* not readable → assume not WSL */ }
    if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) wsl = true;
  }
  if (wsl) {
    warnings.push('Running inside **WSL**. WSL\'s virtual network frequently breaks/blocks UDP (Minecraft Bedrock uses UDP). Run the bot from a normal Windows PowerShell/CMD terminal instead.');
  }
  if (String(env.PREFIX || '').includes('com.termux')) {
    lines.push('Termux (Android)');
  }

  const virtual = [];
  const real = [];
  for (const [name, addrs] of Object.entries(interfaces || {})) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal) continue;
      (VIRTUAL_ADAPTER_RE.test(name) ? virtual : real).push(`${name} ${a.address}`);
    }
  }
  lines.push(`Network adapters: ${real.length ? real.join(', ') : '(none found)'}`);
  if (virtual.length) {
    warnings.push(`VPN / virtual adapter(s) active: ${virtual.join(', ')}. VPNs (WARP, Proton, Nord…) and virtual adapters often drop or re-route game UDP — turn the VPN off and retry.`);
  }
  if (!real.length && !virtual.length) {
    warnings.push('No active IPv4 network adapter found — is this machine online?');
  }
  return { lines, warnings };
}

// ── Explain an error ────────────────────────────────────────────────────────

/** Plain-language "what does this mean / what to do". */
function explain(err, { address, port } = {}) {
  const base = explainOne(err, { address, port });
  // Both transports were tried: say what the NetherNet half means too.
  if (err?.nethernetError) {
    return `${base}\n\n**NetherNet (the fallback) failed too:** ${explainNethernet(err.nethernetError)}`;
  }
  return base;
}

/** What a NetherNet (WebRTC + HTTPS signalling) failure means. */
function explainNethernet(err) {
  const msg = String(err?.message || err || '');
  if (/HTTP 401/.test(msg)) return 'The server rejected the join (HTTP 401): the sign-in identity was refused. Check the bot\'s Microsoft account / re-authenticate (delete its `.auth_cache` folder and sign in again).';
  if (/HTTP 40[04]/.test(msg)) return 'The server does not offer NetherNet HTTP signalling on this port (HTTP 400/404) — it is probably a normal RakNet-only server, so the real problem is the UDP path (firewall / VPN / blocked host IP).';
  if (/HTTP 5\d\d/.test(msg)) return 'The server\'s signalling endpoint is erroring (HTTP 5xx) — the server/proxy may be restarting. Try again in a minute.';
  if (/signalling request timed out|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH/i.test(msg)) return 'Could not reach the server\'s HTTPS signalling endpoint (TCP) — wrong address/port, the host blocks TCP on this port, or the server is down.';
  if (/never delivered|closed before spawn|ice|dtls|webrtc|timed? ?out/i.test(msg)) return 'The HTTPS handshake worked but the WebRTC link (UDP) did not come up — the host likely blocks UDP/WebRTC (Render and some VPS do), or the server is full/restarting.';
  if (/^kicked/i.test(msg)) return 'The server was reached over NetherNet but kicked the bot — see the reason in the message.';
  return msg.length > 300 ? `${msg.slice(0, 299)}…` : msg;
}

function explainOne(err, { address, port } = {}) {
  const code = err?.code;
  const msg = String(err?.message || err || '');
  const target = address ? `${address}${port ? `:${port}` : ''}` : 'the server';

  if (code === 'NO_ANSWER' || /timed? ?out|never replied|ETIMEDOUT/i.test(msg)) {
    return [
      `${target} never answered the bot over UDP. Causes, most likely first:`,
      '1. Windows **Firewall** blocks `node.exe` — Windows Security → Firewall → "Allow an app" → tick **Private AND Public** for Node.js.',
      '2. A **VPN / antivirus network shield** is active (see Environment below).',
      '3. The bot runs in **WSL** (see Environment below).',
      '4. Wrong address/port, or the server is offline / blocks this IP.',
      'Run `/ping` — it tells you which of these it is.',
    ].join('\n');
  }
  if (code === 'VERSION_MISMATCH' || /unsupported version|outdated|too new|version mismatch/i.test(msg)) {
    return 'The server and the bot disagree on the game version. Leave `version` empty on `/join` (auto-detect). If the server is newer than the bot supports, run `npm update bedrock-protocol minecraft-data`.';
  }
  if (/kicked/i.test(msg)) {
    if (/ban/i.test(msg)) return 'The server says this account is **banned**.';
    if (/whitelist|allowlist/i.test(msg)) return 'The server is **whitelisted** and this account is not on the list.';
    if (/full/i.test(msg)) return 'The server is **full**.';
    return 'The server kicked the bot — the reason is in the message above. Fix whatever it says (rules, whitelist, name, version) and `/join` again.';
  }
  if (/auth|xbox|xsts|msa|token|login/i.test(msg)) {
    return 'Microsoft/Xbox login problem. Re-run the sign-in (device code shown in the logs channel); if it keeps failing delete `.auth_cache/<session>/` and sign in again.';
  }
  if (code === 'CONNECT_ABORTED') return 'This attempt was cancelled on purpose by a newer `/join` or a `/leave`.';
  return 'Unknown failure — see the timeline below for the last things that happened.';
}

// ── Report ──────────────────────────────────────────────────────────────────

function buildReport(sessionId, { error, address, port, title = 'Connection report', maxTimeline = 14, envOverride } = {}) {
  const env = envOverride || environment();
  const tl = getTimeline(sessionId).slice(-maxTimeline);
  const parts = [];
  parts.push(`**${title}**${address ? ` — \`${address}${port ? `:${port}` : ''}\`` : ''}`);
  if (error) parts.push(`**What failed:** ${clip(error.message || String(error), 400)}`);
  parts.push(`**What it means / what to do:**\n${explain(error, { address, port })}`);
  if (tl.length) {
    parts.push(`**Timeline (latest ${tl.length}):**\n\`\`\`\n${tl.map((e) => `${hhmmss(e.at)} ${clip(e.text, 150)}`).join('\n')}\n\`\`\``);
  }
  parts.push(`**Environment:**\n${env.lines.map((l) => `• ${l}`).join('\n')}`);
  if (env.warnings.length) parts.push(`**⚠️ Found on your machine:**\n${env.warnings.map((w) => `• ${w}`).join('\n')}`);
  let text = parts.join('\n\n');
  // Discord embed descriptions cap at 4096 — drop timeline lines first if needed.
  while (text.length > 3900 && tl.length > 3) {
    tl.shift();
    parts[parts.findIndex((p) => p.startsWith('**Timeline'))] = `**Timeline (latest ${tl.length}):**\n\`\`\`\n${tl.map((e) => `${hhmmss(e.at)} ${clip(e.text, 150)}`).join('\n')}\n\`\`\``;
    text = parts.join('\n\n');
  }
  return clip(text, 3900);
}

/**
 * Post a failure report to the Discord logs channel (through log_bus).
 * At most one per session per minute unless `force`.
 * @returns {boolean} whether it was posted
 */
function postReport(sessionId, opts = {}, { force = false, level = 'error' } = {}) {
  const k = keyOf(sessionId);
  const now = Date.now();
  if (!force && now - (lastReportAt.get(k) || 0) < REPORT_COOLDOWN_MS) return false;
  lastReportAt.set(k, now);
  (level === 'info' ? reportInfo : reportError)(sessionId, buildReport(sessionId, opts));
  return true;
}

module.exports = {
  record, getTimeline, clearTimeline, setDebug, isDebug,
  environment, explain, buildReport, postReport,
  MAX_EVENTS, REPORT_COOLDOWN_MS,
};
