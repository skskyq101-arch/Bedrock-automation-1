'use strict';

/**
 * automation/actions/macro.js — user-defined macros (GUI click sequences etc.)
 *
 * A macro is a named, ordered list of steps:
 *
 *   click <slot>        click a slot of the open GUI
 *   clickname <text>    click the first GUI item whose name contains <text>
 *   wait <ms|2s>        pause
 *   cmd </command>      run a server command            (a bare "/sell" works too)
 *   open </command>     shortcut for: cmd + waitgui
 *   waitgui [ms]        wait until a GUI opens (default 6000ms)
 *   put [invSlot]       move inventory items into the open GUI (all, or one slot)
 *   close               close the open GUI (like pressing ESC)
 *   say <text>          send a chat message
 *
 * Run modes
 *   • run once   — executes, then idle. Status shows the LAST run's result.
 *   • loop       — re-runs every <interval>. Armed state survives reconnects.
 *
 * Priority rule (the point of `interrupt()`):
 *   Anything run by hand — another macro, /guiclick — PAUSES the loop macro
 *   first (cancelling an in-flight iteration at the next step boundary),
 *   runs, and then the loop RESUMES by itself.
 *
 * The engine never talks to Discord or the scheduler directly; automation/
 * index.js wires it into the scheduler, control.js/input_handler.js drive it.
 */

const {
  itemName, isEmptySlot, stackIdOf, itemDisplayName,
} = require('./auto_sell');
const { useInventorySlot } = require('./inv_click');

const MAX_STEPS = 60;
const MAX_NAME = 32;
const MAX_TEXT = 200;
const MAX_WAIT_MS = 10 * 60 * 1000;
const NAME_RE = /^[a-z0-9_-]{1,32}$/i;

const ACTIONS = [
  { key: 'click',     usage: 'click <slot>',      desc: 'click a slot in the open GUI' },
  { key: 'clickname', usage: 'clickname <text>',  desc: 'click the GUI item whose name contains <text>' },
  { key: 'wait',      usage: 'wait <ms|2s>',      desc: 'pause (e.g. 1000 or 2s)' },
  { key: 'cmd',       usage: 'cmd </command>',    desc: 'run a server command, e.g. /sell' },
  { key: 'open',      usage: 'open </command>',   desc: 'run a command AND wait for its GUI to open' },
  { key: 'waitgui',   usage: 'waitgui [ms]',      desc: 'wait until a GUI opens (default 6s)' },
  { key: 'put',       usage: 'put [invSlot]',     desc: 'inventory → GUI (all items, or one inventory slot)' },
  { key: 'invclick',  usage: 'invclick <invSlot>', desc: 'use/right-click an item in YOUR inventory (0-8 hotbar, 9-35 main), e.g. server selector' },
  { key: 'close',     usage: 'close',             desc: 'close the open GUI' },
  { key: 'say',       usage: 'say <text>',        desc: 'send a chat message' },
];

const ALIASES = {
  sleep: 'wait', delay: 'wait', pause: 'wait',
  esc: 'close', closegui: 'close', guiclose: 'close',
  invput: 'put', inventoryput: 'put', putinv: 'put',
  invuse: 'invclick', useitem: 'invclick', use: 'invclick', inventoryclick: 'invclick', clickinv: 'invclick',
  chat: 'say', msg: 'say',
  command: 'cmd', run: 'cmd',
  clickitem: 'clickname', byname: 'clickname',
  openGui: 'open', opengui: 'open',
  waitforgui: 'waitgui', guiwait: 'waitgui',
};

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const stripColors = (s) => String(s ?? '').replace(/§./g, '');

// ── Parsing ────────────────────────────────────────────────────────────────

function parseDuration(raw) {
  const m = String(raw ?? '').trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/);
  if (!m) return null;
  const n = Number(m[1]);
  const mult = m[2] === 'm' ? 60000 : m[2] === 's' ? 1000 : 1;
  const ms = Math.round(n * mult);
  return ms >= 0 && ms <= MAX_WAIT_MS ? ms : null;
}

function validSlot(n) { return Number.isInteger(n) && n >= 0 && n <= 255; }

/**
 * Parse ONE step written as text ("click 13", "wait 2s", "/sell", "open /sell").
 * @returns {{ok:true, steps:object[]} | {ok:false, error:string}}
 */
