'use strict';

/**
 * automation/actions/sell_gui.js
 *
 * A second, independent GUI-sell action for servers whose /sell GUI has no
 * single "click to sell" button. Instead: place items in the GUI, click a
 * fixed SEQUENCE of slots (e.g. an armor/tools icon, then a "back" glass
 * pane) — that sequence itself both sells the placed items AND reopens a
 * fresh GUI ready for the next batch. Confirmed live behaviour on the
 * target server (play.trashmc.fun): clicking the icon then back sells
 * whatever was placed, and a new GUI opens automatically.
 *
 * DELIBERATELY separate from auto_sell.js (.sell) — different server,
 * different confirmation mechanism (fixed slots, not a dynamically-found
 * button; no chat-$ message to wait for). Toggled independently via
 * .sellgui / /sellgui so the DonutSMP-style .sell flow is never touched by
 * this file. The two share `ctx.selling` so they can never run at once,
 * and automation/index.js additionally force-disables one when the other
 * is turned on (see setSellGui/setSell there).
 *
 * Per confirmed requirements: this KEEPS RUNNING even when the inventory is
 * empty — an empty inventory is not a stop condition. The click sequence
 * itself is what keeps the GUI fresh, so it always runs regardless of how
 * much was transferred that cycle.
 */

const {
  itemName, isEmptySlot, stackIdOf, itemDisplayName,
} = require('./auto_sell');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function waitForEvent(emitter, event, predicate, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const onEvent = (payload) => {
      if (done) return;
      try {
        if (!predicate || predicate(payload)) { done = true; cleanup(); resolve(payload); }
      } catch (_) { /* ignore predicate errors */ }
    };
    const timer = setTimeout(() => { if (done) return; done = true; cleanup(); resolve(null); }, timeoutMs);
    function cleanup() { clearTimeout(timer); emitter.removeListener(event, onEvent); }
    emitter.on(event, onEvent);
  });
}

function countOf(item) { return Number(item?.count ?? item?.raw?.count ?? 1) || 1; }

