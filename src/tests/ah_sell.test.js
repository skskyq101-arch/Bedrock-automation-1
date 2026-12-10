'use strict';

/**
 * Self-check for AH sell: hotbar fill/split, /ah sell confirm, auction-limit cooldown.
 * Run: node src/tests/ah_sell.test.js
 */

const assert = require('assert');
const EventEmitter = require('events');
const { createAhSell } = require('../automation/actions/ah_sell');
const { isEmptySlot, stackIdOf } = require('../automation/actions/auto_sell');

function invItem(stackId, count = 1, networkId = -320) {
  return { network_id: networkId, count, raw: { stack_id: stackId, count } };
}

function makeState(slots = []) {
  const s = Array.from({ length: 36 }, (_, i) => slots[i] || { network_id: 0 });
  return {
    isPlaying: () => true,
    inventory: { slots: s, heldSlot: 0 },
    setInventory(slotsIn, held = 0) {
      this.inventory.slots = slotsIn;
      this.inventory.heldSlot = held;
    },
  };
}

function makeProtocol(state, { sellOk = true, limitOn = null, rejectStackIds = null, rejectAll = false } = {}) {
  const p = new EventEmitter();
  let reqId = -1;
  let sellCount = 0;
  p.commands = [];
  p.selected = [];
  p.isConnected = () => true;

  p.selectHotbarSlot = async (slot) => {
    p.selected.push(slot);
    state.inventory.heldSlot = slot;
  };
  p.selectHotbarSlotBare = p.selectHotbarSlot;

  p.sendCommand = async (cmd) => {
    p.commands.push(cmd);
    sellCount++;
    // Specific item instances the server refuses ("You cannot sell air.") —
    // models a transient per-item reject so the quarantine-swap can be tested.
    if (rejectAll || (rejectStackIds && rejectStackIds.has(stackIdOf(state.inventory.slots[state.inventory.heldSlot])))) {
      setImmediate(() => p.emit('chat', { message: '§cYou cannot sell air.' }));
      return;
    }
    // Auction limit after N successful-looking sells. Uses DonutSMP's REAL
    // message (live-captured) so this regression-guards the shipped limitRegex.
    if (limitOn != null && sellCount > limitOn) {
      setImmediate(() => p.emit('chat', { message: '§cYou have too many listed items' }));
      return;
    }
    if (sellOk) {
      // Server removes the held item.
      setImmediate(() => {
        const held = state.inventory.heldSlot;
        const slots = [...state.inventory.slots];
        slots[held] = { network_id: 0 };
        state.setInventory(slots, held);
      });
    }
  };

  p.sendItemStackRequest = async (actions, _opts) => {
    const id = reqId;
    reqId -= 2;
    const a = actions[0];
    setImmediate(() => {
      if (a.type_id === 'place') {
        const slots = [...state.inventory.slots];
        const src = slots[a.source.slot];
        if (!src || Number(src.network_id) === 0) {
          p.emit('itemStackResponse', { responses: [{ request_id: id, status: 'error' }] });
          return;
        }
        const moveCount = Number(a.count);
        const srcCount = Number(src.count ?? 1);
        const destSid = stackIdOf(src) + 1000 + a.destination.slot;
        const destItem = {
          network_id: src.network_id,
          count: moveCount,
          has_stack_id: 1,
          stack_id: destSid,
          raw: { stack_id: destSid, count: moveCount, network_id: src.network_id },
        };
        let srcCountAfter = srcCount;
        if (srcCount <= moveCount) {
          slots[a.source.slot] = { network_id: 0 };
          srcCountAfter = 0;
        } else {
          srcCountAfter = srcCount - moveCount;
          slots[a.source.slot] = {
            ...src,
            count: srcCountAfter,
            raw: { ...src.raw, count: srcCountAfter, stack_id: stackIdOf(src) },
          };
        }
        slots[a.destination.slot] = destItem;
        state.setInventory(slots, state.inventory.heldSlot);
        // Mirror DonutSMP: response carries container slot counts (local apply path).
        p.emit('itemStackResponse', {
          responses: [{
            request_id: id,
            status: 'ok',
            containers: [
              {
                slot_type: { container_id: 'hotbar_and_inventory' },
                slots: [
                  { slot: a.source.slot, count: srcCountAfter, item_stack_id: stackIdOf(src) },
                  { slot: a.destination.slot, count: moveCount, item_stack_id: destSid },
                ],
              },
            ],
          }],
        });
      } else {
        p.emit('itemStackResponse', { responses: [{ request_id: id, status: 'ok' }] });
      }
    });
    return id;
  };

  return p;
}