function parseStep(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return { ok: false, error: 'Empty step' };
  if (raw.length > MAX_TEXT + 20) return { ok: false, error: `Step too long (max ${MAX_TEXT} chars of text)` };

  // A bare "/command" is a cmd step.
  if (raw.startsWith('/')) return { ok: true, steps: [{ type: 'cmd', text: raw }] };

  const m = raw.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  let action = m[1].toLowerCase();
  const rest = (m[2] || '').trim();

  // "inv put" / "gui close" two-word spellings
  if (action === 'inv' || action === 'inventory') {
    const m2 = rest.match(/^(put|move)\b\s*([\s\S]*)$/i);
    if (m2) return parseStep(`put ${m2[2]}`);
    const m3 = rest.match(/^(click|use)\b\s*([\s\S]*)$/i);
    if (m3) return parseStep(`invclick ${m3[2]}`);
  }
  if (action === 'gui') {
    const m2 = rest.match(/^(close|esc)\b/i);
    if (m2) return { ok: true, steps: [{ type: 'close' }] };
    const m3 = rest.match(/^(wait|open)\b\s*([\s\S]*)$/i);
    if (m3) return parseStep(`${m3[1] === 'wait' ? 'waitgui' : 'open'} ${m3[2]}`);
  }
  action = ALIASES[action] || action;

  switch (action) {
    case 'click': {
      const nums = rest.split(/[\s,]+/).filter(Boolean);
      if (!nums.length) return { ok: false, error: 'click needs a slot number, e.g. `click 13`' };
      const steps = [];
      for (const n of nums) {
        if (!/^\d+$/.test(n) || !validSlot(Number(n))) return { ok: false, error: `"${n}" is not a valid slot (0-255)` };
        steps.push({ type: 'click', slot: Number(n) });
      }
      return { ok: true, steps };
    }
    case 'clickname': {
      if (!rest) return { ok: false, error: 'clickname needs some text, e.g. `clickname Sell All`' };
      if (rest.length > MAX_TEXT) return { ok: false, error: 'Text too long' };
      return { ok: true, steps: [{ type: 'clickname', text: rest }] };
    }
    case 'wait': {
      const ms = parseDuration(rest || '1000');
      if (ms === null) return { ok: false, error: `Bad wait time "${rest}" — use e.g. 1000, 1500ms or 2s (max 10m)` };
      return { ok: true, steps: [{ type: 'wait', ms }] };
    }
    case 'cmd':
    case 'open': {
      if (!rest) return { ok: false, error: `${action} needs a command, e.g. \`${action} /sell\`` };
      if (rest.length > MAX_TEXT) return { ok: false, error: 'Command too long' };
      const cmdText = rest.startsWith('/') || rest.startsWith('.') ? rest : `/${rest}`;
      const steps = [{ type: 'cmd', text: cmdText }];
      if (action === 'open') steps.push({ type: 'waitgui', ms: 6000 });
      return { ok: true, steps };
    }
    case 'waitgui': {
      const ms = parseDuration(rest || '6000');
      if (ms === null || ms < 100) return { ok: false, error: `Bad timeout "${rest}" — use e.g. 6000 or 6s` };
      return { ok: true, steps: [{ type: 'waitgui', ms }] };
    }
    case 'put': {
      if (!rest || /^all$/i.test(rest)) return { ok: true, steps: [{ type: 'put' }] };
      if (!/^\d+$/.test(rest) || Number(rest) > 35) return { ok: false, error: 'put takes nothing (all items) or an inventory slot 0-35' };
      return { ok: true, steps: [{ type: 'put', slot: Number(rest) }] };
    }
    case 'invclick': {
      if (!/^\d+$/.test(rest) || Number(rest) > 35) return { ok: false, error: 'invclick needs an inventory slot 0-35 (0-8 = hotbar), e.g. `invclick 0`' };
      return { ok: true, steps: [{ type: 'invclick', slot: Number(rest) }] };
    }
    case 'close':
      return { ok: true, steps: [{ type: 'close' }] };
    case 'say': {
      if (!rest) return { ok: false, error: 'say needs a message' };
      if (rest.length > MAX_TEXT) return { ok: false, error: 'Message too long' };
      return { ok: true, steps: [{ type: 'say', text: rest }] };
    }
    default:
      return { ok: false, error: `Unknown action "${m[1]}". Actions: ${ACTIONS.map((a) => a.key).join(', ')}` };
  }
}

/** Parse an action + value pair (what the Discord /macro add form sends). */
function parseStepParts(action, value) {
  const a = String(action || '').trim();
  const v = String(value ?? '').trim();
  return parseStep(v ? `${a} ${v}` : a);
}