function createSellGui({ ctx, config, log = console.log }) {
  const cfg = (config.automation?.actions?.sellGui) || {};

  const settings = {
    command:             cfg.command ?? '/sell',
    inventoryContainer:  cfg.inventoryContainer ?? 'hotbar_and_inventory',
    cursorContainer:     cfg.cursorContainer ?? 'cursor',
    guiContainer:        cfg.guiContainer ?? 'container',
    guiSize:             cfg.guiSize ?? 54,
    inventorySlots:      cfg.inventorySlots ?? 36,

    openTimeoutMs:       cfg.openTimeoutMs ?? 6000,
    perItemTimeoutMs:    cfg.perItemTimeoutMs ?? 1500,
    clickTimeoutMs:      cfg.clickTimeoutMs ?? 3000,
    settleMs:            cfg.settleMs ?? 120,

    maxOpenRetries:          cfg.maxOpenRetries ?? 2,
    maxItemRetries:          cfg.maxItemRetries ?? 2,
    maxConsecutiveTimeouts:  cfg.maxConsecutiveTimeouts ?? 3,

    debug: cfg.debug ?? false,
  };

  // Live-configurable via /setsellclicks (or .sellgui slots) — NEVER
  // hardcoded, exactly per the request, since the exact slot numbers are
  // specific to one server's GUI layout and need to be set/tested live.
  const session = {
    active: false,
    clickSlots: Array.isArray(cfg.clickSlots) ? cfg.clickSlots.slice() : [],
    delayMs: Number.isFinite(cfg.clickDelayMs) ? cfg.clickDelayMs : 1000,
    consecutiveFailures: 0,
    // Stats for /sellgui status (troubleshooting) — reset only on start(),
    // so they reflect "since this loop was last turned on", not lifetime.
    totalCycles: 0,
    totalSuccessCycles: 0,
    totalItemsMoved: 0,
    lastSuccessAt: null,
    lastError: null,
    lastErrorAt: null,
  };

  // Called with (reason) once consecutiveFailures crosses ALERT_AFTER — lets
  // control.js push a one-time warning to the logs channel instead of this
  // failing silently cycle after cycle with nothing visible in Discord.
  const ALERT_AFTER = 3;
  let alerted = false;
  let onStuck = null; // set via onConsecutiveFailureAlert(cb)

  function dbg(msg) { if (settings.debug) log(`\x1b[90m[SELLGUI:debug]\x1b[0m ${msg}`); }

  function slotInfo(containerId, slot, stackId) {
    return { slot_type: { container_id: containerId, dynamic_container_id: undefined }, slot, stack_id: stackId };
  }

  function buildMoveActions(invSlot, guiSlot, count, srcStackId) {
    return [{
      type_id: 'place',
      count,
      source:      slotInfo(settings.inventoryContainer, invSlot, srcStackId),
      destination: slotInfo(settings.guiContainer, guiSlot, 0),
    }];
  }

  function buildClickActions(guiSlot, count, stackId) {
    return [{
      type_id: 'take',
      count,
      source:      slotInfo(settings.guiContainer, guiSlot, stackId),
      destination: slotInfo(settings.cursorContainer, 0, 0),
    }];
  }

  const connectedFn = (protocol) => protocol.isConnected?.() !== false;

  /**
   * Click ONE currently-open-GUI slot and wait (up to clickTimeoutMs) for the
   * server to acknowledge it. Shared by the automated click sequence below
   * AND the manual one-off /guiclick command (automation/index.js) — e.g.
   * clicking "Accept" on a /tpa confirmation menu, which needs the exact
   * same click mechanics but no looping/sequencing around it.
   * Never throws; always returns a plain result object.
   */
  async function clickSlotOnce(protocol, slot, opts = {}) {
    if (!connectedFn(protocol)) return { ok: false, error: 'Not connected' };
    const oc = protocol.getOpenContainer?.();
    if (!oc) return { ok: false, error: 'No GUI is currently open' };
    const item = (oc.slots || [])[slot];
    if (isEmptySlot(item)) return { ok: false, error: `Slot ${slot} is empty (or out of range for this GUI)` };
    const label = itemDisplayName(item) || itemName(item);

    // Dry-run: for /guiclick dryrun:true — confirms exactly what WOULD be
    // clicked without actually sending the click, so a wrong slot number
    // can be caught before risking a real item/money loss.
    if (opts.dryRun) return { ok: true, dryRun: true, label, count: countOf(item) };

    const stackId = stackIdOf(item);
    const count = countOf(item);
    try {
      const reqId = await protocol.sendItemStackRequest(buildClickActions(slot, count, stackId));
      const resp = await waitForEvent(
        protocol, 'itemStackResponse',
        (p) => (p?.responses || []).some((r2) => String(r2.request_id) === String(reqId)),
        settings.clickTimeoutMs,
      );
      if (!resp) return { ok: true, acked: false, label }; // sent but no ack in time — likely still worked
      const r2 = resp.responses.find((x) => String(x.request_id) === String(reqId));
      return { ok: !r2 || r2.status === 'ok', acked: true, label, status: r2?.status };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  /** Open the sell GUI if one isn't already open. Never throws. */
  async function ensureGuiOpen(protocol, startedAt) {
    if (protocol.getOpenContainer?.()) return protocol.getOpenContainer();

    let oc = null;
    for (let attempt = 1; attempt <= settings.maxOpenRetries + 1 && !oc; attempt++) {
      if (!connectedFn(protocol)) return null;
      const lingering = protocol.getOpenContainer?.() || null;
      if (lingering && (lingering.openedAt || 0) >= startedAt) { oc = lingering; break; }

      const openP = waitForEvent(protocol, 'containerOpen', null, settings.openTimeoutMs);
      try {
        await protocol.sendCommand(settings.command);
      } catch (e) {
        log(`\x1b[31m[SELLGUI]\x1b[0m Failed to send command: ${e.message}`);
      }
      oc = await openP;
      if (!oc) {
        const existing = protocol.getOpenContainer?.() || null;
        oc = (existing && (existing.openedAt || 0) >= startedAt) ? existing : null;
      }
      if (!oc && attempt <= settings.maxOpenRetries) {
        log(`\x1b[33m[SELLGUI]\x1b[0m GUI failed to open (attempt ${attempt}/${settings.maxOpenRetries + 1}) — retrying`);
        await sleep(600);
      }
    }
    return oc;
  }

  /** Transfer every player-inventory item into free GUI slots. Never throws. */
  async function transferInventory(state, protocol, oc) {
    const liveSlot = (i) => (state.inventory?.slots || [])[i];
    const usedGui = new Set();
    (oc.slots || []).forEach((s, i) => { if (!isEmptySlot(s)) usedGui.add(i); });
    // Never place a sell-item into a slot that's part of the click sequence —
    // those are buttons/icons (helmet, back pane), not sale destinations.
    for (const s of session.clickSlots) usedGui.add(s);
    const nextGuiSlot = () => {
      for (let i = 0; i < settings.guiSize; i++) if (!usedGui.has(i)) return i;
      return -1;
    };

    let moved = 0, skipped = 0, uncertain = 0, consecutiveTimeouts = 0;
    for (let invSlot = 0; invSlot < settings.inventorySlots; invSlot++) {
      if (isEmptySlot(liveSlot(invSlot))) continue;
      if (!connectedFn(protocol)) return { moved, skipped, uncertain, aborted: 'disconnected' };
      if (!protocol.getOpenContainer?.()) return { moved, skipped, uncertain, aborted: 'gui_closed' };

      const guiSlot = nextGuiSlot();
      if (guiSlot === -1) break;

      const name = itemName(liveSlot(invSlot));
      let outcome = 'fail';
      for (let r = 0; r <= settings.maxItemRetries && outcome === 'fail'; r++) {
        const item = liveSlot(invSlot);
        if (isEmptySlot(item)) { outcome = 'gone'; break; }
        const count = countOf(item);
        const srcStackId = stackIdOf(item);
        let reqId = null;
        try {
          reqId = await protocol.sendItemStackRequest(buildMoveActions(invSlot, guiSlot, count, srcStackId));
        } catch (e) {
          log(`\x1b[31m[SELLGUI]\x1b[0m move send failed: ${e.message}`);
          break;
        }
        const resp = await waitForEvent(
          protocol, 'itemStackResponse',
          (p) => (p?.responses || []).some((r2) => String(r2.request_id) === String(reqId)),
          settings.perItemTimeoutMs,
        );
        if (!resp) { outcome = 'timeout'; break; }
        const r2 = resp.responses.find((x) => String(x.request_id) === String(reqId));
        if (r2 && r2.status === 'ok') outcome = 'ok';
        else { outcome = 'fail'; if (r < settings.maxItemRetries) await sleep(settings.settleMs); }
      }

      if (outcome === 'ok') { usedGui.add(guiSlot); moved++; consecutiveTimeouts = 0; }
      else if (outcome === 'timeout') { usedGui.add(guiSlot); uncertain++; consecutiveTimeouts++; dbg(`INV[${invSlot}] ${name}: no response (assuming sent)`); }
      else if (outcome === 'gone') { /* item left before we moved it — not a failure */ }
      else { skipped++; consecutiveTimeouts = 0; dbg(`INV[${invSlot}] ${name}: move rejected — skipping`); }

      if (consecutiveTimeouts >= settings.maxConsecutiveTimeouts) {
        log(`\x1b[33m[SELLGUI]\x1b[0m ${consecutiveTimeouts} moves unacked in a row — link stalling, stopping transfer this cycle`);
        return { moved, skipped, uncertain, aborted: 'link_stalled' };
      }
      await sleep(settings.settleMs);
    }
    return { moved, skipped, uncertain };
  }

  /** Click through the configured slot sequence, in order, waiting delayMs between each. Never throws. */
  async function runClickSequence(protocol) {
    if (!session.clickSlots.length) return { clicked: 0, reason: 'no_slots_configured' };
    let clicked = 0;
    for (const slot of session.clickSlots) {
      if (!connectedFn(protocol)) return { clicked, reason: 'disconnected' };
      if (!protocol.getOpenContainer?.()) return { clicked, reason: 'gui_closed' };

      const result = await clickSlotOnce(protocol, slot);
      if (result.ok) {
        clicked++;
        dbg(`clicked GUI[${slot}] "${result.label || ''}"`);
      } else if (result.error?.startsWith('Slot') && result.error?.includes('empty')) {
        dbg(`click slot ${slot} is empty — skipping this click (GUI may have already refreshed)`);
      } else {
        log(`\x1b[31m[SELLGUI]\x1b[0m Click on slot ${slot} failed: ${result.error || result.status || 'unknown'}`);
      }
      await sleep(session.delayMs);
    }
    return { clicked };
  }

  /** One full cycle. Never throws. Runs the click sequence EVEN if nothing was moved. */
  async function runOnce(state, protocol) {
    if (!state.isPlaying?.()) return { ok: false, reason: 'not_playing' };
    if (ctx.selling) { dbg('runOnce skipped — another sell cycle is already in progress'); return { ok: false, reason: 'already_selling' }; }
    if (!session.clickSlots.length) {
      log('\x1b[33m[SELLGUI]\x1b[0m No click slots configured — use /setsellclicks (or .sellgui slots) first. Pausing this cycle.');
      return { ok: false, reason: 'no_slots_configured' };
    }

    ctx.selling = true;
    const startedAt = Date.now();
    session.totalCycles++;
    try {
      const oc = await ensureGuiOpen(protocol, startedAt);
      if (!oc) {
        recordFailure('GUI never opened this cycle');
        log('\x1b[31m[SELLGUI]\x1b[0m Sell GUI never opened this cycle — will retry next interval');
        return { ok: false, reason: 'no_gui' };
      }

      // Fill the GUI with everything in the inventory — same as the classic
      // .sell command — regardless of how much (or little) there is.
      const transfer = await transferInventory(state, protocol, oc);
      if (transfer.aborted === 'disconnected') return { ok: false, reason: 'disconnected' };
      dbg(`transferred: moved=${transfer.moved} uncertain=${transfer.uncertain} skipped=${transfer.skipped}`);

      // ALWAYS run the click sequence, even with nothing transferred this
      // cycle — per confirmed behaviour, skipping it when empty would leave
      // a stale GUI open instead of cycling it fresh for the next batch.
      const clickResult = await runClickSequence(protocol);
      if (clickResult.clicked > 0) {
        session.consecutiveFailures = 0;
        session.totalSuccessCycles++;
        session.totalItemsMoved += transfer.moved;
        session.lastSuccessAt = Date.now();
        alerted = false; // a working cycle clears any prior stuck-alert
        log(`\x1b[32m[SELLGUI]\x1b[0m Cycle complete — moved ${transfer.moved} item(s), clicked ${clickResult.clicked}/${session.clickSlots.length} slot(s)`);
        return { ok: true, moved: transfer.moved, clicked: clickResult.clicked, durationMs: Date.now() - startedAt };
      }

      recordFailure(`Click sequence produced no clicks (${clickResult.reason || 'unknown'})`);
      log(`\x1b[33m[SELLGUI]\x1b[0m Click sequence produced no clicks this cycle (${clickResult.reason || 'unknown'})`);
      return { ok: false, reason: clickResult.reason || 'no_clicks', moved: transfer.moved };
    } finally {
      ctx.selling = false;
    }
  }

  /** Tracks a failed cycle and fires the stuck-alert callback once, when consecutiveFailures first crosses ALERT_AFTER. */
  function recordFailure(reason) {
    session.consecutiveFailures++;
    session.lastError = reason;
    session.lastErrorAt = Date.now();
    if (!alerted && session.consecutiveFailures >= ALERT_AFTER && typeof onStuck === 'function') {
      alerted = true;
      try {
        onStuck(`/sellgui hasn't completed a successful cycle in ${session.consecutiveFailures} attempts. Last error: ${reason}. Check your slot config with /guiinfo and /setsellclicks.`);
      } catch { /* never let a broken callback break the sell loop itself */ }
    }
  }

  return {
    session,
    /** Called once by control.js to receive stuck-loop alerts (posted to the logs channel). */
    onConsecutiveFailureAlert(cb) { onStuck = cb; },
    condition: (state) => session.active && state.isPlaying?.(),
    runOnce,

    /** One-off manual click on the currently open GUI — for /guiclick (e.g. accepting a /tpa menu). */
    clickSlotOnce,

    /** /setsellclicks or .sellgui slots — never hardcoded, always live-configurable. */
    setClickSlots(slots, delayMs) {
      session.clickSlots = Array.isArray(slots) ? slots.filter((n) => Number.isInteger(n) && n >= 0) : [];
      if (Number.isFinite(delayMs) && delayMs >= 0) session.delayMs = delayMs;
      return { clickSlots: session.clickSlots.slice(), delayMs: session.delayMs };
    },

    start() {
      session.active = true;
      session.consecutiveFailures = 0;
      session.totalCycles = 0;
      session.totalSuccessCycles = 0;
      session.totalItemsMoved = 0;
      session.lastError = null;
      session.lastErrorAt = null;
      alerted = false;
    },
    stop()  { session.active = false; },

    /** For /sellguidebug and `.sellgui debug` — dump the currently-open GUI's slots + window info. Never throws. */
    dumpOpenContainer(protocol) {
      const oc = protocol?.getOpenContainer?.();
      if (!oc) return { open: false, slots: [] };
      const slots = (oc.slots || [])
        .map((s, i) => (isEmptySlot(s) ? null : { slot: i, name: itemName(s), count: countOf(s), label: itemDisplayName(s) }))
        .filter(Boolean);
      return {
        open: true,
        windowType: oc.windowType ?? 'unknown',
        windowId: oc.windowId,
        totalSlots: (oc.slots || []).length,
        slots,
      };
    },
  };
}

module.exports = { createSellGui };
