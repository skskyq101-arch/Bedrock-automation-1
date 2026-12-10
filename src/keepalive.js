'use strict';

/**
 * keepalive.js — tiny HTTP server with no dependencies.
 *
 * Two jobs:
 *  1. Render's free/starter web services require SOMETHING bound to
 *     process.env.PORT within a few seconds of boot, or the deploy is marked
 *     failed. This satisfies that.
 *  2. Gives UptimeRobot (or any external pinger) a URL to hit every few
 *     minutes so Render's free tier doesn't spin the service down from
 *     inactivity. Point an UptimeRobot HTTP(s) monitor at "/" or "/health".
 *
 * Does NOT keep the process alive by itself — that's start.js's supervisor
 * loop + the bot's own reconnect logic. This only answers HTTP pings and
 * reports live status.
 */

const http = require('http');

function startKeepAliveServer(getStatus) {
  const port = process.env.PORT;
  if (!port) {
    // No PORT env var → not running under Render (or similar). Skip silently;
    // local `npm start` doesn't need an HTTP listener.
    return null;
  }

  const server = http.createServer((req, res) => {
    let status = {};
    try {
      status = (typeof getStatus === 'function' ? getStatus() : {}) || {};
    } catch {
      // getStatus must never be able to crash the health check
    }

    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...status }));
      return;
    }

    // Human-readable summary — status.sessions is an array (one entry per
    // live session), not a single connected/server pair. Show every
    // session so this page is actually useful to read in a browser.
    const sessions = Array.isArray(status.sessions) ? status.sessions : [];
    const lines = sessions.length
      ? sessions.map((s) => `  ${s.id}: ${s.connected ? 'connected' : 'disconnected'} — ${s.server || 'n/a'}`).join('\n')
      : '  (no sessions yet — use /newsession from Discord)';
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`Bedrock bot is running.\nsessions:\n${lines}\nuptime: ${Math.round(process.uptime())}s\n`);
  });

  server.listen(port, () => {
    console.log(`[KeepAlive] HTTP server listening on :${port} (point UptimeRobot at this URL + /health)`);
  });

  server.on('error', (e) => {
    console.warn(`[KeepAlive] server error: ${e.message}`);
  });

  return server;
}

module.exports = { startKeepAliveServer };