async function test1_splitsAndSellsStack() {
  // One stack of 3 in main inv → fill 3 hotbar singles → sell all.
  const state = makeState();
  state.inventory.slots[9] = invItem(100, 3);
  const proto = makeProtocol(state);
  const ah = createAhSell({
    ctx: { selling: false },
    config: { automation: { actions: { ahSell: { settleMs: 0, minCommandGapMs: 0, sellTimeoutMs: 500, perMoveTimeoutMs: 300 } } } },
    log: () => {},
  });
  ah.start(5000);
  const r = await ah.runOnce(state, proto);
  assert.strictEqual(r.ok, true, 'batch ok');
  assert.ok(r.sold >= 3, `sold at least 3 singles (got ${r.sold})`);
  assert.ok(proto.commands.every((c) => c === '/ah sell 5000'), 'used /ah sell 5000');
  assert.ok(proto.selected.length >= 3, 'selected hotbar slots');
}

async function test2_nonStackableMovesWhole() {
  // Tools (count=1) in main inv move whole into hotbar and sell.
  const state = makeState();
  state.inventory.slots[10] = invItem(200, 1, -400);
  state.inventory.slots[11] = invItem(201, 1, -401);
  const proto = makeProtocol(state);
  const ah = createAhSell({
    ctx: { selling: false },
    config: { automation: { actions: { ahSell: { settleMs: 0, minCommandGapMs: 0, sellTimeoutMs: 500, perMoveTimeoutMs: 300 } } } },
    log: () => {},
  });
  ah.start(100);
  const r = await ah.runOnce(state, proto);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.sold, 2, 'both tools listed');
  assert.ok(ah._inventoryEmpty(state), 'inventory drained');
  assert.strictEqual(ah.session.active, false, 'auto-stops when empty');
}

async function test3_auctionLimitCooldown() {
  const state = makeState();
  for (let i = 0; i < 5; i++) state.inventory.slots[9 + i] = invItem(300 + i, 1);
  const proto = makeProtocol(state, { limitOn: 2 }); // 3rd sell triggers limit
  const ah = createAhSell({
    ctx: { selling: false },
    config: {
      automation: {
        actions: {
          ahSell: {
            settleMs: 0,
            sellTimeoutMs: 400,
            perMoveTimeoutMs: 300,
            limitCooldownMs: 60_000,
          },
        },
      },
    },
    log: () => {},
  });
  ah.start(999);
  const r = await ah.runOnce(state, proto);
  assert.strictEqual(r.reason, 'limit', 'detects auction limit');
  assert.ok(ah.session.limitUntil > Date.now(), 'cooldown scheduled');
  assert.strictEqual(ah.condition(state), false, 'condition false during cooldown');
  // Still active — will resume after cooldown.
  assert.strictEqual(ah.session.active, true, 'stays active through limit');
}

async function test4_partialHotbar() {
  // Only 2 items total — sell those and stop.
  const state = makeState();
  state.inventory.slots[0] = invItem(1, 1); // already in hotbar
  state.inventory.slots[12] = invItem(2, 1);
  const proto = makeProtocol(state);
  const ah = createAhSell({
    ctx: { selling: false },
    config: { automation: { actions: { ahSell: { settleMs: 0, minCommandGapMs: 0, sellTimeoutMs: 500, perMoveTimeoutMs: 300 } } } },
    log: () => {},
  });
  ah.start(50);
  const r = await ah.runOnce(state, proto);
  assert.strictEqual(r.sold, 2);
  assert.strictEqual(r.done, true);
  assert.ok(ah._inventoryEmpty(state));
}

async function test5_busyGuardAndStop() {
  const state = makeState();
  state.inventory.slots[0] = invItem(1, 1);
  const proto = makeProtocol(state);
  const ctx = { selling: true };
  const ah = createAhSell({
    ctx,
    config: { automation: { actions: { ahSell: { settleMs: 0 } } } },
    log: () => {},
  });
  ah.start(1);
  const r = await ah.runOnce(state, proto);
  assert.strictEqual(r.reason, 'busy');

  ctx.selling = false;
  ah.stop();
  const r2 = await ah.runOnce(state, proto);
  assert.strictEqual(r2.reason, 'inactive');
}

