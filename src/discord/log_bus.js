'use strict';

/**
 * log_bus.js — a tiny shared EventEmitter so code that has no Discord
 * reference (auth_cache_sync.js, protocol/client.js's Microsoft login
 * prompt, uncaught exception handlers, etc.) can still get a message in
 * front of a human, without importing discord.js.
 *
 * control.js subscribes to both 'error' and 'info' once it's connected and
 * forwards each one to whichever channel /setlogschannel bound. Until a
 * logs channel is bound, these just get buffered in memory (capped) and
 * flushed once one is.
 */

const { EventEmitter } = require('events');

const bus = new EventEmitter();
bus.setMaxListeners(50);

// IMPORTANT: 'error' is a special-cased event name in Node's EventEmitter —
// emitting it with zero listeners throws it as an uncaught exception
// instead of silently doing nothing, unlike every other event name. Since
// control.js only attaches its real 'error' listener once Discord control
// starts, anything that calls reportError() before that (or in test_bot.js,
// which never starts Discord control at all) would otherwise crash the
// process just from reporting an error. This default listener guarantees
// there's always at least one, so reportError() can never itself become
// the cause of a crash — it's a pure safety net, not a replacement for
// control.js's real handling once that's attached.
bus.on('error', () => {});

function reportError(sessionId, message) {
  bus.emit('error', { sessionId: sessionId || null, message: String(message), at: Date.now() });
}

/** Non-error, informational messages — e.g. "here's your Microsoft login link". */
function reportInfo(sessionId, message) {
  bus.emit('info', { sessionId: sessionId || null, message: String(message), at: Date.now() });
}

module.exports = { bus, reportError, reportInfo };
