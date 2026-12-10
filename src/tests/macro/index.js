'use strict';

/**
 * tests/macro/index.js — macro engine, parser, loop-pause/resume, status,
 * autocomplete suggestions and the /macro command handler (all offline).
 */

const assert = require('assert');
const EventEmitter = require('events');

const Macro = require('../../automation/actions/macro');
const { createMacroEngine } = Macro;
const { createSellGui } = require('../../automation/actions/sell_gui');
const { createAutomation } = require('../../automation');
const macroCmds = require('../../discord/macro_commands');
const sessionsStore = require('../../discord/sessions_store');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = () => {};

function item(nid, name, count = 1, stack = 7) {
  return {
    network_id: nid, count, stack_id: stack,
    extra: { nbt: { nbt: { value: { display: { value: { Name: { value: name } } } } } } },
  };
}

/** A fake Bedrock client with just the surface the macro engine touches. */
class MockProtocol extends EventEmitter {
  constructor() {
    super();
    this.connected = true;
    this.oc = null;
    this.calls = [];
    this.guiOnCommand = { '/sell': () => [item(1, 'Sell All'), item(2, 'Back')] };
    this.openDelayMs = 20;
    this.dropAcks = false;
    this._req = -1;
  }
  isConnected() { return this.connected; }
  getOpenContainer() { return this.oc; }
  async sendCommand(c) {
    this.calls.push(['cmd', c]);
    const mk = this.guiOnCommand[c];
    if (mk) {
      setTimeout(() => {
        const slots = []; mk().forEach((it, i) => { slots[13 + i * 9] = it; });   // 13, 22, ...
        this.oc = { windowId: 3, windowType: 'container', openedAt: Date.now(), slots };
        this.emit('containerOpen', this.oc);
      }, this.openDelayMs);
    }
  }
  async sendChat(m) { this.calls.push(['say', m]); }
  async closeContainer() { this.calls.push(['close']); this.oc = null; return true; }
  async sendItemStackRequest(actions) {
    const id = this._req; this._req -= 2;
    this.calls.push(['isr', actions[0].type_id, actions[0].source?.slot, actions[0].destination?.slot]);
    if (!this.dropAcks) setTimeout(() => this.emit('itemStackResponse', { responses: [{ request_id: id, status: 'ok' }] }), 5);
    return id;
  }
  of(kind) { return this.calls.filter((c) => c[0] === kind); }
}

function makeEngine({ resumeLoop = quiet, cfg = {}, inventory } = {}) {
  const protocol = new MockProtocol();
  const ctx = { eating: false, selling: false, macroBusy: false };
  const state = {
    isPlaying: () => true,
    inventory: { slots: inventory || [item(10, 'Dirt', 64), null, item(11, 'Stone', 32)] },
  };
  const config = { automation: { actions: { macro: { guiLockWaitMs: 300, clickRetries: 2, ...cfg } } } };
  const sellGui = createSellGui({ ctx, config, log: quiet });
  const engine = createMacroEngine({ ctx, protocol, state, sellGui, config, log: quiet, resumeLoop });
  return { engine, protocol, ctx, state };
}

function fakeInteraction(sub, strings = {}, ints = {}, focused = null) {
  const replies = [];
  const i = {
    replies,
    deferred: false,
    options: {
      getSubcommand: () => sub,
      getString: (n) => (strings[n] === undefined ? null : strings[n]),
      getInteger: (n) => (ints[n] === undefined ? null : ints[n]),
      getFocused: () => focused,
    },
    deferReply: async () => { i.deferred = true; },
  };
  return i;
}

async function callHandler(sub, strings, ints, bot) {
  const interaction = fakeInteraction(sub, strings, ints);
  const out = [];
  await macroCmds.handleMacro({
    interaction, bot, sessionId: 'bot1',
    safeReply: async (p) => out.push(typeof p === 'string' ? p : p.content),
  });
  return { out: out.join('\n'), interaction };
}