/** "click 13 | wait 1s | close" (or newline / ; separated) → steps. */
function parseScript(text) {
  const parts = String(text ?? '').split(/\s*(?:\||;|\n)\s*/).map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return { ok: false, error: 'No steps given' };
  const steps = [];
  for (let i = 0; i < parts.length; i++) {
    const r = parseStep(parts[i]);
    if (!r.ok) return { ok: false, error: `Step ${i + 1} ("${parts[i]}"): ${r.error}` };
    steps.push(...r.steps);
  }
  if (steps.length > MAX_STEPS) return { ok: false, error: `Too many steps (max ${MAX_STEPS})` };
  return { ok: true, steps };
}

function stepToText(s) {
  switch (s.type) {
    case 'click':     return `click ${s.slot}`;
    case 'clickname': return `clickname ${s.text}`;
    case 'wait':      return `wait ${s.ms}`;
    case 'cmd':       return `cmd ${s.text}`;
    case 'say':       return `say ${s.text}`;
    case 'put':       return s.slot === undefined ? 'put' : `put ${s.slot}`;
    case 'waitgui':   return `waitgui ${s.ms ?? 6000}`;
    case 'invclick':  return `invclick ${s.slot}`;
    case 'close':     return 'close';
    default:          return String(s.type);
  }
}

function describeStep(s) {
  switch (s.type) {
    case 'click':     return `click slot ${s.slot}`;
    case 'clickname': return `click item named "${s.text}"`;
    case 'wait':      return `wait ${s.ms >= 1000 && s.ms % 100 === 0 ? `${s.ms / 1000}s` : `${s.ms}ms`}`;
    case 'cmd':       return `run ${s.text}`;
    case 'say':       return `say "${s.text}"`;
    case 'put':       return s.slot === undefined ? 'put all inventory items into GUI' : `put inventory slot ${s.slot} into GUI`;
    case 'waitgui':   return `wait for GUI to open (up to ${(s.ms ?? 6000) / 1000}s)`;
    case 'invclick':  return `use inventory slot ${s.slot}`;
    case 'close':     return 'close GUI';
    default:          return s.type;
  }
}

/** Context-aware "what would you add next?" hints, shown after `/macro add`. */
function suggestNext(steps, { guiOpen = false } = {}) {
  const last = steps[steps.length - 1];
  const t = last?.type;
  let out;
  if (!last)                        out = guiOpen ? ['click <slot>', 'put', 'close'] : ['open /sell', 'invclick <invSlot>', 'cmd /<command>'];
  else if (t === 'invclick')        out = ['waitgui', 'click <slot>', 'wait 1000'];
  else if (t === 'cmd')             out = ['waitgui', 'wait 1000'];
  else if (t === 'waitgui')         out = ['put', 'click <slot>', 'clickname <text>'];
  else if (t === 'put')             out = ['click <slot>', 'wait 500'];
  else if (t === 'click' || t === 'clickname') out = ['wait 1000', 'click <slot>', 'close'];
  else if (t === 'wait')            out = ['click <slot>', 'put', 'close'];
  else if (t === 'close')           out = ['open /<command>', 'invclick <invSlot>', 'wait 1000'];
  else                              out = ['wait 1000', 'close'];
  return out;
}

function sanitizeName(name) {
  const n = String(name ?? '').trim();
  return NAME_RE.test(n) ? n.toLowerCase() : null;
}

// ── Engine ─────────────────────────────────────────────────────────────────

class RunCtl {
  constructor() {
    this.cancelled = false;
    this.reason = null;
    this.lastCmdAt = 0;
    this._wake = null;
    this._cancelP = new Promise((r) => { this._wake = r; });
  }
  cancel(reason = 'cancelled') {
    if (this.cancelled) return;
    this.cancelled = true;
    this.reason = reason;
    this._wake();
  }
  /** Sleep that returns early (true) if the run gets cancelled. */
  async sleep(ms) {
    if (this.cancelled) return true;
    let timer;
    await Promise.race([
      new Promise((r) => { timer = setTimeout(r, ms); }),
      this._cancelP,
    ]);
    clearTimeout(timer);
    return this.cancelled;
  }
}

