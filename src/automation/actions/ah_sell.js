'use strict';

/**
 * automation/actions/ah_sell.js
 *
 * Automatic Auction House selling via `/ah sell <price>` (no GUI).
 *
 * Flow (one scheduler batch = up to hotbarSize sells):
 *   1. Keep hotbar slot 0 stocked with exactly one item (split excess off a
 *      multi-stack, or pull one item in from the rest of inventory).
 *   2. Select slot 0, `/ah sell <price>`, wait until the held item leaves
 *      inventory (listing accepted) or a limit/reject chat fires.
 *   3. Repeat from slot 0 until the batch cap or inventory empties.
 *   4. On auction-limit chat: idle for limitCooldownMs (default 5 min), then
 *      rescan and resume. When inventory is empty, auto-stop. If an entire
 *      batch fails with 0 sold, back off (staleBackoffMs) instead of retrying
 *      immediately.
 *
 * Only slot 0 is used — live-verified against this server that selecting any
 * other hotbar index never registers for this command ("You cannot sell
 * air." every time, regardless of how fresh the item placed there is), while
 * slot 0 sells reliably every time. Refilling+selling slot 0 in a loop is
 * mechanically different from a left-to-right hotbar traversal but achieves
 * the same end result (every item gets listed) using the one mechanism
 * actually proven to work against this server's command handling.
 *
 * Inventory moves use ItemStackRequest `place` inside `hotbar_and_inventory`
 * (same container id as auto_sell) — Bedrock protocol, not Java click slots.
 */

const {
  isEmptySlot,
  stackIdOf,
  itemName,
  stripColors,
} = require('./auto_sell');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function countOf(item) {
  return Number(item?.count ?? item?.raw?.count ?? 1) || 1;
}

function waitForEvent(emitter, event, predicate, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const onEvent = (payload) => {
      if (done) return;
      try {
        if (!predicate || predicate(payload)) {
          done = true;
          cleanup();
          resolve(payload);
        }
      } catch (_) { /* ignore */ }
    };
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      cleanup();
      resolve(null);
    }, timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      emitter.removeListener(event, onEvent);
    }
    emitter.on(event, onEvent);
  });
}

/**
 * @param {object} opts
 * @param {{selling:boolean, ahSell?:object}} opts.ctx
 * @param {object} opts.config
 * @param {(msg:string)=>void} [opts.log]
 */
