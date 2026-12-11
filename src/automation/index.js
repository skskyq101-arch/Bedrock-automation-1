'use strict';

/**
 * automation/index.js — Wires the tick-based Scheduler with the built-in actions.
 *
 * Built-in actions:
 *   - autoHit: every interval, select the sword slot and swing (left-click).
 *   - autoEat: every interval, select the food slot and hold "use item" for a
 *     fixed duration (eat/drink).
 *
 * Both action specs are always built so they can be toggled on/off at runtime
 * (e.g. from the `.hit` / `.eat` CLI commands), regardless of their initial
 * config `enabled` flag. The scheduler only ticks while at least one action is
 * registered; enabling an action starts it, disabling the last one is harmless
 * (the tick loop keeps running cheaply but does nothing).
 *
 * The two actions share a small `ctx` object so a hit never fires mid-eat
 * (swinging cancels eating in vanilla).
 *
 * The legacy interval-based AutomationManager is still exported for the test
 * harness, but is no longer part of the default automation stack.
 */

const { AutomationManager } = require('./legacy_manager');
const { Scheduler }         = require('./scheduler');
const { CooldownTracker }   = require('./cooldowns');
const { createAutoHit }     = require('./actions/auto_hit');
const { createAutoEat }     = require('./actions/auto_eat');
const { createAutoSell, isEmptySlot, makeStuckRestarter } = require('./actions/auto_sell');
const { createAhSell }      = require('./actions/ah_sell');
const { createSellGui }     = require('./actions/sell_gui');
const { createMacroEngine } = require('./actions/macro');
const invClickAction = require('./actions/inv_click');

/**
 * Create and wire up the automation stack.
 *
 * @param {object} config            Full bot config
 * @param {import('../state').StateManager} stateManager
 * @param {object} protocolClient    BedrockProtocolClient
 */