function waitForEvent(emitter, event, predicate, timeoutMs, ctl) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; cleanup(); resolve(v); };
    const onEvent = (payload) => {
      try { if (!predicate || predicate(payload)) finish(payload); } catch { /* ignore predicate errors */ }
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const poll = ctl ? setInterval(() => { if (ctl.cancelled) finish(null); }, 100) : null;
    function cleanup() { clearTimeout(timer); if (poll) clearInterval(poll); emitter.removeListener(event, onEvent); }
    emitter.on(event, onEvent);
  });
}

function createMacroEngine({ ctx, protocol, state, sellGui, config = {}, log = console.log, resumeLoop = () => {} }) {
  const cfg = (config.automation?.actions?.macro) || {};
  const guiCfg = (config.automation?.actions?.sellGui) || {};
  const S = {
    inventoryContainer: guiCfg.inventoryContainer ?? 'hotbar_and_inventory',
    guiContainer:       guiCfg.guiContainer ?? 'container',
    perItemTimeoutMs:   guiCfg.perItemTimeoutMs ?? 1500,
    settleMs:           guiCfg.settleMs ?? 120,
    maxManualRunMs:     cfg.maxManualRunMs ?? 300_000,
    maxLoopRunMs:       cfg.maxLoopRunMs ?? 120_000,
    guiLockWaitMs:      cfg.guiLockWaitMs ?? 30_000,
    clickRetries:       cfg.clickRetries ?? 3,
    alertAfterFailures: cfg.alertAfterFailures ?? 3,
  };

  /** @type {Map<string, {name:string, steps:object[]}>} */
  const macros = new Map();
  const loop = {
    armed: false, name: '', intervalMs: 5000,
    paused: null,                 // label of whatever is currently pre-empting the loop
    iterations: 0, okIterations: 0, consecutiveFailures: 0,
    lastOkAt: null, lastError: null,
  };
  const current = { run: null };   // { name, mode, ctl, startedAt, stepIndex, total, done }
  let lastRun = null;              // { name, mode, ok, at, durationMs, steps, error, cancelled }
  let pending = 0;                 // interrupts queued or running
  let mutex = Promise.resolve();
  let alerted = false;
  let onStuck = null;
  const changeListeners = [];

  const emitChange = () => {
    const snap = exportState();
    for (const cb of changeListeners) { try { cb(snap); } catch { /* listener errors never break the engine */ } }
  };

  function exportState() {
    const out = {};
    for (const [n, m] of macros) out[n] = { steps: m.steps.map((s) => ({ ...s })) };
    return { macros: out, loop: { enabled: loop.armed, name: loop.name, intervalMs: loop.intervalMs } };
  }

  function importState(saved = {}) {
    macros.clear();
    for (const [n, m] of Object.entries(saved.macros || {})) {
      const name = sanitizeName(n);
      if (!name || !Array.isArray(m?.steps)) continue;
      macros.set(name, { name, steps: m.steps.filter((s) => s && typeof s.type === 'string').slice(0, MAX_STEPS) });
    }
    const l = saved.loop || {};
    loop.name = macros.has(l.name) ? l.name : '';
    loop.intervalMs = Number.isFinite(l.intervalMs) && l.intervalMs >= 1000 ? l.intervalMs : 5000;
    loop.armed = !!(l.enabled && loop.name);
  }

  // ── Macro CRUD ───────────────────────────────────────────────────────────

  function checkName(name) {
    const n = sanitizeName(name);
    if (!n) return { ok: false, error: `Macro name must be 1-${MAX_NAME} characters: letters, numbers, \`_\`, \`-\`` };
    return { ok: true, name: n };
  }

  function addSteps(name, steps) {
    const c = checkName(name); if (!c.ok) return c;
    const m = macros.get(c.name) || { name: c.name, steps: [] };
    if (m.steps.length + steps.length > MAX_STEPS) return { ok: false, error: `A macro can have at most ${MAX_STEPS} steps` };
    const created = !macros.has(c.name);
    m.steps = [...m.steps, ...steps];
    macros.set(c.name, m);
    emitChange();
    return { ok: true, name: c.name, created, steps: m.steps.map((s) => ({ ...s })) };
  }

  function setScript(name, steps) {
    const c = checkName(name); if (!c.ok) return c;
    if (!steps.length) return { ok: false, error: 'No steps' };
    if (steps.length > MAX_STEPS) return { ok: false, error: `A macro can have at most ${MAX_STEPS} steps` };
    const replaced = macros.has(c.name);
    macros.set(c.name, { name: c.name, steps: steps.map((s) => ({ ...s })) });
    emitChange();
    return { ok: true, name: c.name, replaced, steps: steps.map((s) => ({ ...s })) };
  }

  function undoStep(name) {
    const m = macros.get(String(name || '').toLowerCase());
    if (!m) return { ok: false, error: `No macro named "${name}"` };
    if (!m.steps.length) return { ok: false, error: 'That macro has no steps' };
    const removed = m.steps.pop();
    emitChange();
    return { ok: true, name: m.name, removed, steps: m.steps.map((s) => ({ ...s })) };
  }

  function deleteStep(name, index1) {
    const m = macros.get(String(name || '').toLowerCase());
    if (!m) return { ok: false, error: `No macro named "${name}"` };
    const i = Number(index1) - 1;
    if (!Number.isInteger(i) || i < 0 || i >= m.steps.length) return { ok: false, error: `Step number must be 1-${m.steps.length}` };
    const [removed] = m.steps.splice(i, 1);
    emitChange();
    return { ok: true, name: m.name, removed, steps: m.steps.map((s) => ({ ...s })) };
  }

  function deleteMacro(name) {
    const n = String(name || '').toLowerCase();
    if (!macros.has(n)) return { ok: false, error: `No macro named "${name}"` };
    macros.delete(n);
    let loopStopped = false;
    if (loop.armed && loop.name === n) { disarmLoop(); loopStopped = true; }
    emitChange();
    return { ok: true, name: n, loopStopped };
  }

  function getMacro(name) {
    const m = macros.get(String(name || '').toLowerCase());
    return m ? { name: m.name, steps: m.steps.map((s) => ({ ...s })) } : null;
  }
  function listMacros() {
    return [...macros.values()].map((m) => ({ name: m.name, steps: m.steps.length, looping: loop.armed && loop.name === m.name }));
  }

  // ── GUI lock ─────────────────────────────────────────────────────────────

  async function acquireGui(ctl) {
    const deadline = Date.now() + S.guiLockWaitMs;
    while (ctx.selling && !ctl.cancelled && Date.now() < deadline) await sleepMs(100);
    if (ctx.selling || ctl.cancelled) return false;
    ctx.selling = true;
    ctx.macroBusy = true;
    return true;
  }
  function releaseGui() { ctx.selling = false; ctx.macroBusy = false; }

  // ── Step implementations ─────────────────────────────────────────────────

  const connected = () => protocol.isConnected?.() !== false;

  async function clickWithRetry(ctl, slotResolver) {
    let last = null;
    for (let attempt = 1; attempt <= S.clickRetries; attempt++) {
      if (ctl.cancelled) return { ok: false, cancelled: true };
      if (!connected()) return { ok: false, error: 'Not connected' };
      const slot = slotResolver();
      if (slot === null || slot === undefined) {
        last = { ok: false, error: 'No matching item in the open GUI' };
      } else {
        const r = await sellGui.clickSlotOnce(protocol, slot);
        if (r.ok) return { ok: true, label: r.label, slot };
        last = r;
        // Only "GUI not there yet / slot not populated yet" is worth retrying.
        if (!/empty|No GUI/i.test(r.error || '')) return { ok: false, error: r.error || r.status || 'click failed' };
      }
      if (attempt < S.clickRetries && await ctl.sleep(400)) return { ok: false, cancelled: true };
    }
    return { ok: false, error: last?.error || 'click failed' };
  }

  async function putInventory(ctl, onlySlot) {
    const oc = protocol.getOpenContainer?.();
    if (!oc) return { ok: false, error: 'No GUI is open to put items into' };
    const liveSlot = (i) => (state.inventory?.slots || [])[i];
    const used = new Set();
    (oc.slots || []).forEach((s, i) => { if (!isEmptySlot(s)) used.add(i); });
    const guiSize = (oc.slots || []).length || 54;
    const nextFree = () => { for (let i = 0; i < guiSize; i++) if (!used.has(i)) return i; return -1; };
    const slotInfo = (containerId, slot, stackId) => ({ slot_type: { container_id: containerId, dynamic_container_id: undefined }, slot, stack_id: stackId });

    const range = onlySlot === undefined ? [...Array(36).keys()] : [onlySlot];
    let moved = 0, timeouts = 0;
    for (const invSlot of range) {
      if (ctl.cancelled) return { ok: false, cancelled: true };
      const item = liveSlot(invSlot);
      if (isEmptySlot(item)) continue;
      if (!connected()) return { ok: false, error: 'Disconnected while putting items' };
      if (!protocol.getOpenContainer?.()) return { ok: false, error: 'GUI closed while putting items' };
      const guiSlot = nextFree();
      if (guiSlot === -1) break; // GUI full — not an error
      const count = Number(item?.count ?? item?.raw?.count ?? 1) || 1;
      let reqId;
      try {
        reqId = await protocol.sendItemStackRequest([{
          type_id: 'place', count,
          source: slotInfo(S.inventoryContainer, invSlot, stackIdOf(item)),
          destination: slotInfo(S.guiContainer, guiSlot, 0),
        }]);
      } catch (e) { return { ok: false, error: `put failed: ${e.message}` }; }
      const resp = await waitForEvent(protocol, 'itemStackResponse',
        (p) => (p?.responses || []).some((r) => String(r.request_id) === String(reqId)),
        S.perItemTimeoutMs, ctl);
      used.add(guiSlot);
      if (!resp) { timeouts++; if (timeouts >= 3) return { ok: false, error: 'Server stopped acknowledging item moves (link stalling)' }; continue; }
      timeouts = 0;
      const r2 = resp.responses.find((x) => String(x.request_id) === String(reqId));
      if (!r2 || r2.status === 'ok') moved++;
      if (await ctl.sleep(S.settleMs)) return { ok: false, cancelled: true };
    }
    return { ok: true, moved };
  }

  async function runStep(step, ctl, run) {
    switch (step.type) {
      case 'click':
        return clickWithRetry(ctl, () => step.slot);

      case 'clickname': {
        const needle = stripColors(step.text).toLowerCase();
        return clickWithRetry(ctl, () => {
          const oc = protocol.getOpenContainer?.();
          if (!oc) return null;
          const idx = (oc.slots || []).findIndex((s) => !isEmptySlot(s)
            && stripColors(`${itemDisplayName(s) || ''} ${itemName(s)}`).toLowerCase().includes(needle));
          return idx < 0 ? null : idx;
        });
      }

      case 'wait': {
        const cancelled = await ctl.sleep(step.ms);
        return cancelled ? { ok: false, cancelled: true } : { ok: true };
      }

      case 'cmd': {
        if (!connected()) return { ok: false, error: 'Not connected' };
        ctl.lastCmdAt = Date.now();
        try {
          if (step.text.startsWith('.') && typeof run.commandRunner === 'function') await run.commandRunner(step.text);
          else if (step.text.startsWith('.')) return { ok: false, error: 'Bot "." commands cannot run here' };
          else await protocol.sendCommand(step.text);
        } catch (e) { return { ok: false, error: `command failed: ${e.message}` }; }
        return { ok: true };
      }

      case 'say': {
        if (!connected()) return { ok: false, error: 'Not connected' };
        try { await protocol.sendChat(step.text); } catch (e) { return { ok: false, error: `chat failed: ${e.message}` }; }
        return { ok: true };
      }

      case 'close': {
        try { if (protocol.getOpenContainer?.()) await protocol.closeContainer(); } catch (e) { return { ok: false, error: `close failed: ${e.message}` }; }
        return (await ctl.sleep(150)) ? { ok: false, cancelled: true } : { ok: true };
      }

      case 'waitgui': {
        const fresh = (c) => c && (!ctl.lastCmdAt || (c.openedAt || 0) >= ctl.lastCmdAt - 50);
        const existing = protocol.getOpenContainer?.();
        if (fresh(existing)) return { ok: true };
        const oc = await waitForEvent(protocol, 'containerOpen', null, step.ms ?? 6000, ctl);
        if (ctl.cancelled) return { ok: false, cancelled: true };
        if (oc || fresh(protocol.getOpenContainer?.())) {
          // Give the server a moment to populate the slots before the next step.
          return (await ctl.sleep(250)) ? { ok: false, cancelled: true } : { ok: true };
        }
        return { ok: false, error: 'GUI did not open in time' };
      }

      case 'put':
        return putInventory(ctl, step.slot);

      case 'invclick': {
        if (!connected()) return { ok: false, error: 'Not connected' };
        // Using an item usually opens a GUI — let a following `waitgui` see it as fresh.
        ctl.lastCmdAt = Date.now();
        const r = await useInventorySlot(protocol, state, step.slot);
        return r.ok ? { ok: true, label: r.label } : { ok: false, error: r.error };
      }

      default:
        return { ok: false, error: `Unknown step type "${step.type}"` };
    }
  }

  // ── Running ──────────────────────────────────────────────────────────────

  let commandRunner = null;

  async function executeMacro(macro, { mode, quiet = false }) {
    const ctl = new RunCtl();
    const run = {
      name: macro.name, mode, ctl, startedAt: Date.now(), stepIndex: 0, total: macro.steps.length,
      commandRunner,
    };
    let resolveDone;
    run.done = new Promise((r) => { resolveDone = r; });
    current.run = run;

    const maxMs = mode === 'loop' ? S.maxLoopRunMs : S.maxManualRunMs;
    const watchdog = setTimeout(() => ctl.cancel('timeout'), maxMs);
    let acquired = false;
    let result = null;

    try {
      acquired = await acquireGui(ctl);
      if (!acquired) {
        result = ctl.cancelled
          ? { ok: false, cancelled: true, steps: 0 }
          : { ok: false, error: 'GUI busy — another sell/macro cycle was still running', steps: 0 };
      } else {
        let done = 0;
        for (let i = 0; i < macro.steps.length; i++) {
          if (ctl.cancelled) { result = { ok: false, cancelled: true, steps: done }; break; }
          if (!connected()) { result = { ok: false, error: 'Disconnected', steps: done, failedStep: i + 1 }; break; }
          run.stepIndex = i + 1;
          const r = await runStep(macro.steps[i], ctl, run);
          if (r.cancelled || ctl.cancelled) { result = { ok: false, cancelled: true, steps: done }; break; }
          if (!r.ok) {
            result = { ok: false, error: `step ${i + 1} (${describeStep(macro.steps[i])}): ${r.error}`, steps: done, failedStep: i + 1 };
            break;
          }
          done++;
        }
        if (!result) result = { ok: true, steps: done };
      }
    } catch (e) {
      result = { ok: false, error: `unexpected error: ${e.message}`, steps: 0 };
    } finally {
      clearTimeout(watchdog);
      // Only release a lock WE took — never clear one another sell cycle holds.
      if (acquired) releaseGui();
    }

    if (result.cancelled && ctl.reason === 'timeout') {
      result = { ok: false, error: `timed out after ${Math.round(maxMs / 1000)}s`, steps: result.steps };
    }
    current.run = null;
    if (!quiet) {
      lastRun = {
        name: macro.name, mode, ok: result.ok, cancelled: !!result.cancelled,
        error: result.error || null, steps: result.steps ?? 0, total: macro.steps.length,
        at: Date.now(), durationMs: Date.now() - run.startedAt,
      };
    }
    resolveDone();
    return result;
  }

  /**
   * Run `fn` with priority over the loop macro: pause the loop (cancelling an
   * in-flight iteration), run, then let the loop resume on its own.
   * Concurrent interrupts are queued so they never overlap.
   */
  function interrupt(label, fn) {
    pending++;
    loop.paused = loop.paused || label;
    const task = mutex.then(async () => {
      loop.paused = label;
      const cur = current.run;
      if (cur && cur.mode === 'loop') {
        cur.ctl.cancel(`interrupted by ${label}`);
        await Promise.race([cur.done, sleepMs(15000)]);
        // The cancelled iteration may have left its GUI open — close it so the
        // interrupting task starts from a clean slate.
        try { if (protocol.getOpenContainer?.() && connected()) await protocol.closeContainer(); } catch { /* best effort */ }
        await sleepMs(300);
      }
      return fn();
    });
    mutex = task.catch(() => {});
    return task.finally(() => {
      pending--;
      if (pending === 0) {
        loop.paused = null;
        if (loop.armed) resumeLoop();
      }
    });
  }

  /** Run a saved macro once, with priority over the loop. */
  async function runNow(name, { label } = {}) {
    const m = macros.get(String(name || '').toLowerCase());
    if (!m) return { ok: false, error: `No macro named "${name}"` };
    if (!m.steps.length) return { ok: false, error: `Macro "${m.name}" has no steps yet` };
    if (!state.isPlaying?.()) return { ok: false, error: 'Not in the game yet (connect first)' };
    return interrupt(label || `macro ${m.name}`, async () => {
      const r = await executeMacro(m, { mode: 'once' });
      return { ...r, name: m.name, total: m.steps.length };
    });
  }

  /**
   * Run unsaved steps right now (the Discord macro builder executes each step
   * live so the GUI you are building against is real). Same priority rules as
   * runNow(); does not touch the "last run" status.
   */
  async function runSteps(steps, label = 'macro builder') {
    if (!steps?.length) return { ok: true, steps: 0, total: 0 };
    if (!state.isPlaying?.()) return { ok: false, error: 'Not in the game yet (connect first)' };
    return interrupt(label, async () => {
      const r = await executeMacro({ name: 'builder', steps }, { mode: 'once', quiet: true });
      return { ...r, total: steps.length };
    });
  }

  // ── Loop ─────────────────────────────────────────────────────────────────

  function armLoop(name, intervalMs) {
    const m = macros.get(String(name || '').toLowerCase());
    if (!m) return { ok: false, error: `No macro named "${name}"` };
    if (!m.steps.length) return { ok: false, error: `Macro "${m.name}" has no steps yet` };
    const iv = Number.isFinite(intervalMs) ? intervalMs : loop.intervalMs;
    if (iv < 1000) return { ok: false, error: 'Loop interval must be at least 1 second' };
    loop.armed = true;
    loop.name = m.name;
    loop.intervalMs = iv;
    loop.consecutiveFailures = 0;
    loop.iterations = 0;
    loop.okIterations = 0;
    loop.lastError = null;
    alerted = false;
    emitChange();
    return { ok: true, name: m.name, intervalMs: iv, steps: m.steps.length };
  }

  function disarmLoop() {
    const was = loop.armed;
    loop.armed = false;
    if (current.run && current.run.mode === 'loop') current.run.ctl.cancel('loop stopped');
    emitChange();
    return was;
  }

  /** Scheduler condition for the loop action. */
  function loopCondition(st) {
    return loop.armed && pending === 0 && !current.run && (st?.isPlaying?.() ?? true);
  }

  /** Scheduler execute for the loop action — one iteration. Never throws. */
  async function loopTick() {
    const m = macros.get(loop.name);
    if (!m) { loop.armed = false; emitChange(); return; }
    loop.iterations++;
    const r = await executeMacro(m, { mode: 'loop' });
    if (r.cancelled) return; // pre-empted or stopped — not a failure
    if (r.ok) {
      loop.okIterations++;
      loop.consecutiveFailures = 0;
      loop.lastOkAt = Date.now();
      loop.lastError = null;
      alerted = false;
    } else {
      loop.consecutiveFailures++;
      loop.lastError = r.error || 'failed';
      log(`\x1b[33m[MACRO]\x1b[0m loop "${m.name}" iteration failed: ${loop.lastError}`);
      if (!alerted && loop.consecutiveFailures >= S.alertAfterFailures && typeof onStuck === 'function') {
        alerted = true;
        try { onStuck(`Macro loop "${m.name}" failed ${loop.consecutiveFailures} times in a row. Last error: ${loop.lastError}`); } catch { /* ignore */ }
      }
    }
  }

  /** Stop whatever is in flight (disconnect / shutdown). Loop stays armed. */
  function cancelAll(reason = 'stopped') {
    if (current.run) current.run.ctl.cancel(reason);
  }

  function getStatus() {
    const cur = current.run;
    return {
      count: macros.size,
      names: [...macros.keys()],
      running: !!cur,
      runName: cur?.name || null,
      runMode: cur?.mode || null,
      stepIndex: cur?.stepIndex || 0,
      stepTotal: cur?.total || 0,
      loopArmed: loop.armed,
      loopName: loop.name,
      loopIntervalMs: loop.intervalMs,
      loopPausedFor: loop.armed ? loop.paused : null,
      loopIterations: loop.iterations,
      loopOkIterations: loop.okIterations,
      loopLastOkAt: loop.lastOkAt,
      loopLastError: loop.lastError,
      lastRun: lastRun ? { ...lastRun } : null,
    };
  }

  return {
    // CRUD
    addSteps, setScript, undoStep, deleteStep, deleteMacro, getMacro, listMacros,
    // persistence
    exportState, importState,
    onChange(cb) { changeListeners.push(cb); },
    // running
    runNow, runSteps, interrupt, armLoop, disarmLoop, loopCondition, loopTick, cancelAll,
    isLoopArmed: () => loop.armed,
    getLoopIntervalMs: () => loop.intervalMs,
    getStatus,
    setCommandRunner(fn) { commandRunner = fn; },
    onLoopStuck(cb) { onStuck = cb; },
  };
}

module.exports = {
  createMacroEngine,
  ACTIONS, MAX_STEPS,
  parseStep, parseStepParts, parseScript, parseDuration,
  stepToText, describeStep, suggestNext, sanitizeName,
};