function createAhSell({ ctx, config, log = console.log }) {
  const cfg = (config.automation?.actions?.ahSell) || {};
  const settings = {
    inventoryContainer: cfg.inventoryContainer ?? 'hotbar_and_inventory',
    inventorySlots:     cfg.inventorySlots ?? 36,
    hotbarSize:         cfg.hotbarSize ?? 9,
    command:            cfg.command ?? '/ah sell',
    perMoveTimeoutMs:   cfg.perMoveTimeoutMs ?? 1500,
    sellTimeoutMs:      cfg.sellTimeoutMs ?? 4000,
    settleMs:           cfg.settleMs ?? 80,
    maxMoveRetries:     cfg.maxMoveRetries ?? 2,
    limitCooldownMs:    cfg.limitCooldownMs ?? 5 * 60 * 1000,
    // If every slot attempted in a batch fails (0 sold, 1+ attempted) for this
    // many consecutive batches, something systemic is wrong — most likely
    // account-level rate limiting/suspicion, not a client bug (independently
    // confirmed live: identical first-attempt packets succeeded earlier the
    // same day and failed later with zero code change in between). Trip on
    // the FIRST fully-failed batch, not the second — every extra attempt into
    // a live throttle just adds more evidence against the account.
    staleBatchThreshold: cfg.staleBatchThreshold ?? 1,
    staleBackoffMs:      cfg.staleBackoffMs ?? 5 * 60 * 1000,
    // Auction-limit chat (colour codes stripped first). DonutSMP's real message
    // is exactly "You have too many listed items" — live-captured by forcing the
    // cap with unsellable high-priced listings. The generic phrases are kept as a
    // safety net for other server configs / plugin versions.
    limitRegex: cfg.limitRegex
      ? new RegExp(cfg.limitRegex, 'i')
      : /too many (listed|listing|item)|cannot list more|auction limit|limit reached|listing limit|max(imum)? listings/i,
    // Optional success chat (primary confirm is the held slot emptying).
    successRegex: cfg.successRegex
      ? new RegExp(cfg.successRegex, 'i')
      // DonutSMP: "You listed 1 Chest for $ 500"
      : /you listed|listed \d+|created (an? )?auction|posted|up for auction|put up for sale/i,
    // DonutSMP: "You cannot sell air." — live-verified this is the server's
    // anti-spam throttle rejection, NOT proof the slot is actually empty
    // (confirmed: server kicked the account for "spamming" when commands ran
    // this fast). Fail fast on it instead of burning sellTimeoutMs, but do
    // NOT clear local state — the item is very likely still there, just
    // rejected for pace, and gets retried once minCommandGapMs is respected.
    emptyRejectRegex: cfg.emptyRejectRegex
      ? new RegExp(cfg.emptyRejectRegex, 'i')
      : /cannot sell air|nothing (in|to sell)|not holding/i,
    // Minimum wall-clock gap between successive /ah sell sends. 1.2s already
    // avoids the hard "Kicked for spamming" disconnect, but live testing at
    // that pace still shows accumulating rejections over a session (likely a
    // real per-listing cooldown or suspicion score never tested at a slower
    // pace) — a real player listing items isn't doing it every second. Paced
    // closer to human cadence to avoid feeding that further.
    minCommandGapMs:    cfg.minCommandGapMs ?? 6000,
    // A rejection can be a transient server hiccup (live-verified: the refill
    // move right after a sale reliably errors once, unrelated to the item
    // itself) — not proof this exact item is permanently unsellable. Give it
    // another chance after this long instead of benching it for the session.
    quarantineMs: cfg.quarantineMs ?? 2 * 60 * 1000,
    debug: cfg.debug ?? false,
  };
  let lastCommandAt = 0;

  // Runtime session — survives reconnect when automation.start() re-registers.
  const session = {
    active: false,
    price: null,
    limitUntil: 0,
    sold: 0,
    batches: 0,
    lastReason: null,
    staleStreak: 0,
    // Exact item instances (stack_id -> quarantined-at timestamp) that got
    // rejected once. Never retry the same rejected item back-to-back — park
    // it and pull a different one instead (see ensureSlotZero) — but expire
    // the quarantine after settings.quarantineMs so a transient rejection
    // doesn't bench a genuinely sellable item forever.
    badStackIds: new Map(),
    // Have we ever observed a non-empty inventory this session? When config
    // auto-starts .ahsell on spawn, the server hasn't synced inventory yet, so
    // slots read empty — that's "not loaded", NOT "drained". Don't auto-stop as
    // done until we've actually seen items (then an empty inventory really is a
    // completed drain).
    sawItems: false,
  };
  ctx.ahSell = session;

  function isQuarantined(stackId) {
    if (!stackId) return false;
    const at = session.badStackIds.get(stackId);
    if (at == null) return false;
    if (Date.now() - at > settings.quarantineMs) {
      session.badStackIds.delete(stackId);
      return false;
    }
    return true;
  }

  function dbg(msg) {
    if (settings.debug) log(`\x1b[90m[AHSELL:debug]\x1b[0m ${msg}`);
  }

  function slotInfo(containerId, slot, stackId) {
    return {
      slot_type: { container_id: containerId, dynamic_container_id: undefined },
      slot,
      stack_id: stackId,
    };
  }

  function buildPlace(fromSlot, toSlot, count, srcStackId) {
    return [{
      type_id: 'place',
      count,
      source:      slotInfo(settings.inventoryContainer, fromSlot, srcStackId),
      destination: slotInfo(settings.inventoryContainer, toSlot, 0),
    }];
  }

  const connectedFn = (protocol) => protocol.isConnected?.() !== false;

  function liveSlots(state) {
    return state.inventory?.slots || [];
  }

  function liveSlot(state, i) {
    return liveSlots(state)[i];
  }

  function inventoryEmpty(state) {
    const slots = liveSlots(state);
    for (let i = 0; i < settings.inventorySlots; i++) {
      if (!isEmptySlot(slots[i])) return false;
    }
    return true;
  }

  function findEmpty(state, from, to, except = -1) {
    const slots = liveSlots(state);
    for (let i = from; i < to; i++) {
      if (i === except) continue;
      if (isEmptySlot(slots[i])) return i;
    }
    return -1;
  }

  /** Multi-stack sources preferred; then any single item in main inv. */
  function findFillSource(state, except = -1, isBadFn = null) {
    const slots = liveSlots(state);
    const isBad = (i) => isBadFn && isBadFn(stackIdOf(slots[i]));
    // Prefer multi-stacks outside hotbar so we leave hotbar singles alone.
    for (let i = settings.hotbarSize; i < settings.inventorySlots; i++) {
      if (i !== except && !isEmptySlot(slots[i]) && countOf(slots[i]) > 1 && !isBad(i)) return i;
    }
    for (let i = 0; i < settings.hotbarSize; i++) {
      if (i !== except && !isEmptySlot(slots[i]) && countOf(slots[i]) > 1 && !isBad(i)) return i;
    }
    // Non-stackable / singles from main inventory.
    for (let i = settings.hotbarSize; i < settings.inventorySlots; i++) {
      if (i !== except && !isEmptySlot(slots[i]) && !isBad(i)) return i;
    }
    // Last resort: singles already sitting in other hotbar slots (e.g. leftover
    // from a pre-split inventory, or a quarantined item parked aside). Without
    // this they'd never be picked — every loop above only looks at count>1 or
    // main-inventory indices, so a hotbar single would sit unsold forever.
    for (let i = 0; i < settings.hotbarSize; i++) {
      if (i !== except && !isEmptySlot(slots[i]) && !isBad(i)) return i;
    }
    return -1;
  }

  /**
   * Apply an ok item_stack_response onto local inventory. DonutSMP/Geyser often
   * acks the move without a follow-up inventory_slot packet, so without this the
   * bot keeps seeing the pre-move snapshot and never sells.
   */
  function applyStackResponse(state, row, fallbackItem) {
    if (!row || row.status !== 'ok' || typeof state.setInventory !== 'function') return;
    const slots = [...(state.inventory?.slots || [])];
    const ensureLen = (i) => {
      while (slots.length <= i) slots.push({ network_id: 0 });
    };
    const baseOf = (idx) => {
      if (!isEmptySlot(slots[idx])) return slots[idx];
      return fallbackItem || { network_id: 0 };
    };
    for (const c of row.containers || []) {
      const cid = c.slot_type?.container_id ?? c.slot_type;
      if (cid === 'cursor') continue;
      for (const s of c.slots || []) {
        // DonutSMP inventory window is combined 0..35; hotbar is also reported
        // separately as hotbar[0..8] which maps to the same combined indices.
        let idx = Number(s.slot);
        if (!Number.isFinite(idx)) continue;
        if (cid === 'inventory' || cid === 'hotbar' || cid === 'hotbar_and_inventory') {
          // inventory responses on this server use combined slot numbers (slot 24
          // stayed 24); hotbar uses 0..8. Both index our 36-slot array directly.
        } else {
          continue;
        }
        ensureLen(idx);
        const count = Number(s.count ?? 0);
        if (count <= 0) {
          slots[idx] = { network_id: 0 };
          continue;
        }
        const base = baseOf(idx);
        const stackId = Number(s.item_stack_id ?? s.stack_id ?? 0) || 0;
        const next = {
          network_id: base.network_id ?? base.networkId ?? 0,
          count,
          metadata: base.metadata ?? 0,
          has_stack_id: stackId ? 1 : 0,
          stack_id: stackId,
          block_runtime_id: base.block_runtime_id ?? base.blockRuntimeId ?? 0,
          extra: base.extra || { has_nbt: 0, can_place_on: [], can_destroy: [] },
        };
        next.raw = { ...next };
        slots[idx] = next;
      }
    }
    state.setInventory(slots, state.inventory?.heldSlot || 0);
  }

  async function placeMove(state, protocol, from, to, count) {
    let outcome = 'fail';
    for (let r = 0; r <= settings.maxMoveRetries && outcome === 'fail'; r++) {
      if (!connectedFn(protocol)) return 'disconnected';
      const item = liveSlot(state, from);
      if (isEmptySlot(item)) return 'gone';
      const n = Math.min(count, countOf(item));
      if (n <= 0) return 'gone';
      if (!isEmptySlot(liveSlot(state, to)) && to !== from) {
        // Destination must be empty for a clean place (no merge required here).
        return 'dest_full';
      }
      const srcStackId = stackIdOf(item);
      dbg(`place INV[${from}] x${n} (stackId=${srcStackId}) -> INV[${to}]${r ? ` retry ${r}` : ''}`);
      let reqId;
      try {
        // viaAuthInput: bare inventory moves on Geyser only ack through
        // player_auth_input (live-validated on DonutSMP). Standalone packet = silence.
        reqId = await protocol.sendItemStackRequest(buildPlace(from, to, n, srcStackId), {
          viaAuthInput: true,
        });
      } catch (e) {
        log(`\x1b[31m[AHSELL]\x1b[0m move send failed: ${e.message}`);
        return 'fail';
      }
      const resp = await waitForEvent(
        protocol,
        'itemStackResponse',
        (p) => (p?.responses || []).some((x) => String(x.request_id) === String(reqId)),
        settings.perMoveTimeoutMs
      );
      if (!resp) {
        // Packet may still have applied — check live state.
        if (isEmptySlot(liveSlot(state, from)) || countOf(liveSlot(state, from)) < countOf(item)) {
          outcome = 'ok';
          break;
        }
        outcome = 'timeout';
        break;
      }
      const row = resp.responses.find((x) => String(x.request_id) === String(reqId));
      dbg(`move resp: status=${row?.status} containers=${JSON.stringify(row?.containers || [])}`);
      if (row && row.status === 'ok') {
        applyStackResponse(state, row, item);
        // Fallback if response containers were sparse: predict the split locally.
        if (isEmptySlot(liveSlot(state, to)) && !isEmptySlot(liveSlot(state, from))) {
          const slots = [...(state.inventory?.slots || [])];
          const src = slots[from];
          const srcCount = countOf(src);
          const moved = Math.min(n, srcCount);
          const destItem = {
            network_id: src.network_id,
            count: moved,
            metadata: src.metadata ?? 0,
            has_stack_id: 1,
            stack_id: stackIdOf(src) + 1,
            block_runtime_id: src.block_runtime_id ?? 0,
            extra: src.extra || { has_nbt: 0, can_place_on: [], can_destroy: [] },
          };
          destItem.raw = { ...destItem };
          if (srcCount <= moved) slots[from] = { network_id: 0 };
          else {
            slots[from] = {
              ...src,
              count: srcCount - moved,
              raw: { ...(src.raw || src), count: srcCount - moved },
            };
          }
          slots[to] = destItem;
          state.setInventory(slots, state.inventory?.heldSlot || 0);
        }
        outcome = 'ok';
      } else {
        outcome = 'fail';
        if (r < settings.maxMoveRetries) await sleep(settings.settleMs);
      }
    }
    if (outcome === 'ok') await sleep(settings.settleMs);
    return outcome;
  }

  /**
   * Leave at most 1 item in each hotbar slot. Dump excess as a stack into the
   * first empty main-inventory slot (or 1-at-a-time into empty hotbar slots).
   */
  async function reduceHotbarToSingles(state, protocol) {
    for (let h = 0; h < settings.hotbarSize; h++) {
      if (!connectedFn(protocol)) return 'disconnected';
      while (countOf(liveSlot(state, h)) > 1) {
        const item = liveSlot(state, h);
        if (isEmptySlot(item)) break;

        // Prefer dumping excess (count-1) into one main-inv empty slot.
        let dest = findEmpty(state, settings.hotbarSize, settings.inventorySlots);
        let amount = countOf(item) - 1;
        if (dest < 0) {
          // Fall back: peel 1 into another empty hotbar slot.
          dest = findEmpty(state, 0, settings.hotbarSize, h);
          amount = 1;
        }
        if (dest < 0) {
          dbg(`hotbar[${h}] still x${countOf(item)} — no empty slot to split into`);
          break; // sell whole stack as last resort later
        }
        const r = await placeMove(state, protocol, h, dest, amount);
        if (r === 'disconnected') return r;
        if (r !== 'ok' && r !== 'gone') break;
      }
    }
    return 'ok';
  }

  /** Fill empty hotbar slots with individual items from the rest of inventory. */
  async function fillHotbar(state, protocol) {
    for (let h = 0; h < settings.hotbarSize; h++) {
      if (!connectedFn(protocol)) return 'disconnected';
      if (!isEmptySlot(liveSlot(state, h))) continue;

      const src = findFillSource(state);
      if (src < 0) break;
      // Never "fill" from the same empty-seeking slot.
      if (src === h) continue;

      const srcItem = liveSlot(state, src);
      const amount = countOf(srcItem) > 1 ? 1 : countOf(srcItem);
      const r = await placeMove(state, protocol, src, h, amount);
      if (r === 'disconnected') return r;
      if (r !== 'ok' && r !== 'gone') {
        dbg(`fill hotbar[${h}] from [${src}] failed: ${r}`);
        // Skip this source next time by trying a different empty slot; break soft.
        continue;
      }
    }
    return 'ok';
  }

  /**
   * Live-verified: only hotbar slot 0 ever registers as "held" for /ah sell —
   * every other index gets "You cannot sell air." no matter how fresh the fill
   * or priming is. Keep slot 0 stocked with exactly one item and sell
   * repeatedly from there instead of spreading across the hotbar — that's the
   * only mechanism actually proven to work against this server.
   */
  async function ensureSlotZero(state, protocol) {
    let item = liveSlot(state, 0);

    // This exact item already got rejected once this session — retrying it
    // forever was the actual bug (every "account seems locked" symptom was
    // really just this one item being re-attempted unchanged, batch after
    // batch). Park it elsewhere and pull a different item instead.
    if (!isEmptySlot(item) && countOf(item) === 1 && isQuarantined(stackIdOf(item))) {
      const dest = findEmpty(state, 1, settings.inventorySlots);
      if (dest >= 0) {
        const r = await placeMove(state, protocol, 0, dest, 1);
        if (r === 'disconnected') return r;
        item = liveSlot(state, 0);
      }
    }

    if (!isEmptySlot(item) && countOf(item) === 1) return 'ok';

    if (!isEmptySlot(item) && countOf(item) > 1) {
      const dest = findEmpty(state, 1, settings.inventorySlots);
      if (dest < 0) return 'ok'; // no room to split — sell whole stack as-is
      const r = await placeMove(state, protocol, 0, dest, countOf(item) - 1);
      return r === 'disconnected' ? r : 'ok';
    }

    const src = findFillSource(state, 0, isQuarantined);
    if (src < 0) return 'empty';
    const srcItem = liveSlot(state, src);
    const amount = countOf(srcItem) > 1 ? 1 : countOf(srcItem);
    const r = await placeMove(state, protocol, src, 0, amount);
    if (r === 'disconnected') return r;
    return (r === 'ok' || r === 'gone') ? 'ok' : 'fail';
  }

  /**
   * Select slot and `/ah sell <price>`. Resolves:
   *   'ok' | 'limit' | 'timeout' | 'empty' | 'disconnected' | 'fail'
   */
  async function sellHeldSlot(state, protocol, slot, price) {
    if (!connectedFn(protocol)) return 'disconnected';
    if (isEmptySlot(liveSlot(state, slot))) return 'empty';

    // NOT priming here anymore: live-verified that bouncing the item through
    // extra ItemStackRequest moves right before every single sell attempt
    // correlates with an escalating lockout ("You cannot sell air." on every
    // attempt after the first) — looks like repeated stack-churn on the same
    // logical item trips an anti-dupe "recently moved, can't list yet" guard.
    // ensureSlotZero's fill-when-needed move (not on every attempt) is enough.
    //
    // Re-verified live: switching this to selectHotbarSlot (which also sends
    // mob_equipment) produces TOTAL silence — no chat reply at all, not even
    // a rejection — every single attempt. mob_equipment breaks this command
    // outright on this server; it is not a stale-payload issue. Reverted.
    try {
      await protocol.selectHotbarSlotBare(slot);
    } catch (e) {
      log(`\x1b[31m[AHSELL]\x1b[0m select slot ${slot} failed: ${e.message}`);
      return 'fail';
    }
    await sleep(settings.settleMs);
    if (isEmptySlot(liveSlot(state, slot))) return 'empty';
    const beforeId = stackIdOf(liveSlot(state, slot));
    const beforeCount = countOf(liveSlot(state, slot));
    const name = itemName(liveSlot(state, slot));

    let limitHit = false;
    let chatOk = false;
    let emptyRejected = false;
    const onChat = ({ message } = {}) => {
      const m = stripColors(message);
      if (settings.limitRegex.test(m)) limitHit = true;
      else if (settings.emptyRejectRegex.test(m)) emptyRejected = true;
      else if (settings.successRegex.test(m)) chatOk = true;
    };
    protocol.on('chat', onChat);

    const clearLocally = () => {
      if (typeof state.setInventory !== 'function') return;
      const slots = [...(state.inventory?.slots || [])];
      slots[slot] = { network_id: 0 };
      state.setInventory(slots, state.inventory?.heldSlot || 0);
    };

    try {
      // Anti-spam pacing — selling faster than this gets the account kicked.
      const wait = lastCommandAt + settings.minCommandGapMs - Date.now();
      if (wait > 0) await sleep(wait);

      const cmd = `${settings.command} ${price}`.replace(/\s+/g, ' ').trim();
      dbg(`slot ${slot}: ${name} x${beforeCount} → ${cmd}`);
      lastCommandAt = Date.now();
      await protocol.sendCommand(cmd);

      const deadline = Date.now() + settings.sellTimeoutMs;
      while (Date.now() < deadline) {
        if (!connectedFn(protocol)) return 'disconnected';
        if (limitHit) return 'limit';
        if (emptyRejected) {
          // Don't assume the item is gone — this is very likely the anti-spam
          // throttle rejecting the command, not a real empty-slot signal.
          // Leave local state alone; it'll retry next batch.
          log(`\x1b[33m[AHSELL]\x1b[0m slot ${slot} ${name}: rejected (throttled) — will retry`);
          return 'rejected';
        }
        const cur = liveSlot(state, slot);
        if (isEmptySlot(cur)) return 'ok';
        // Server replaced the stack (new stack_id) or reduced count → listed.
        if (stackIdOf(cur) !== beforeId || countOf(cur) < beforeCount) return 'ok';
        if (chatOk) {
          // Chat confirmed but inventory packet may lag — clear held slot locally
          // only if it still matches what we listed (pickup-race safe).
          if (stackIdOf(liveSlot(state, slot)) === beforeId) clearLocally();
          return 'ok';
        }
        await sleep(50);
      }
      if (limitHit) return 'limit';
      if (emptyRejected) return 'rejected';
      if (isEmptySlot(liveSlot(state, slot))) return 'ok';
      if (chatOk) return 'ok';
      log(`\x1b[33m[AHSELL]\x1b[0m slot ${slot} ${name}: listing not confirmed (timeout)`);
      return 'timeout';
    } catch (e) {
      log(`\x1b[31m[AHSELL]\x1b[0m sell failed: ${e.message}`);
      return 'fail';
    } finally {
      protocol.removeListener('chat', onChat);
    }
  }

  /**
   * One hotbar fill + sell pass. Returns a result object; never throws.
   */
  async function runOnce(state, protocol) {
    if (!session.active) return { ok: false, reason: 'inactive' };
    if (!state.isPlaying?.()) return { ok: false, reason: 'not_playing' };
    if (ctx.selling) return { ok: false, reason: 'busy' };
    if (Date.now() < session.limitUntil) {
      return { ok: true, reason: 'limit_cooldown', waitMs: session.limitUntil - Date.now() };
    }

    ctx.selling = true;
    session.batches++;
    const startedAt = Date.now();
    let sold = 0;

    try {
      if (inventoryEmpty(state)) {
        if (!session.sawItems) {
          // Auto-started on spawn before the server synced inventory — it isn't
          // empty, just not loaded yet. Wait for the sync instead of declaring
          // the drain finished and stopping the whole loop.
          return { ok: true, reason: 'awaiting_inventory', sold: 0 };
        }
        log('\x1b[32m[AHSELL]\x1b[0m Inventory empty — stopping');
        session.active = false;
        session.lastReason = 'empty';
        return { ok: true, reason: 'empty', sold: 0, done: true };
      }
      session.sawItems = true;

      // Sell repeatedly from slot 0 (only index proven to actually register
      // server-side — see ensureSlotZero/sellHeldSlot comments). One batch
      // does up to hotbarSize sells so it stays roughly the same size/duration
      // as the original 9-slot traversal design.
      let attempted = 0;
      for (let h = 0; h < settings.hotbarSize; h++) {
        if (!session.active) return { ok: false, reason: 'stopped', sold };
        if (!connectedFn(protocol)) return { ok: false, reason: 'disconnected', sold };

        const ensured = await ensureSlotZero(state, protocol);
        if (ensured === 'disconnected') return { ok: false, reason: 'disconnected', sold };
        if (ensured === 'empty') {
          // Real items may still be sitting in inventory but all currently
          // quarantined (temporarily) — that's not "done", it's a stall.
          // Count it as a failed attempt so the circuit breaker below fires
          // instead of silently looping forever at 0 sold.
          if (!inventoryEmpty(state)) attempted++;
          break;
        }
        if (isEmptySlot(liveSlot(state, 0))) break;

        const name = itemName(liveSlot(state, 0));
        const cnt = countOf(liveSlot(state, 0));
        if (cnt > 1) {
          // ponytail: no free slot to split — list whole stack rather than stall
          log(`\x1b[33m[AHSELL]\x1b[0m slot 0 ${name} x${cnt} unsplittable — listing whole stack`);
        }

        attempted++;
        const r = await sellHeldSlot(state, protocol, 0, session.price);
        if (r === 'ok') {
          sold++;
          session.sold++;
          log(`\x1b[32m[AHSELL]\x1b[0m Listed ${name} for $${session.price}`);
        } else if (r === 'limit') {
          session.limitUntil = Date.now() + settings.limitCooldownMs;
          session.lastReason = 'limit';
          const mins = Math.round(settings.limitCooldownMs / 60000);
          log(`\x1b[33m[AHSELL]\x1b[0m Auction limit reached — idling ${mins} min, then resuming`);
          return {
            ok: true,
            reason: 'limit',
            sold,
            limitUntil: session.limitUntil,
            durationMs: Date.now() - startedAt,
          };
        } else if (r === 'disconnected') {
          return { ok: false, reason: 'disconnected', sold };
        } else if (r === 'empty') {
          // already gone
        } else {
          // timeout/fail/rejected — this exact item is now suspect; quarantine
          // its stack_id so ensureSlotZero swaps in a different item next
          // time instead of retrying the same rejection forever.
          const badId = stackIdOf(liveSlot(state, 0));
          if (badId) session.badStackIds.set(badId, Date.now());
          dbg(`attempt ${h} result=${r} (quarantined stackId=${badId})`);
        }
      }

      // Circuit breaker: every attempted slot failed (0 sold) — something
      // systemic is wrong (stuck server-side held-slot state, desync). Retrying
      // immediately just hammers a dead loop — live-verified that's how the
      // account got kicked for spamming. Back off like a real auction limit.
      if (attempted > 0 && sold === 0) {
        session.staleStreak++;
        if (session.staleStreak >= settings.staleBatchThreshold) {
          session.staleStreak = 0;
          session.limitUntil = Date.now() + settings.staleBackoffMs;
          session.lastReason = 'stale';
          const secs = Math.round(settings.staleBackoffMs / 1000);
          log(`\x1b[31m[AHSELL]\x1b[0m Every slot rejected for ${settings.staleBatchThreshold} batches straight — backing off ${secs}s`);
          return { ok: true, reason: 'stale', sold, limitUntil: session.limitUntil, durationMs: Date.now() - startedAt };
        }
      } else if (sold > 0) {
        session.staleStreak = 0;
      }

      if (inventoryEmpty(state)) {
        log(`\x1b[32m[AHSELL]\x1b[0m Done — listed ${session.sold} item(s), inventory empty`);
        session.active = false;
        session.lastReason = 'empty';
        return { ok: true, reason: 'empty', sold, done: true, durationMs: Date.now() - startedAt };
      }

      return { ok: true, sold, durationMs: Date.now() - startedAt };
    } catch (e) {
      log(`\x1b[31m[AHSELL]\x1b[0m Batch error: ${e.stack || e.message}`);
      return { ok: false, reason: 'error', error: e.message, sold };
    } finally {
      ctx.selling = false;
    }
  }

  function condition(state) {
    if (!session.active) return false;
    if (ctx.selling) return false;
    if (Date.now() < session.limitUntil) return false;
    return state.isPlaying?.() === true;
  }

  async function execute(state, protocol) {
    await runOnce(state, protocol);
  }

  function start(price) {
    const n = Number(price);
    if (!Number.isFinite(n) || n < 0) {
      return { ok: false, error: 'invalid_price' };
    }
    session.active = true;
    session.price = n;
    session.limitUntil = 0;
    session.sold = 0;
    session.batches = 0;
    session.lastReason = null;
    session.staleStreak = 0;
    session.badStackIds.clear();
    session.sawItems = false;
    return { ok: true, price: n };
  }

  function stop() {
    session.active = false;
    session.lastReason = 'stopped';
    return { ok: true };
  }

  function getStatus() {
    return {
      active: session.active,
      price: session.price,
      sold: session.sold,
      batches: session.batches,
      limitUntil: session.limitUntil,
      limitWaitMs: Math.max(0, session.limitUntil - Date.now()),
      lastReason: session.lastReason,
    };
  }

  return {
    condition,
    execute,
    runOnce,
    start,
    stop,
    getStatus,
    session,
    settings,
    // exposed for tests
    _findFillSource: findFillSource,
    _inventoryEmpty: inventoryEmpty,
    _buildPlace: buildPlace,
  };
}

module.exports = { createAhSell, countOf };
