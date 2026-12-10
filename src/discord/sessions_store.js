'use strict';

/**
 * sessions_store.js — everything about "sessions" lives here, all created
 * and managed live from Discord (/newsession, /setchannel, /setlogschannel,
 * /removesession) — no env var defines a session.
 *
 * A session = one Microsoft login (its own .auth_cache/<sessionId>/) + one
 * server connection + one Discord channel. A Microsoft/Xbox account can
 * only be connected to one Bedrock server at a time — the same as playing
 * normally — so each of your (e.g. 3) accounts gets exactly one session,
 * and switching that session's server with /join disconnects it from
 * wherever it currently is first.
 *
 * Stored under .auth_cache/ so it rides the same persistent disk (or
 * manual backup) already used for auth tokens.
 */

const fs = require('fs');
const path = require('path');

const FILE = path.join(process.cwd(), '.auth_cache', 'sessions.json');

const EMPTY = { sessions: {}, logsChannelId: null };
// sessions: { [sessionId]: { account, channelId, server: {address, port} } }

function load(logger = console) {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const sessions = {};
    for (const [id, s] of Object.entries(raw.sessions || {})) {
      // Normalize older saved sessions that predate autoJoinCommand / sellGui / guiInfo.
      sessions[id] = {
        autoJoinCommand: { enabled: false, command: '' },
        sellGui: { enabled: false, clickSlots: [], delayMs: 1000 },
        guiInfo: { enabled: false, channelId: null },
        macroState: { macros: {}, loop: { enabled: false, name: '', intervalMs: 5000 } },
        ...s,
      };
    }
    return { sessions, logsChannelId: raw.logsChannelId || null };
  } catch {
    return { ...EMPTY, sessions: {} };
  }
}

function save(data, logger = console) {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    (logger.warn || console.warn).call(logger, `[Sessions] Failed to save ${FILE}: ${e.message}`);
  }
}

function addSession(data, sessionId, { account, channelId, server }) {
  return {
    ...data,
    sessions: {
      ...data.sessions,
      [sessionId]: {
        account: account || sessionId,
        channelId: channelId || null,
        server: server || null,
        autoJoinCommand: { enabled: false, command: '' },
        sellGui: { enabled: false, clickSlots: [], delayMs: 1000 },
        guiInfo: { enabled: false, channelId: null },
        macroState: { macros: {}, loop: { enabled: false, name: '', intervalMs: 5000 } },
      },
    },
  };
}

/** Save a session's macros + loop state ({ macros, loop }) exactly as the engine exports it. */
function setMacroState(data, sessionId, macroState) {
  if (!data.sessions[sessionId]) return data;
  return {
    ...data,
    sessions: { ...data.sessions, [sessionId]: { ...data.sessions[sessionId], macroState } },
  };
}

function removeSession(data, sessionId) {
  const sessions = { ...data.sessions };
  delete sessions[sessionId];
  return { ...data, sessions };
}

/** Bind channelId -> sessionId, clearing any other channel previously bound to that session. */
function setChannel(data, channelId, sessionId) {
  const sessions = {};
  for (const [id, s] of Object.entries(data.sessions)) {
    sessions[id] = s.channelId === channelId && id !== sessionId ? { ...s, channelId: null } : s;
  }
  if (sessions[sessionId]) sessions[sessionId] = { ...sessions[sessionId], channelId };
  return { ...data, sessions };
}

function setServer(data, sessionId, server) {
  if (!data.sessions[sessionId]) return data;
  return { ...data, sessions: { ...data.sessions, [sessionId]: { ...data.sessions[sessionId], server } } };
}

function setLogsChannel(data, channelId) {
  return { ...data, logsChannelId: channelId };
}

/** Set the command text AND turn it on — setting one implies you want it running. */
function setAutoJoinCommand(data, sessionId, command) {
  if (!data.sessions[sessionId]) return data;
  return {
    ...data,
    sessions: { ...data.sessions, [sessionId]: { ...data.sessions[sessionId], autoJoinCommand: { enabled: true, command } } },
  };
}

/** Flip on/off without touching the stored command text, so it can be re-enabled later without retyping it. */
function setAutoJoinEnabled(data, sessionId, enabled) {
  if (!data.sessions[sessionId]) return data;
  const existing = data.sessions[sessionId].autoJoinCommand || { enabled: false, command: '' };
  return {
    ...data,
    sessions: { ...data.sessions, [sessionId]: { ...data.sessions[sessionId], autoJoinCommand: { ...existing, enabled } } },
  };
}

/** Set which GUI slots /sellgui clicks, in order, and the delay between each. */
function setSellGuiConfig(data, sessionId, clickSlots, delayMs) {
  if (!data.sessions[sessionId]) return data;
  const existing = data.sessions[sessionId].sellGui || { enabled: false, clickSlots: [], delayMs: 1000 };
  return {
    ...data,
    sessions: {
      ...data.sessions,
      [sessionId]: {
        ...data.sessions[sessionId],
        sellGui: { ...existing, clickSlots, delayMs: Number.isFinite(delayMs) ? delayMs : existing.delayMs },
      },
    },
  };
}

/** Flip /sellgui on/off without touching the saved slot config. */
function setSellGuiEnabled(data, sessionId, enabled) {
  if (!data.sessions[sessionId]) return data;
  const existing = data.sessions[sessionId].sellGui || { enabled: false, clickSlots: [], delayMs: 1000 };
  return {
    ...data,
    sessions: { ...data.sessions, [sessionId]: { ...data.sessions[sessionId], sellGui: { ...existing, enabled } } },
  };
}

/** Turn the GUI open/content/close auto-announce on/off for a session. */
function setGuiInfoEnabled(data, sessionId, enabled) {
  if (!data.sessions[sessionId]) return data;
  const existing = data.sessions[sessionId].guiInfo || { enabled: false, channelId: null };
  return {
    ...data,
    sessions: { ...data.sessions, [sessionId]: { ...data.sessions[sessionId], guiInfo: { ...existing, enabled } } },
  };
}

/** Bind a (possibly different-from-main) channel to receive this session's GUI auto-announcements. */
function setGuiInfoChannel(data, sessionId, channelId) {
  if (!data.sessions[sessionId]) return data;
  const existing = data.sessions[sessionId].guiInfo || { enabled: false, channelId: null };
  return {
    ...data,
    sessions: { ...data.sessions, [sessionId]: { ...data.sessions[sessionId], guiInfo: { ...existing, channelId } } },
  };
}

function channelForSession(data, sessionId) {
  return data.sessions[sessionId]?.channelId || null;
}

function sessionForChannel(data, channelId) {
  return Object.keys(data.sessions).find((id) => data.sessions[id].channelId === channelId) || null;
}

module.exports = {
  setMacroState,
  FILE, load, save, addSession, removeSession, setChannel, setServer, setLogsChannel,
  setAutoJoinCommand, setAutoJoinEnabled, setSellGuiConfig, setSellGuiEnabled,
  setGuiInfoEnabled, setGuiInfoChannel,
  channelForSession, sessionForChannel,
};