function createAutomation(config, stateManager, protocolClient) {
  const automCfg   = config.automation || {};
  const actionsCfg = automCfg.actions || {};
  const scheduler  = new Scheduler(stateManager, protocolClient, automCfg.tickMs || 50);

  // Shared coordination flags across actions.
  const ctx = { eating: false, selling: false, macroBusy: false };

  const hitCfg  = actionsCfg.autoHit || {};
  const eatCfg  = actionsCfg.autoEat || {};
  const sellCfg = actionsCfg.autoSell || {};

  // Build both specs up front so runtime toggles always have something to register.
  const hitSpec = {
    name: 'autoHit',
    slot: hitCfg.slot ?? 0,
    interval: hitCfg.intervalMs ?? 1000,
    ...createAutoHit({ slot: hitCfg.slot ?? 0, ctx }),
  };
  const eatSpec = {
    name: 'autoEat',
    slot: eatCfg.slot ?? 1,
    interval: eatCfg.intervalMs ?? 300000,    // 5 min
    durationMs: eatCfg.durationMs ?? 10000,   // 10 s
    ...createAutoEat({ slot: eatCfg.slot ?? 1, durationMs: eatCfg.durationMs ?? 10000, ctx }),
  };

  const sellAction = createAutoSell({ ctx, config, log: console.log });
  const ahSellAction = createAhSell({ ctx, config, log: console.log });
  const ahSellCfg = actionsCfg.ahSell || {};
  const sellGuiAction = createSellGui({ ctx, config, log: console.log });

  // ── Macros ───────────────────────────────────────────────────────────────
  // User-defined step sequences (see actions/macro.js). The engine owns the
  // macros + the "manual run pauses the loop, then the loop resumes" logic;
  // the scheduler only drives the loop's iterations.
  const macroEngine = createMacroEngine({
    ctx, protocol: protocolClient, state: stateManager, sellGui: sellGuiAction, config,
    log: console.log,
    // After a manual macro / /guiclick finishes, make the loop ready right away.
    resumeLoop: () => scheduler.cooldowns.reset('macroLoop'),
  });
  const makeMacroLoopSpec = () => ({
    name: 'macroLoop',
    interval: macroEngine.getLoopIntervalMs(),
    condition: macroEngine.loopCondition,
    execute: macroEngine.loopTick,
  });

  // ── Self-restart watchdog ────────────────────────────────────────────────────
  // On a flaky phone link the sell GUI sometimes silently dies: cycles keep
  // logging "no response (assuming sent)" / "GUI failed to open" and nothing
  // actually sells. A full disconnect+reconnect (what the user does by hand)
  // clears it. After `restartAfterStuckCycles` consecutive wedged cycles, drop
  // the connection — main.js's 'disconnected' handler runs the normal reconnect,
  // which respawns and re-arms autosell from scratch. (0 disables.)
  const sellRestarter = makeStuckRestarter({
    restartAfter: sellCfg.restartAfterStuckCycles ?? 4,
    log: (m) => console.log(`\x1b[33m[SELL]\x1b[0m ${m}`),
    onRestart: () => {
      console.log('\x1b[31m[SELL]\x1b[0m /sell wedged — restarting connection to recover');
      Promise.resolve(protocolClient.disconnect?.('autosell wedged — auto-restart')).catch(() => {});
    },
  });

  const sellSpec = {
    name: 'autoSell',
    interval: sellCfg.intervalMs ?? 10000,    // 10 sec floor
    // Pause GUI-sell while AH sell loop owns the inventory/hotbar.
    condition: (state) => !ahSellAction.session.active && sellAction.condition(state),
    execute: async (state, proto) => { sellRestarter.record(await sellAction.runOnce(state, proto)); },
  };

  const ahSellSpec = {
    name: 'ahSell',
    interval: ahSellCfg.intervalMs ?? 400, // tight loop; each batch fills+sells one hotbar
    condition: ahSellAction.condition,
    execute: async (state, proto) => {
      await ahSellAction.execute(state, proto);
      // Auto-unregister when the loop finishes (empty inventory / stop).
      if (!ahSellAction.session.active) disable(ahSellSpec);
    },
  };

  // ── GUI-click-sequence selling (a second, independent /sell flow) ──────────
  // For servers whose sell GUI has no single confirm button — see
  // actions/sell_gui.js. Mutually exclusive with autoSell/ahSell (all three
  // fight over the same inventory/GUI); turning one on force-disables the
  // other two, mirroring how ahSell already disables autoSell above.
  const sellGuiSpec = {
    name: 'sellGui',
    interval: (actionsCfg.sellGui?.intervalMs) ?? 5000,
    condition: sellGuiAction.condition,
    execute: sellGuiAction.runOnce,
  };

  // Every 15 minutes, if sellGui is active, cycle it off then back on — a
  // cheap self-heal against the loop ever quietly wedging for hours
  // unattended. Runs for the lifetime of this automation instance
  // regardless of connect/disconnect state (the check inside is a no-op
  // when sellGui isn't active, so this is harmless while idle).
  const SELL_GUI_RESTART_MS = 15 * 60 * 1000;
  const sellGuiRestartTimer = setInterval(() => {
    try {
      if (!sellGuiAction.session.active) return;
      console.log('\x1b[36m[SELLGUI]\x1b[0m 15-minute safety restart — cycling off/on so the loop can never get permanently stuck');
      disable(sellGuiSpec);
      setTimeout(() => {
        try { if (sellGuiAction.session.active) enable(sellGuiSpec, { defer: true }); } catch (e) { console.error('[SELLGUI] restart re-enable failed (recovered):', e.message); }
      }, 1000);
    } catch (e) {
      console.error('[SELLGUI] 15-minute restart tick failed (recovered):', e.message);
    }
  }, SELL_GUI_RESTART_MS);
  sellGuiRestartTimer.unref?.();

  // ── Event-driven selling ────────────────────────────────────────────────────
  // The interval is only a floor — a fast machine can fill the inventory long
  // before the next tick, spilling items onto the ground. So also sell the moment
  // fill crosses a threshold. ctx.selling (checked in runOnce) prevents this from
  // overlapping the timer cycle; once a cycle drains the inventory below the
  // threshold, this goes quiet until it fills again.
  const sellThreshold = sellCfg.thresholdSlots ?? 32;   // of 36 player slots; set 0 to disable
  let eventSellInFlight = false;
  function maybeEventSell() {
    if (sellThreshold <= 0 || !isOn('autoSell')) return;
    if (ahSellAction.session.active) return; // AH loop owns inventory
    if (ctx.selling || eventSellInFlight) return;
    if (!stateManager.isPlaying?.()) return;
    const slots = stateManager.inventory?.slots || [];
    let filled = 0;
    for (let i = 0; i < 36; i++) if (!isEmptySlot(slots[i])) filled++;
    if (filled < sellThreshold) return;
    eventSellInFlight = true;
    Promise.resolve()
      .then(() => sellAction.runOnce(stateManager, protocolClient))
      .then((r) => sellRestarter.record(r))
      .catch(() => { /* runOnce never throws, but stay defensive */ })
      .finally(() => { eventSellInFlight = false; });
  }
  stateManager.on('inventoryUpdate', maybeEventSell);

  // ── Internal register / unregister ──────────────────────────────────────────

  /**
   * @param {object} spec
   * @param {object} [opts]
   * @param {boolean} [opts.defer]  If true, wait one full interval before first fire.
   *                                If false, the action fires on the next tick.
   */
  function enable(spec, { defer = false } = {}) {
    scheduler.register(spec.name, spec.condition, spec.execute, spec.interval);
    if (defer) {
      scheduler.cooldowns.record(spec.name);  // start the interval now → first fire after it
    } else {
      scheduler.cooldowns.reset(spec.name);    // ready immediately → fire next tick
    }
    if (!scheduler.isRunning()) scheduler.start();
  }

  function disable(spec) {
    scheduler.unregister(spec.name);
    if (spec.name === 'autoEat') {
      // Never leave a held eat across a disable.
      ctx.eating = false;
      protocolClient?.setUsingItem?.(false);
    }
  }

  function isOn(name) {
    return scheduler.actions.has(name);
  }

  return {
    scheduler,

    /** Turn auto-hit on/off. Fires immediately when turned on. */
    setHit(on) {
      if (on) enable(hitSpec);
      else disable(hitSpec);
      return isOn('autoHit');
    },

    /** Turn auto-eat on/off. Eats immediately when turned on, then every interval. */
    setEat(on) {
      if (on) enable(eatSpec);
      else disable(eatSpec);
      return isOn('autoEat');
    },

    /** Turn auto-sell on/off. First cycle is deferred one interval when enabled. */
    setSell(on) {
      if (on) {
        enable(sellSpec, { defer: true });
        if (sellGuiAction.session.active) {
          sellGuiAction.stop();
          disable(sellGuiSpec);
          console.log('\x1b[33m[SELL]\x1b[0m /sellgui disabled so it does not fight with .sell over the same GUI');
        }
      } else {
        disable(sellSpec);
      }
      return isOn('autoSell');
    },

    /** Run a single sell cycle now (manual .sell). */
    async sellOnce(stateMgr = stateManager, proto = protocolClient) {
      return sellAction.runOnce(stateMgr, proto);
    },

    /** Run a single sell cycle now with full debug logging (.sell debug). */
    async sellDebug(stateMgr = stateManager, proto = protocolClient) {
      return sellAction.runOnce(stateMgr, proto, { debug: true });
    },

    /**
     * Start continuous `/ah sell <price>` loop (.ahsell <price>).
     * Force-disables GUI `/sell` autosell so it cannot dump the same stacks.
     * @param {number|string} price
     */
    setAhSell(price) {
      const r = ahSellAction.start(price);
      if (!r.ok) return r;
      // Hard-off GUI sell: autosell + event threshold would otherwise /sell the stacks.
      if (isOn('autoSell')) {
        disable(sellSpec);
        console.log('\x1b[33m[AHSELL]\x1b[0m Auto-sell (.sell) disabled so AH listings are not dumped via /sell');
      }
      if (sellGuiAction.session.active) {
        sellGuiAction.stop();
        disable(sellGuiSpec);
        console.log('\x1b[33m[AHSELL]\x1b[0m /sellgui disabled so it does not fight over the same GUI');
      }
      enable(ahSellSpec); // fire next tick
      return { ok: true, price: r.price, active: true, sellDisabled: true };
    },

    /** Stop the AH sell loop (.ahsell off). */
    stopAhSell() {
      ahSellAction.stop();
      disable(ahSellSpec);
      return { ok: true, active: false };
    },

    isAhSellOn() { return isOn('ahSell') && ahSellAction.session.active; },
    getAhSellStatus() { return ahSellAction.getStatus(); },

    /**
     * Turn the GUI-click-loop sell on/off (.sellgui / /sellgui). Requires
     * click slots to already be configured via setSellGuiClicks — turning
     * it on without any configured just logs a warning each cycle and does
     * nothing, it does not error out.
     */
    setSellGui(on) {
      if (on) {
        sellGuiAction.start();
        enable(sellGuiSpec, { defer: true });
        if (isOn('autoSell')) {
          disable(sellSpec);
          console.log('\x1b[33m[SELLGUI]\x1b[0m .sell disabled so it does not fight over the same GUI');
        }
        if (ahSellAction.session.active) {
          ahSellAction.stop();
          disable(ahSellSpec);
          console.log('\x1b[33m[SELLGUI]\x1b[0m .ahsell disabled so it does not fight over the same GUI');
        }
      } else {
        sellGuiAction.stop();
        disable(sellGuiSpec);
      }
      return isOn('sellGui') && sellGuiAction.session.active;
    },

    /** Configure (or reconfigure) the fixed slot sequence /sellgui clicks each cycle. */
    setSellGuiClicks(slots, delayMs) {
      return sellGuiAction.setClickSlots(slots, delayMs);
    },

    /**
     * Proactively validate a slot sequence against whatever GUI is
     * currently open — before saving it. Empty result means either no GUI
     * is open (can't validate yet, not necessarily wrong) or every slot
     * checks out.
     */
    validateSellGuiSlots(slots) {
      const oc = protocolClient.getOpenContainer?.();
      if (!oc) return { checked: false, warnings: [] };
      const warnings = [];
      for (const slot of slots) {
        const item = (oc.slots || [])[slot];
        if (isEmptySlot(item)) warnings.push(`Slot ${slot} is currently empty`);
      }
      return { checked: true, warnings };
    },

    isSellGuiOn() { return isOn('sellGui') && sellGuiAction.session.active; },
    getSellGuiConfig() {
      const s = sellGuiAction.session;
      return {
        clickSlots: s.clickSlots.slice(),
        delayMs: s.delayMs,
        consecutiveFailures: s.consecutiveFailures,
        totalCycles: s.totalCycles,
        totalSuccessCycles: s.totalSuccessCycles,
        totalItemsMoved: s.totalItemsMoved,
        lastSuccessAt: s.lastSuccessAt,
        lastError: s.lastError,
        lastErrorAt: s.lastErrorAt,
      };
    },

    /** control.js calls this once to get notified (for the logs channel) when /sellgui has failed several cycles in a row. */
    onSellGuiStuck(cb) { sellGuiAction.onConsecutiveFailureAlert(cb); },

    /** For /guiinfo and `.sellgui debug` — dump the currently-open GUI's slots. */
    sellGuiDebugDump() { return sellGuiAction.dumpOpenContainer(protocolClient); },

    // ── Macros ──────────────────────────────────────────────────────────────
    /** The macro engine (CRUD, parse helpers live in actions/macro.js). */
    macros: macroEngine,

    /** Run a saved macro once. Pauses the loop macro, runs, loop resumes after. */
    runMacro(name) { return macroEngine.runNow(name); },

    /** Start looping a saved macro every intervalMs. Survives reconnects. */
    startMacroLoop(name, intervalMs) {
      const r = macroEngine.armLoop(name, intervalMs);
      if (!r.ok) return r;
      enable(makeMacroLoopSpec(), { defer: false });
      return r;
    },

    /** Stop the loop macro (saved macros are kept). */
    stopMacroLoop() {
      const was = macroEngine.disarmLoop();
      disable({ name: 'macroLoop' });
      return { ok: true, wasLooping: was };
    },

    /** Stop everything macro-related: the loop AND any run in flight. */
    stopAllMacros() {
      const was = macroEngine.disarmLoop();
      disable({ name: 'macroLoop' });
      macroEngine.cancelAll('stopped by user');
      return { ok: true, wasLooping: was };
    },

    isMacroLoopOn() { return macroEngine.isLoopArmed(); },

    /**
     * Run `fn` with priority over the loop macro: the loop pauses (an
     * in-flight iteration is cancelled), `fn` runs, then the loop resumes by
     * itself. Used by /guiclick so a manual click never fights the loop.
     */
    runExclusive(label, fn) { return macroEngine.interrupt(label, fn); },

    /**
     * One-off manual click on whatever GUI is currently open — for things
     * like a /tpa accept/deny confirmation menu. Not part of any loop;
     * fires once and returns the result. Pass { dryRun: true } to confirm
     * what WOULD be clicked without actually clicking it. (/guiclick)
     */
    async guiClick(slot, opts) {
      // A dry run only inspects — it must never pause the loop macro.
      // noInterrupt: the caller already holds runExclusive() (e.g. /guiclick running a
      // command first) — interrupting again here would queue behind itself.
      if (opts?.dryRun || opts?.noInterrupt) return sellGuiAction.clickSlotOnce(protocolClient, slot, opts);
      return macroEngine.interrupt('/guiclick', () => sellGuiAction.clickSlotOnce(protocolClient, slot, opts));
    },

    /**
     * Use (right-click) an item from the PLAYER inventory, slot 0-35 —
     * e.g. a server-selector compass. Slots 9-35 are moved to the hotbar
     * first. Same pause-the-loop behaviour as guiClick. (/guiclick action:inv)
     */
    async invClick(slot, opts) {
      const run = () => invClickAction.useInventorySlot(protocolClient, stateManager, slot, opts);
      if (opts?.dryRun || opts?.noInterrupt) return run();
      return macroEngine.interrupt('/guiclick inv', run);
    },

    /** Non-empty player inventory slots (for /inv and autocomplete). */
    inventoryDump() { return invClickAction.inventoryDump(stateManager); },

    isHitOn() { return isOn('autoHit'); },
    isEatOn() { return isOn('autoEat'); },
    isSellOn() { return isOn('autoSell'); },

    getStatus() {
      const ah = ahSellAction.getStatus();
      return {
        running:     scheduler.isRunning(),
        hit:         isOn('autoHit'),
        eat:         isOn('autoEat'),
        sell:        isOn('autoSell'),
        ahSell:      ah.active,
        ahSellPrice: ah.price,
        ahSold:      ah.sold,
        ahLimitWaitMs: ah.limitWaitMs,
        // Report the INTENT (session.active), not scheduler registration — the
        // 15-minute safety restart briefly unregisters the spec, which used to
        // flash this as OFF while the loop was really on.
        sellGui:      sellGuiAction.session.active,
        sellGuiClickSlots: sellGuiAction.session.clickSlots.slice(),
        sellGuiDelayMs:    sellGuiAction.session.delayMs,
        eating:      ctx.eating,
        // ctx.selling doubles as the shared "GUI in use" lock; a macro holding
        // it is not a sell cycle, so don't report it as one.
        selling:     ctx.selling && !ctx.macroBusy,
        macro:       macroEngine.getStatus(),
        hitSlot:     hitSpec.slot,
        hitInterval: hitSpec.interval,
        eatSlot:     eatSpec.slot,
        eatInterval: eatSpec.interval,
        eatDuration: eatSpec.durationMs,
        sellInterval: sellSpec.interval,
        sellThreshold,
      };
    },

    /** Called on spawn — auto-registers whatever the config enabled. */
    start() {
      if (hitCfg.enabled)  enable(hitSpec);                  // hit starts firing right away
      if (eatCfg.enabled)  enable(eatSpec, { defer: true });  // first eat deferred one interval
      if (sellCfg.enabled) enable(sellSpec, { defer: true }); // first sell deferred one interval
      // Auto-start the AH sell loop from config — no console interaction needed.
      // Set actions.ahSell.enabled = true and actions.ahSell.price in the config.
      // Safe on reconnect: only (re)inits the session when not already running.
      if (ahSellCfg.enabled && !ahSellAction.session.active) {
        const r = ahSellAction.start(ahSellCfg.price);
        if (r.ok) console.log(`\x1b[32m[AHSELL]\x1b[0m auto-started from config @ $${ahSellCfg.price}`);
        else console.log(`\x1b[31m[AHSELL]\x1b[0m config auto-start failed: ${r.error} — set a numeric actions.ahSell.price`);
      }
      // Resume AH sell after reconnect (or the config auto-start above) if active.
      if (ahSellAction.session.active) enable(ahSellSpec);
      // Resume /sellgui after reconnect if it was on before the disconnect —
      // this is what makes it survive a disconnect/reconnect cycle (including
      // one triggered by /setjoincommand's post-reconnect auto-run).
      if (sellGuiAction.session.active) enable(sellGuiSpec, { defer: true });
      // Resume the loop macro after a reconnect / process restart.
      if (macroEngine.isLoopArmed()) enable(makeMacroLoopSpec(), { defer: true });
      // BUG FIX: stop() halts the scheduler but keeps runtime-enabled actions
      // (.hit / .eat / .sell turned on by hand) registered. Nothing here
      // restarted it unless a config-enabled action happened to call enable(),
      // so after a reconnect those features still reported ON while never
      // firing again. Revive the scheduler whenever anything is registered.
      if (scheduler.actions.size > 0 && !scheduler.isRunning()) scheduler.start();
    },

    /** Called on disconnect / shutdown. */
    stop() {
      scheduler.stop();
      ctx.eating = false;
      ctx.selling = false;
      protocolClient?.setUsingItem?.(false);
      macroEngine.cancelAll('disconnected'); // the loop itself stays armed
      // Keep ahSell/sellGui session.active so start() re-arms them after reconnect.
    },

    isActive() { return scheduler.isRunning(); },
  };
}

module.exports = {
  createAutomation,
  AutomationManager,
  Scheduler,
  CooldownTracker,
};