async function test6_reduceHotbarMultiStack() {
  // Stack of 5 already in hotbar slot 0 — reduce to 1 + sell at least one.
  const state = makeState();
  state.inventory.slots[0] = invItem(50, 5);
  const proto = makeProtocol(state);
  const ah = createAhSell({
    ctx: { selling: false },
    config: { automation: { actions: { ahSell: { settleMs: 0, minCommandGapMs: 0, sellTimeoutMs: 500, perMoveTimeoutMs: 300 } } } },
    log: () => {},
  });
  ah.start(10);
  const r = await ah.runOnce(state, proto);
  assert.strictEqual(r.ok, true);
  // First pass: dump excess to main inv, fill other hotbar slots with singles, sell up to 5.
  assert.ok(r.sold >= 1, `sold at least 1 (got ${r.sold})`);
  // Remaining items still in inventory for later batches, or all sold.
  const remaining = state.inventory.slots.filter((s) => !isEmptySlot(s)).length;
  assert.ok(remaining + r.sold === 5 || ah._inventoryEmpty(state), 'items accounted for');
}

async function test7_quarantineSwapsRejectedItem() {
  // Item in slot 0 keeps getting "You cannot sell air." — must be quarantined
  // and a DIFFERENT item swapped in and sold, never looping forever on the bad
  // one. (This is the core production bug that was fixed.)
  const state = makeState();
  state.inventory.slots[0] = invItem(1, 1);  // always rejected
  state.inventory.slots[9] = invItem(2, 1);  // good — should sell after swap
  const proto = makeProtocol(state, { rejectStackIds: new Set([1]) });
  const ah = createAhSell({
    ctx: { selling: false },
    config: { automation: { actions: { ahSell: { settleMs: 0, minCommandGapMs: 0, sellTimeoutMs: 300, perMoveTimeoutMs: 200 } } } },
    log: () => {},
  });
  ah.start(500);
  const r = await ah.runOnce(state, proto);
  assert.ok(ah.session.badStackIds.has(1), 'rejected item was quarantined');
  assert.ok(r.sold >= 1, `swapped in a different item and sold it (got ${r.sold})`);
}

async function test8_totalFailureBacksOffNotInfiniteLoop() {
  // Every sell fails → must trip the circuit breaker (stale backoff), NOT spin
  // forever. Items are preserved, session stays active to retry after backoff.
  const state = makeState();
  state.inventory.slots[0] = invItem(1, 1);
  state.inventory.slots[9] = invItem(2, 1);
  const proto = makeProtocol(state, { rejectAll: true });
  const ah = createAhSell({
    ctx: { selling: false },
    config: { automation: { actions: { ahSell: { settleMs: 0, minCommandGapMs: 0, sellTimeoutMs: 200, perMoveTimeoutMs: 150, staleBackoffMs: 60_000 } } } },
    log: () => {},
  });
  ah.start(500);
  const r = await ah.runOnce(state, proto);
  assert.strictEqual(r.sold, 0, 'nothing sold when all rejected');
  assert.strictEqual(r.reason, 'stale', 'circuit breaker tripped (not infinite loop)');
  assert.ok(ah.session.limitUntil > Date.now(), 'backoff scheduled');
  assert.strictEqual(ah.session.active, true, 'stays active to retry after backoff');
  assert.ok(!ah._inventoryEmpty(state), 'items preserved, none lost');
}

async function test9_emptyAtSpawnWaitsNotStops() {
  // Auto-started before inventory synced (all slots empty). Must NOT declare
  // "done" and stop — must wait for the sync. Then once items appear, sells.
  const state = makeState(); // 36 empty slots
  const proto = makeProtocol(state);
  const ah = createAhSell({
    ctx: { selling: false },
    config: { automation: { actions: { ahSell: { settleMs: 0, minCommandGapMs: 0, sellTimeoutMs: 300, perMoveTimeoutMs: 200 } } } },
    log: () => {},
  });
  ah.start(5000);
  const r1 = await ah.runOnce(state, proto);
  assert.strictEqual(r1.reason, 'awaiting_inventory', 'waits for inventory sync, not "empty"');
  assert.strictEqual(ah.session.active, true, 'stays active while waiting');
  // Inventory syncs in.
  state.inventory.slots[9] = invItem(1, 1);
  const r2 = await ah.runOnce(state, proto);
  assert.ok(r2.sold >= 1, 'sells once inventory arrives');
}

(async () => {
  await test1_splitsAndSellsStack();
  await test2_nonStackableMovesWhole();
  await test3_auctionLimitCooldown();
  await test4_partialHotbar();
  await test5_busyGuardAndStop();
  await test6_reduceHotbarMultiStack();
  await test7_quarantineSwapsRejectedItem();
  await test8_totalFailureBacksOffNotInfiniteLoop();
  await test9_emptyAtSpawnWaitsNotStops();
  console.log('✓ ah_sell.test.js — all 9 passed');
})().catch((e) => {
  console.error('✕', e.stack || e.message);
  process.exit(1);
});