const tests = {
  // ── parser ────────────────────────────────────────────────────────────────
  'parse: click / multi-click / wait units': () => {
    assert.deepStrictEqual(Macro.parseStep('click 13').steps, [{ type: 'click', slot: 13 }]);
    assert.deepStrictEqual(Macro.parseStep('click 13, 0 22').steps.map((s) => s.slot), [13, 0, 22]);
    assert.strictEqual(Macro.parseStep('wait 2s').steps[0].ms, 2000);
    assert.strictEqual(Macro.parseStep('wait 1.5s').steps[0].ms, 1500);
    assert.strictEqual(Macro.parseStep('wait 500ms').steps[0].ms, 500);
    assert.strictEqual(Macro.parseStep('wait').steps[0].ms, 1000);
  },

  'parse: bare /command, cmd, open expands to cmd+waitgui': () => {
    assert.deepStrictEqual(Macro.parseStep('/sell').steps, [{ type: 'cmd', text: '/sell' }]);
    assert.deepStrictEqual(Macro.parseStep('cmd sell').steps, [{ type: 'cmd', text: '/sell' }]);
    const o = Macro.parseStep('open /ah').steps;
    assert.deepStrictEqual(o.map((s) => s.type), ['cmd', 'waitgui']);
  },

  'parse: "inv put", "gui close", aliases': () => {
    assert.deepStrictEqual(Macro.parseStep('inv put').steps, [{ type: 'put' }]);
    assert.deepStrictEqual(Macro.parseStep('inv put 5').steps, [{ type: 'put', slot: 5 }]);
    assert.deepStrictEqual(Macro.parseStep('gui close').steps, [{ type: 'close' }]);
    assert.deepStrictEqual(Macro.parseStep('esc').steps, [{ type: 'close' }]);
    assert.deepStrictEqual(Macro.parseStep('sleep 3s').steps, [{ type: 'wait', ms: 3000 }]);
    assert.strictEqual(Macro.parseStep('gui wait 3s').steps[0].type, 'waitgui');
  },

  'parse: bad input gives a helpful error, never throws': () => {
    for (const bad of ['', 'click', 'click abc', 'click 999', 'wait banana', 'wait 99999m', 'put 99', 'fly', 'say', 'cmd', 'clickname']) {
      const r = Macro.parseStep(bad);
      assert.strictEqual(r.ok, false, `"${bad}" should be rejected`);
      assert(r.error && r.error.length > 3);
    }
  },

  'parseScript: pipes / semicolons / newlines, error names the step': () => {
    const r = Macro.parseScript('open /sell | put\nclick 13; wait 1s | close');
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.steps.map((s) => s.type), ['cmd', 'waitgui', 'put', 'click', 'wait', 'close']);
    const bad = Macro.parseScript('click 1 | wait nope | close');
    assert.strictEqual(bad.ok, false);
    assert(/Step 2/.test(bad.error));
  },

  'stepToText round-trips through parseStep': () => {
    const script = 'cmd /sell | waitgui 6000 | put | put 4 | click 13 | clickname Sell All | wait 750 | say hello there | close';
    const steps = Macro.parseScript(script).steps;
    const again = Macro.parseScript(steps.map(Macro.stepToText).join(' | ')).steps;
    assert.deepStrictEqual(again, steps);
  },

  'suggestNext follows the last step': () => {
    assert(Macro.suggestNext([{ type: 'cmd', text: '/sell' }]).includes('waitgui'));
    assert(Macro.suggestNext([{ type: 'waitgui', ms: 1 }]).includes('put'));
    assert(Macro.suggestNext([{ type: 'click', slot: 1 }]).includes('wait 1000'));
    assert(Macro.suggestNext([], { guiOpen: true }).includes('click <slot>'));
    assert(Macro.suggestNext([], { guiOpen: false }).some((x) => x.startsWith('open')));
  },

  // ── CRUD / persistence ───────────────────────────────────────────────────
  'crud: add, undo, delstep, delete, name rules': () => {
    const { engine } = makeEngine();
    assert.strictEqual(engine.addSteps('bad name!', [{ type: 'close' }]).ok, false);
    const a = engine.addSteps('Sell1', [{ type: 'click', slot: 1 }]);
    assert.strictEqual(a.created, true);
    assert.strictEqual(a.name, 'sell1');
    engine.addSteps('sell1', [{ type: 'wait', ms: 10 }, { type: 'close' }]);
    assert.strictEqual(engine.getMacro('SELL1').steps.length, 3);
    assert.strictEqual(engine.undoStep('sell1').removed.type, 'close');
    assert.strictEqual(engine.deleteStep('sell1', 1).removed.type, 'click');
    assert.strictEqual(engine.deleteStep('sell1', 9).ok, false);
    assert.strictEqual(engine.deleteMacro('sell1').ok, true);
    assert.strictEqual(engine.getMacro('sell1'), null);
  },

  'persistence: export → import round trip + onChange fires': () => {
    const a = makeEngine().engine;
    let changes = 0;
    a.onChange(() => changes++);
    a.addSteps('m1', Macro.parseScript('open /sell | put | click 13 | close').steps);
    assert(changes >= 1);
    const saved = JSON.parse(JSON.stringify(a.exportState())); // like sessions.json
    const b = makeEngine().engine;
    b.importState(saved);
    assert.deepStrictEqual(b.getMacro('m1').steps, a.getMacro('m1').steps);
  },

  'persistence: import ignores junk and clamps bad loop interval': () => {
    const { engine } = makeEngine();
    engine.importState({ macros: { 'bad name': { steps: [] }, ok: { steps: [{ type: 'close' }, null, { nope: 1 }] }, x: 5 }, loop: { enabled: true, name: 'ok', intervalMs: 3 } });
    assert.strictEqual(engine.getMacro('ok').steps.length, 1);
    assert.strictEqual(engine.getMacro('bad name'), null);
    assert.strictEqual(engine.isLoopArmed(), true);
    assert.strictEqual(engine.getLoopIntervalMs(), 5000);
  },

  'sessions_store: macroState saved and normalised for old sessions': () => {
    let data = { sessions: { s1: { account: 'a' } }, logsChannelId: null };
    data = sessionsStore.setMacroState(data, 's1', { macros: { a: { steps: [] } }, loop: { enabled: false, name: '', intervalMs: 5000 } });
    assert(data.sessions.s1.macroState.macros.a);
    assert.strictEqual(sessionsStore.setMacroState(data, 'nope', {}), data);
  },

  // ── running ───────────────────────────────────────────────────────────────
  'run: full sell-style macro executes every step in order': async () => {
    const { engine, protocol, ctx } = makeEngine();
    engine.setScript('sell', Macro.parseScript('open /sell | put | click 13 | wait 20 | close').steps);
    const r = await engine.runNow('sell');
    assert.strictEqual(r.ok, true, r.error);
    assert.strictEqual(r.steps, 6);
    assert.deepStrictEqual(protocol.of('cmd'), [['cmd', '/sell']]);
    const moves = protocol.of('isr').filter((c) => c[1] === 'place');
    assert.strictEqual(moves.length, 2, 'two non-empty inventory stacks moved into the GUI');
    assert.strictEqual(protocol.of('isr').filter((c) => c[1] === 'take').length, 1, 'one GUI click');
    assert.strictEqual(protocol.of('close').length, 1);
    assert.strictEqual(ctx.selling, false, 'GUI lock released');
    assert.strictEqual(ctx.macroBusy, false);
    assert.strictEqual(engine.getStatus().lastRun.ok, true);
  },

  'run: put never places items into slots that are already occupied': async () => {
    const { engine, protocol } = makeEngine();
    engine.setScript('p', Macro.parseScript('open /sell | put').steps);
    await engine.runNow('p');
    const dests = protocol.of('isr').map((c) => c[3]);
    assert(!dests.includes(13), 'slot 13 holds the Sell button — must not be a destination');
  },

  'run: clickname finds the slot by item name': async () => {
    const { engine, protocol } = makeEngine();
    engine.setScript('n', Macro.parseScript('open /sell | clickname sell all').steps);
    const r = await engine.runNow('n');
    assert.strictEqual(r.ok, true, r.error);
    const take = protocol.of('isr').find((c) => c[1] === 'take');
    assert.strictEqual(take[2], 13);
  },

  'run: click on an empty slot fails with the step number and stops': async () => {
    const { engine, protocol, ctx } = makeEngine();
    engine.setScript('bad', Macro.parseScript('open /sell | click 40 | say never').steps);
    const r = await engine.runNow('bad');
    assert.strictEqual(r.ok, false);
    assert(/step 3/.test(r.error) && /empty/i.test(r.error), r.error);
    assert.strictEqual(protocol.of('say').length, 0, 'later steps must not run after a failure');
    assert.strictEqual(ctx.selling, false);
    assert.strictEqual(engine.getStatus().lastRun.ok, false);
  },

  'run: waitgui times out cleanly when nothing opens': async () => {
    const { engine, protocol } = makeEngine();
    protocol.guiOnCommand = {};
    engine.setScript('w', [{ type: 'cmd', text: '/nothing' }, { type: 'waitgui', ms: 150 }]);
    const r = await engine.runNow('w');
    assert.strictEqual(r.ok, false);
    assert(/GUI did not open/.test(r.error));
  },

  'run: say / cmd / wait / close need no GUI': async () => {
    const { engine, protocol } = makeEngine();
    engine.setScript('misc', Macro.parseScript('say hi | cmd /bal | wait 10 | close').steps);
    assert.strictEqual((await engine.runNow('misc')).ok, true);
    assert.deepStrictEqual(protocol.of('say'), [['say', 'hi']]);
  },

  'run: unknown / empty macro and not-in-game are reported, not thrown': async () => {
    const { engine, state } = makeEngine();
    assert.strictEqual((await engine.runNow('ghost')).ok, false);
    engine.addSteps('empty', []);
    engine.setScript('x', [{ type: 'close' }]);
    state.isPlaying = () => false;
    assert(/Not in the game/.test((await engine.runNow('x')).error));
  },

  'run: GUI lock held by another cycle is never released by a blocked macro': async () => {
    const { engine, ctx } = makeEngine();
    engine.setScript('x', [{ type: 'close' }]);
    ctx.selling = true;                        // e.g. a sell cycle is mid-flight
    const r = await engine.runNow('x');
    assert.strictEqual(r.ok, false);
    assert(/GUI busy/.test(r.error));
    assert.strictEqual(ctx.selling, true, 'must NOT clear the other cycle\'s lock');
  },

  'run: disconnect mid-macro aborts instead of hanging': async () => {
    const { engine, protocol } = makeEngine();
    engine.setScript('d', [{ type: 'wait', ms: 50 }, { type: 'say', text: 'x' }]);
    const p = engine.runNow('d');
    await sleep(10);
    protocol.connected = false;
    const r = await p;
    assert.strictEqual(r.ok, false);
    assert(/Disconnected/.test(r.error));
  },

  'run: cancelAll stops an in-flight macro promptly': async () => {
    const { engine } = makeEngine();
    engine.setScript('long', [{ type: 'wait', ms: 5000 }]);
    const t0 = Date.now();
    const p = engine.runNow('long');
    await sleep(30);
    assert.strictEqual(engine.getStatus().running, true);
    engine.cancelAll('test');
    const r = await p;
    assert.strictEqual(r.cancelled, true);
    assert(Date.now() - t0 < 1000);
    assert.strictEqual(engine.getStatus().running, false);
  },

  // ── loop + priority ──────────────────────────────────────────────────────
  'loop: arm validates, loopTick counts iterations, disarm stops it': async () => {
    const { engine } = makeEngine();
    assert.strictEqual(engine.armLoop('nope', 5000).ok, false);
    engine.setScript('l', [{ type: 'say', text: 'tick' }]);
    assert.strictEqual(engine.armLoop('l', 500).ok, false, 'interval < 1s rejected');
    assert.strictEqual(engine.armLoop('l', 1000).ok, true);
    assert.strictEqual(engine.loopCondition({ isPlaying: () => true }), true);
    await engine.loopTick(); await engine.loopTick();
    const st = engine.getStatus();
    assert.strictEqual(st.loopIterations, 2);
    assert.strictEqual(st.loopOkIterations, 2);
    engine.disarmLoop();
    assert.strictEqual(engine.loopCondition({ isPlaying: () => true }), false);
  },

  'loop: failures are counted and the stuck alert fires once': async () => {
    const { engine } = makeEngine({ cfg: { alertAfterFailures: 2 } });
    const alerts = [];
    engine.onLoopStuck((m) => alerts.push(m));
    engine.setScript('f', [{ type: 'click', slot: 50 }]);
    engine.armLoop('f', 1000);
    for (let i = 0; i < 4; i++) await engine.loopTick();
    assert.strictEqual(alerts.length, 1);
    assert(engine.getStatus().loopLastError);
  },

  'PRIORITY: manual macro pauses the loop, runs, and the loop resumes': async () => {
    let resumed = 0;
    const { engine, protocol } = makeEngine({ resumeLoop: () => { resumed++; } });
    engine.setScript('loopm', [{ type: 'say', text: 'loop-start' }, { type: 'wait', ms: 4000 }, { type: 'say', text: 'loop-end' }]);
    engine.setScript('manual', [{ type: 'say', text: 'manual-ran' }]);
    engine.armLoop('loopm', 1000);

    const iteration = engine.loopTick();           // a loop iteration is now mid-wait
    await sleep(40);
    assert.strictEqual(engine.getStatus().runMode, 'loop');

    const t0 = Date.now();
    const manual = engine.runNow('manual');
    await sleep(60);
    assert.strictEqual(engine.getStatus().loopPausedFor, 'macro manual', 'status shows the loop is paused and why');
    assert.strictEqual(engine.loopCondition({ isPlaying: () => true }), false, 'scheduler must not start new loop runs while paused');

    const r = await manual;
    await iteration;
    assert.strictEqual(r.ok, true);
    assert(Date.now() - t0 < 2500, 'the in-flight loop iteration was cancelled, not waited out');
    const said = protocol.of('say').map((c) => c[1]);
    assert(said.includes('manual-ran'));
    assert(!said.includes('loop-end'), 'cancelled iteration must not finish its remaining steps');
    assert.strictEqual(resumed, 1, 'loop resume requested exactly once');
    assert.strictEqual(engine.getStatus().loopPausedFor, null);
    assert.strictEqual(engine.isLoopArmed(), true, 'loop is still armed');
    assert.strictEqual(engine.loopCondition({ isPlaying: () => true }), true, 'loop may run again');
    assert.strictEqual(engine.getStatus().loopLastError, null, 'an interrupted iteration is not counted as a failure');
  },

  'PRIORITY: an interrupted loop iteration closes the GUI it left open': async () => {
    const { engine, protocol } = makeEngine();
    engine.setScript('lm', Macro.parseScript('open /sell | wait 4000').steps);
    engine.setScript('m2', [{ type: 'say', text: 'm2' }]);
    engine.armLoop('lm', 1000);
    const it = engine.loopTick();
    await sleep(120);
    assert(protocol.getOpenContainer(), 'loop macro opened the GUI');
    await engine.runNow('m2');
    await it;
    assert(protocol.of('close').length >= 1, 'GUI closed before the manual macro ran');
  },

  'PRIORITY: two queued manual runs → loop resumes once, after both': async () => {
    let resumed = 0;
    const { engine, protocol } = makeEngine({ resumeLoop: () => { resumed++; } });
    engine.setScript('a', [{ type: 'say', text: 'A' }, { type: 'wait', ms: 80 }]);
    engine.setScript('b', [{ type: 'say', text: 'B' }]);
    engine.setScript('lp', [{ type: 'say', text: 'L' }]);
    engine.armLoop('lp', 1000);
    const pa = engine.runNow('a');
    const pb = engine.runNow('b');
    await sleep(20);
    assert.strictEqual(engine.loopCondition({ isPlaying: () => true }), false);
    await Promise.all([pa, pb]);
    assert.deepStrictEqual(protocol.of('say').map((c) => c[1]), ['A', 'B'], 'runs are serialised, never overlapping');
    assert.strictEqual(resumed, 1);
  },

  'PRIORITY: runExclusive pauses + resumes around arbitrary work (/guiclick)': async () => {
    let resumed = 0;
    const { engine } = makeEngine({ resumeLoop: () => { resumed++; } });
    engine.setScript('lp', [{ type: 'say', text: 'L' }]);
    engine.armLoop('lp', 1000);
    let during = null;
    const out = await engine.interrupt('/guiclick', async () => { during = engine.getStatus().loopPausedFor; return 42; });
    assert.strictEqual(out, 42);
    assert.strictEqual(during, '/guiclick');
    assert.strictEqual(resumed, 1);
  },

  'PRIORITY: if the interrupting task throws, the loop still resumes': async () => {
    let resumed = 0;
    const { engine } = makeEngine({ resumeLoop: () => { resumed++; } });
    engine.setScript('lp', [{ type: 'say', text: 'L' }]);
    engine.armLoop('lp', 1000);
    await assert.rejects(() => engine.interrupt('x', async () => { throw new Error('boom'); }), /boom/);
    assert.strictEqual(resumed, 1);
    assert.strictEqual(engine.getStatus().loopPausedFor, null);
  },

  // ── status text ──────────────────────────────────────────────────────────
  'status lines: idle / running / paused / armed / looping / last run': () => {
    const base = { count: 2, names: ['a', 'b'], running: false, runName: null, runMode: null, stepIndex: 0, stepTotal: 0, loopArmed: false, loopName: '', loopIntervalMs: 5000, loopPausedFor: null, loopIterations: 0, loopOkIterations: 0, loopLastError: null, lastRun: null };
    assert(/idle — 2 saved \[a, b\]/.test(macroCmds.macroStatusLines(base)[0]));
    assert(/RUNNING "a" — step 2\/5/.test(macroCmds.macroStatusLines({ ...base, running: true, runName: 'a', stepIndex: 2, stepTotal: 5 })[0]));
    const looping = macroCmds.macroStatusLines({ ...base, loopArmed: true, loopName: 'a', loopIterations: 4, loopOkIterations: 3 }, { schedulerRunning: true });
    assert(looping.some((l) => /🟢 LOOP "a" every 5s — 3\/4 runs ok/.test(l)));
    const paused = macroCmds.macroStatusLines({ ...base, loopArmed: true, loopName: 'a', loopPausedFor: 'macro b' }, { schedulerRunning: true });
    assert(paused.some((l) => /PAUSED for macro b/.test(l)));
    const armed = macroCmds.macroStatusLines({ ...base, loopArmed: true, loopName: 'a' }, { schedulerRunning: false });
    assert(armed.some((l) => /ARMED/.test(l)) && !armed.some((l) => /🟢 LOOP/.test(l)), 'not-running scheduler must not claim the loop is ON');
    const last = macroCmds.macroStatusLines({ ...base, lastRun: { name: 'a', ok: false, cancelled: false, steps: 1, total: 3, at: Date.now(), error: 'step 2 failed' } });
    assert(last.some((l) => /Last run: "a" ❌ 1\/3 steps/.test(l)));
  },

  // ── automation integration ───────────────────────────────────────────────
  'automation: loop is registered, survives stop()/start(), and is status-accurate': async () => {
    const protocol = new MockProtocol();
    const state = Object.assign(new EventEmitter(), { isPlaying: () => true, inventory: { slots: [] } });
    const auto = createAutomation({ automation: { tickMs: 20, actions: { macro: { guiLockWaitMs: 300 } } } }, state, protocol);
    try {
      auto.macros.setScript('lp', [{ type: 'say', text: 'L' }]);
      assert.strictEqual(auto.startMacroLoop('lp', 1000).ok, true);
      assert.strictEqual(auto.getStatus().macro.loopArmed, true);
      assert.strictEqual(auto.isActive(), true);
      await sleep(120);
      assert(protocol.of('say').length >= 1, 'loop ran through the scheduler');

      auto.stop();                                   // disconnect
      assert.strictEqual(auto.isActive(), false);
      assert.strictEqual(auto.getStatus().macro.loopArmed, true, 'armed state is kept across a disconnect');
      auto.start();                                  // reconnect
      assert.strictEqual(auto.isActive(), true, 'scheduler restarted so the loop resumes');

      auto.stopAllMacros();
      assert.strictEqual(auto.getStatus().macro.loopArmed, false);
    } finally { auto.stop(); }
  },

  'automation BUG FIX: runtime-enabled .hit survives a reconnect (stop → start)': async () => {
    const protocol = new MockProtocol();
    const state = Object.assign(new EventEmitter(), { isPlaying: () => true, inventory: { slots: [] } });
    const auto = createAutomation({ automation: { tickMs: 20, actions: {} } }, state, protocol);
    try {
      auto.setHit(true);
      assert.strictEqual(auto.isActive(), true);
      auto.stop();
      assert.strictEqual(auto.isActive(), false);
      auto.start();
      assert.strictEqual(auto.isActive(), true, 'before the fix the scheduler stayed dead while status still said ON');
      assert.strictEqual(auto.getStatus().hit, true);
    } finally { auto.stop(); }
  },

  'automation: sellGui status reflects intent, not scheduler registration': () => {
    const protocol = new MockProtocol();
    const state = Object.assign(new EventEmitter(), { isPlaying: () => true, inventory: { slots: [] } });
    const auto = createAutomation({ automation: { actions: {} } }, state, protocol);
    try {
      auto.setSellGuiClicks([13], 100);
      auto.setSellGui(true);
      assert.strictEqual(auto.getStatus().sellGui, true);
      auto.stop();
      assert.strictEqual(auto.getStatus().sellGui, true, 'still ON (armed) across a disconnect');
      auto.setSellGui(false);
      assert.strictEqual(auto.getStatus().sellGui, false);
    } finally { auto.stop(); }
  },

  'automation: a macro holding the GUI lock is not reported as "selling"': async () => {
    const protocol = new MockProtocol();
    const state = Object.assign(new EventEmitter(), { isPlaying: () => true, inventory: { slots: [] } });
    const auto = createAutomation({ automation: { actions: {} } }, state, protocol);
    try {
      auto.macros.setScript('slow', [{ type: 'wait', ms: 300 }]);
      const p = auto.runMacro('slow');
      await sleep(40);
      const st = auto.getStatus();
      assert.strictEqual(st.macro.running, true);
      assert.strictEqual(st.selling, false);
      await p;
    } finally { auto.stop(); }
  },

  'automation: guiClick (non-dry) pauses/resumes the loop; noInterrupt inside runExclusive does not deadlock': async () => {
    const protocol = new MockProtocol();
    protocol.oc = { windowId: 1, windowType: 'container', openedAt: Date.now(), slots: [item(1, 'Accept')] };
    const state = Object.assign(new EventEmitter(), { isPlaying: () => true, inventory: { slots: [] } });
    const auto = createAutomation({ automation: { actions: {} } }, state, protocol);
    try {
      const r1 = await auto.guiClick(0, {});
      assert.strictEqual(r1.ok, true);
      const r2 = await Promise.race([
        auto.runExclusive('/guiclick', () => auto.guiClick(0, { noInterrupt: true })),
        sleep(2000).then(() => 'DEADLOCK'),
      ]);
      assert.notStrictEqual(r2, 'DEADLOCK');
      assert.strictEqual(r2.ok, true);
      const dry = await auto.guiClick(0, { dryRun: true });
      assert.strictEqual(dry.dryRun, true);
    } finally { auto.stop(); }
  },

  // ── Discord: builder, autocomplete, handler ──────────────────────────────
  'discord: /macro builds into valid JSON with every subcommand': () => {
    const sessionOpt = (o) => o.setName('session').setDescription('s').setRequired(false).setAutocomplete(true);
    const json = macroCmds.buildMacroCommand(sessionOpt).toJSON();
    const subs = json.options.map((o) => o.name);
    for (const s of ['add', 'script', 'show', 'list', 'undo', 'delstep', 'delete', 'run', 'loop', 'stop', 'status']) assert(subs.includes(s), `missing /macro ${s}`);
    for (const sub of json.options) {
      let seenOptional = false;
      for (const o of sub.options || []) {
        if (!o.required) seenOptional = true;
        else assert(!seenOptional, `/macro ${sub.name}: required option "${o.name}" after an optional one`);
      }
    }
    const add = json.options.find((o) => o.name === 'add');
    for (const n of ['name', 'action', 'value']) assert(add.options.find((o) => o.name === n).autocomplete === true, `/macro add ${n} must autocomplete`);
  },

  'autocomplete: action list puts the context-aware next step first': () => {
    const { engine } = makeEngine();
    engine.addSteps('m', [{ type: 'cmd', text: '/sell' }]);
    const bot = { automation: { macros: engine, sellGuiDebugDump: () => ({ open: false, slots: [] }) } };
    const choices = macroCmds.macroAutocomplete(fakeInteraction('add', { name: 'm' }, {}, { name: 'action', value: '' }), bot);
    assert(choices.length >= 8 && choices.length <= 25);
    assert(/^⭐ waitgui/.test(choices[0].name), `expected waitgui first after a cmd step, got "${choices[0].name}"`);
    for (const c of choices) assert(c.name.length <= 100 && c.value.length <= 100);
    const filtered = macroCmds.macroAutocomplete(fakeInteraction('add', { name: 'm' }, {}, { name: 'action', value: 'cl' }), bot);
    assert(filtered.every((c) => /cl/i.test(c.name)));
  },

  'autocomplete: click suggestions list the REAL slots of the open GUI': () => {
    const { engine } = makeEngine();
    const dump = { open: true, slots: [{ slot: 13, name: 'x', label: '§aSell All', count: 1 }, { slot: 22, name: 'y', label: 'Back', count: 2 }] };
    const bot = { automation: { macros: engine, sellGuiDebugDump: () => dump } };
    const ch = macroCmds.macroAutocomplete(fakeInteraction('add', { action: 'click' }, {}, { name: 'value', value: '' }), bot);
    assert.deepStrictEqual(ch.map((c) => c.value), ['13', '22']);
    assert(/Sell All/.test(ch[0].name) && !/§/.test(ch[0].name), 'colour codes stripped');
    assert(/×2/.test(ch[1].name));
    const typed = macroCmds.macroAutocomplete(fakeInteraction('add', { action: 'click' }, {}, { name: 'value', value: '40' }), bot);
    assert.strictEqual(typed[0].value, '40', 'a typed number is always offered');
  },

  'autocomplete: wait presets, commands, put slots, macro names': () => {
    const { engine } = makeEngine();
    engine.addSteps('alpha', [{ type: 'cmd', text: '/myserverwarp' }]);
    const inv = [{ network_id: 5, count: 3, name: 'cobblestone' }];
    const bot = { state: { inventory: { slots: inv } }, automation: { macros: engine, sellGuiDebugDump: () => ({ open: false, slots: [] }) } };
    const wait = macroCmds.macroAutocomplete(fakeInteraction('add', { action: 'wait' }, {}, { name: 'value', value: '' }), bot);
    assert(wait.some((c) => c.value === '1000'));
    const cmd = macroCmds.macroAutocomplete(fakeInteraction('add', { action: 'cmd' }, {}, { name: 'value', value: '' }), bot);
    assert(cmd[0].value === '/myserverwarp', 'commands you already used in macros come first');
    const typedCmd = macroCmds.macroAutocomplete(fakeInteraction('add', { action: 'cmd' }, {}, { name: 'value', value: 'pv' }), bot);
    assert.strictEqual(typedCmd[0].value, '/pv');
    const put = macroCmds.macroAutocomplete(fakeInteraction('add', { action: 'put' }, {}, { name: 'value', value: '' }), bot);
    assert.strictEqual(put[0].value, 'all');
    assert(put.some((c) => c.value === '0'));
    const names = macroCmds.macroAutocomplete(fakeInteraction('run', {}, {}, { name: 'name', value: 'alp' }), bot);
    assert.strictEqual(names[0].value, 'alpha');
    assert.deepStrictEqual(macroCmds.macroAutocomplete(fakeInteraction('add', { action: 'say' }, {}, { name: 'value', value: '' }), bot), []);
  },

  'handler: /macro add creates, shows steps, suggests the next step': async () => {
    const { engine, protocol } = makeEngine();
    const bot = { automation: { macros: engine, sellGuiDebugDump: () => ({ open: false, slots: [] }), runMacro: (n) => engine.runNow(n), isMacroLoopOn: () => false } };
    let r = await callHandler('add', { name: 'sell', action: 'open', value: '/sell' }, {}, bot);
    assert(/🆕/.test(r.out) && /macro \*\*sell\*\*/.test(r.out));
    assert(/run \/sell \+ wait for GUI/.test(r.out));
    assert(/Next you might add/.test(r.out) && /`put`/.test(r.out), 'after waitgui it suggests put/click');
    r = await callHandler('add', { name: 'sell', action: 'click 13' }, {}, bot);   // whole step typed into action
    assert(/➕/.test(r.out) && /click slot 13/.test(r.out));
    r = await callHandler('add', { name: 'sell', action: 'fly' }, {}, bot);
    assert(/Unknown action/.test(r.out) && /Actions:/.test(r.out));
    assert.strictEqual(engine.getMacro('sell').steps.length, 3);
    r = await callHandler('run', { name: 'sell' }, {}, bot);
    assert(/finished — 3\/3 steps/.test(r.out), r.out);
    assert(r.interaction.deferred, 'long-running /macro run defers the reply');
    assert.strictEqual(protocol.of('cmd').length, 1);
  },

  'handler: script / show / list / undo / delstep / delete': async () => {
    const { engine } = makeEngine();
    const bot = { automation: { macros: engine, sellGuiDebugDump: () => ({ open: false, slots: [] }), stopMacroLoop: () => {} } };
    let r = await callHandler('script', { name: 'x', steps: 'open /sell | put | click 13 | close' }, {}, bot);
    assert(/Created macro \*\*x\*\* on \*\*bot1\*\* \(5 steps\)/.test(r.out), r.out);
    r = await callHandler('show', { name: 'x' }, {}, bot);
    assert(/cmd \/sell \| waitgui 6000 \| put \| click 13 \| close/.test(r.out), 'copy-pasteable script line shown');
    r = await callHandler('list', {}, {}, bot);
    assert(/\*\*x\*\* — 5 steps/.test(r.out));
    r = await callHandler('undo', { name: 'x' }, {}, bot);
    assert(/Removed last step/.test(r.out));
    r = await callHandler('delstep', { name: 'x' }, { step: 1 }, bot);
    assert(/Removed step/.test(r.out));
    r = await callHandler('delete', { name: 'x' }, {}, bot);
    assert(/Deleted macro/.test(r.out));
    r = await callHandler('show', { name: 'x' }, {}, bot);
    assert(/No macro named/.test(r.out));
  },

  'handler: loop + stop + status through the real automation wiring': async () => {
    const protocol = new MockProtocol();
    const state = Object.assign(new EventEmitter(), { isPlaying: () => true, inventory: { slots: [] } });
    const auto = createAutomation({ automation: { tickMs: 20, actions: { macro: { guiLockWaitMs: 300 } } } }, state, protocol);
    const bot = { automation: auto };
    try {
      auto.macros.setScript('lp', [{ type: 'say', text: 'L' }]);
      let r = await callHandler('loop', { name: 'lp' }, { seconds: 2 }, bot);
      assert(/loop \*\*lp\*\* is now \*\*ON\*\*/.test(r.out), r.out);
      r = await callHandler('status', {}, {}, bot);
      assert(/LOOP "lp" every 2s|RUNNING "lp"/.test(r.out), r.out);
      r = await callHandler('stop', {}, {}, bot);
      assert(/stopped/.test(r.out));
      r = await callHandler('status', {}, {}, bot);
      assert(!/LOOP "lp"/.test(r.out));
      r = await callHandler('loop', { name: 'ghost' }, {}, bot);
      assert(/❌/.test(r.out));
    } finally { auto.stop(); }
  },

  // ── Button builder (/macro build) ────────────────────────────────────────
  'builder: panel renders valid Discord JSON, with real GUI slots in the dropdown': async () => {
    const protocol = new MockProtocol();
    protocol.oc = { windowId: 3, windowType: 'container', openedAt: Date.now(), slots: [] };
    protocol.oc.slots[13] = item(1, '§aSell All');
    protocol.oc.slots[22] = item(2, 'Back', 2);
    const state = Object.assign(new EventEmitter(), { isPlaying: () => true, inventory: { slots: [] } });
    const auto = createAutomation({ automation: { actions: {} } }, state, protocol);
    try {
      const bot = { automation: auto };
      const panel = macroCmds.renderPanel(bot, 'bot1', 'sell');
      for (const row of panel.components) row.toJSON();               // throws if Discord would reject it
      for (const e of panel.embeds) e.toJSON();
      const select = panel.components[0].toJSON().components[0];
      assert.deepStrictEqual(select.options.map((o) => o.value), ['13', '22']);
      assert(/Sell All/.test(select.options[0].label) && !/§/.test(select.options[0].label));
      assert.strictEqual(panel.components.length, 4);
      protocol.oc = null;
      const empty = macroCmds.renderPanel(bot, 'bot1', 'sell').components[0].toJSON().components[0];
      assert.strictEqual(empty.disabled, true, 'dropdown disabled when no GUI is open');
    } finally { auto.stop(); }
  },

  'builder: tapping a slot adds a click step AND runs it live; buttons add/undo/toggle': async () => {
    const protocol = new MockProtocol();
    protocol.oc = { windowId: 3, windowType: 'container', openedAt: Date.now(), slots: [] };
    protocol.oc.slots[13] = item(1, 'Sell All');
    const state = Object.assign(new EventEmitter(), { isPlaying: () => true, inventory: { slots: [item(10, 'Dirt', 5)] } });
    const auto = createAutomation({ automation: { actions: { macro: { guiLockWaitMs: 300 } } } }, state, protocol);
    const bot = { automation: auto };
    const fake = (action, extra = {}) => {
      const calls = { edits: [], modals: [], deferred: false };
      return {
        calls,
        customId: `mb|bot1|sell|${action}`,
        values: extra.values,
        fields: extra.text !== undefined ? { getTextInputValue: () => extra.text } : undefined,
        isButton: () => !!extra.button,
        deferUpdate: async () => { calls.deferred = true; },
        editReply: async (p) => { calls.edits.push(p); },
        showModal: async (m) => { calls.modals.push(m); },
        reply: async () => {},
      };
    };
    try {
      // dropdown tap → click step, executed live
      let i = fake('click', { values: ['13'] });
      await macroCmds.handleBuilderInteraction(i, { bot, sessionId: 'bot1' });
      assert.deepStrictEqual(auto.macros.getMacro('sell').steps, [{ type: 'click', slot: 13 }]);
      assert(protocol.of('isr').some((c) => c[1] === 'take' && c[2] === 13), 'the click really ran (live mode)');
      assert(i.calls.deferred && i.calls.edits.length === 1, 'acknowledged, then panel refreshed once');

      // buttons
      for (const [act, expect] of [['wait1', 'wait'], ['put', 'put'], ['close', 'close']]) {
        await macroCmds.handleBuilderInteraction(fake(act, { button: true }), { bot, sessionId: 'bot1' });
        const steps = auto.macros.getMacro('sell').steps;
        assert.strictEqual(steps[steps.length - 1].type, expect);
      }
      await macroCmds.handleBuilderInteraction(fake('undo', { button: true }), { bot, sessionId: 'bot1' });
      assert.strictEqual(auto.macros.getMacro('sell').steps.length, 3);

      // live OFF → recorded but NOT executed
      await macroCmds.handleBuilderInteraction(fake('live', { button: true }), { bot, sessionId: 'bot1' });
      const before = protocol.calls.length;
      await macroCmds.handleBuilderInteraction(fake('close', { button: true }), { bot, sessionId: 'bot1' });
      assert.strictEqual(protocol.calls.length, before, 'live off must not execute anything');
      assert.strictEqual(auto.macros.getMacro('sell').steps.length, 4);

      // modal buttons open a modal (as the first response, no defer)
      const mb = fake('open', { button: true });
      await macroCmds.handleBuilderInteraction(mb, { bot, sessionId: 'bot1' });
      assert.strictEqual(mb.calls.modals.length, 1);
      assert.strictEqual(mb.calls.deferred, false);
      mb.calls.modals[0].toJSON();

      // modal submit → open = cmd + waitgui
      await macroCmds.handleBuilderInteraction(fake('openm', { text: '/sell' }), { bot, sessionId: 'bot1' });
      const steps = auto.macros.getMacro('sell').steps;
      assert.deepStrictEqual(steps.slice(-2).map((x) => x.type), ['cmd', 'waitgui']);

      // bad modal input is reported, not thrown
      const bad = fake('cmdm', { text: '' });
      await macroCmds.handleBuilderInteraction(bad, { bot, sessionId: 'bot1' });
      assert(/❌/.test(JSON.stringify(bad.calls.edits[0].embeds[0].toJSON())));

      // done → final panel with run / loop / stop buttons
      const d = fake('done', { button: true });
      await macroCmds.handleBuilderInteraction(d, { bot, sessionId: 'bot1' });
      const ids = d.calls.edits[0].components[0].toJSON().components.map((c) => c.custom_id.split('|')[3]);
      assert.deepStrictEqual(ids, ['runnow', 'loop5', 'stopall', 'reopen']);

      // loop button arms the loop
      await macroCmds.handleBuilderInteraction(fake('loop5', { button: true }), { bot, sessionId: 'bot1' });
      assert.strictEqual(auto.isMacroLoopOn(), true);
      await macroCmds.handleBuilderInteraction(fake('stopall', { button: true }), { bot, sessionId: 'bot1' });
      assert.strictEqual(auto.isMacroLoopOn(), false);
    } finally { auto.stop(); }
  },

  'builder: /macro build replies with the panel; live run does not pollute "last run"': async () => {
    const protocol = new MockProtocol();
    const state = Object.assign(new EventEmitter(), { isPlaying: () => true, inventory: { slots: [] } });
    const auto = createAutomation({ automation: { actions: {} } }, state, protocol);
    try {
      const bot = { automation: auto };
      const interaction = fakeInteraction('build', { name: 'Sell' });
      let sent = null;
      await macroCmds.handleMacro({ interaction, bot, sessionId: 'bot1', safeReply: async (p) => { sent = p; } });
      assert(sent.embeds && sent.components.length === 4);
      assert(/Macro builder — sell/.test(sent.embeds[0].toJSON().title));
      await auto.macros.runSteps([{ type: 'say', text: 'x' }]);
      assert.strictEqual(auto.getStatus().macro.lastRun, null, 'builder runs are not "last run"');
      const bad = fakeInteraction('build', { name: 'bad name!' });
      let msg = null;
      await macroCmds.handleMacro({ interaction: bad, bot, sessionId: 'bot1', safeReply: async (p) => { msg = p; } });
      assert(/Macro name must be/.test(msg.content));
    } finally { auto.stop(); }
  },
};

async function run() {
  let passed = 0, failed = 0;
  console.log('\n[Macro Tests]\n');
  for (const [name, fn] of Object.entries(tests)) {
    try {
      await fn();
      console.log(`  ✓ ${name}`);
      passed++;
    } catch (e) {
      console.log(`  ✕ ${name}`);
      console.log(`    ${e.stack ? e.stack.split('\n').slice(0, 3).join('\n    ') : e.message}`);
      failed++;
    }
  }
  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  return failed === 0;
}

if (require.main === module) run().then((ok) => process.exit(ok ? 0 : 1));
module.exports = { tests, run };
