'use strict';

/**
 * automation/actions/inv_click.js — "use" an item from the PLAYER inventory
 * (right-click in air), e.g. a server-selector compass / menu item.
 *
 *   slot 0-8   (hotbar)    → select that hotbar slot, then use the item
 *   slot 9-35  (main inv)  → first move it into the hotbar (an empty hotbar
 *                            slot if there is one, else swap with the held
 *                            slot), then select + use it
 *
 * Used by `/guiclick action:inv` and the macro step `invclick <slot>`.
 * Only uses existing protocol-client methods — no transport/network changes.
 */

const { isEmptySlot, itemName, itemDisplayName, stackIdOf } = require('./auto_sell');

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const countOf = (it) => Number(it?.count ?? it?.raw?.count ?? 1) || 1;
const INV_CONTAINER = 'hotbar_and_inventory';

function slotInfo(slot, stackId) {
  return { slot_type: { container_id: INV_CONTAINER, dynamic_container_id: undefined }, slot, stack_id: stackId };
}

function waitForResponse(protocol, reqId, timeoutMs) {
  return new Promise((resolve) => {
    const onResp = (p) => {
      if ((p?.responses || []).some((x) => String(x.request_id) === String(reqId))) { cleanup(); resolve(true); }
    };
    const timer = setTimeout(() => { cleanup(); resolve(false); }, timeoutMs);
    function cleanup() { clearTimeout(timer); protocol.removeListener?.('itemStackResponse', onResp); }
    protocol.on?.('itemStackResponse', onResp);
  });
}

/** Snapshot of the player inventory: [{ slot, name, label, count, held }] (non-empty only). */
function inventoryDump(state) {
  const slots = state?.inventory?.slots || [];
  const held = Number(state?.inventory?.heldSlot || 0);
  const items = [];
  for (let i = 0; i < Math.min(slots.length, 36); i++) {
    const s = slots[i];
    if (isEmptySlot(s)) continue;
    items.push({ slot: i, name: itemName(s), label: itemDisplayName(s) || itemName(s), count: countOf(s), held: i === held });
  }
  return { heldSlot: held, totalSlots: Math.min(slots.length, 36), items };
}

// Item-use packet layout differs by version: `face` is zigzag32 up to
// 1.26.20 (no face = -1) but u8 from 1.26.30 (no face = 255), and 1.26.51+
// added a `hand` field. Read the real schema for the connected version.
const schemaCache = new Map();
function useItemSchema(version) {
  if (schemaCache.has(version)) return schemaCache.get(version);
  let info = { faceU8: true, hasHand: true, serializer: null };
  try {
    const md = require('minecraft-data')(`bedrock_${version}`);
    const fields = md.protocol.types.TransactionUseItem[1];
    info.faceU8 = fields.find((f) => f.name === 'face')?.type === 'u8';
    info.hasHand = fields.some((f) => f.name === 'hand');
  } catch { /* unknown version — keep newest-layout defaults */ }
  try { info.serializer = require('bedrock-protocol/src/transforms/serializer').createSerializer(version); } catch { /* validation skipped */ }
  schemaCache.set(version, info);
  return info;
}

/**
 * The held item WITHOUT its NBT (custom name / lore / enchant glint). Geyser
 * only checks the item type here, and echoing the server's NBT back is what
 * a strict decoder (Geyser: "Invalid packet received!") can choke on.
 */
function lightItem(it) {
  const raw = it?.raw || it;
  if (!raw || Number(raw.network_id ?? 0) === 0) return { network_id: 0 };
  const extra = { ...(raw.extra || {}), has_nbt: 'false', can_place_on: [], can_destroy: [] };
  delete extra.nbt;
  return { ...raw, extra };
}

function buildUseItemInAir(protocol) {
  const version = protocol.getActiveVersion?.();
  const sc = useItemSchema(version);
  const data = protocol._buildUseItemData({
    actionType: 'click_air',
    position: { x: 0, y: 0, z: 0 },
    face: sc.faceU8 ? 255 : -1,
    clickPos: { x: 0, y: 0, z: 0 },
    blockRuntimeId: 0,
    clientPrediction: 'success',
  });
  if (sc.hasHand) data.hand = 'main_hand';
  data.held_item = lightItem(data.held_item);
  return { data, sc };
}

/**
 * Send a right-click-in-air "use item" for whatever is currently held.
 * The packet is test-encoded FIRST — a bad packet is never handed to the
 * connection (a half-written packet gets the bot kicked: "Invalid packet").
 */
function sendUseItemInAir(protocol) {
  const { data, sc } = buildUseItemInAir(protocol);
  const viaAuth = protocol._isAtLeast?.('1.21.80') && protocol.config?.gameplay?.interaction?.usePlayerAuthInput === true;
  if (!viaAuth && sc.serializer) {
    try {
      sc.serializer.createPacketBuffer({
        name: 'inventory_transaction',
        params: { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_use', actions: [], transaction_data: data } },
      });
    } catch (e) {
      throw new Error(`item-use packet invalid for this server version (not sent): ${e.message}`);
    }
  }
  // Same transport choice as the client's own sendItemUseOnBlock().
  if (viaAuth) {
    protocol.queueAuthInputFrame({
      inputData: { item_interact: true },
      transaction: { legacy: { legacy_request_id: 0 }, actions: [], data },
    });
    protocol._sendPlayerAuthInput();
    return;
  }
  protocol._sendInventoryTransactionUse(data);
}

/**
 * Use the item in player-inventory slot `slot` (0-35).
 * @returns {Promise<{ok:boolean, slot:number, hotbarSlot?:number, moved?:boolean, label?:string, count?:number, dryRun?:boolean, error?:string}>}
 */
async function useInventorySlot(protocol, state, slot, opts = {}) {
  const s = Number(slot);
  if (!Number.isInteger(s) || s < 0 || s > 35) return { ok: false, slot, error: 'inventory slot must be 0-35 (0-8 = hotbar)' };
  const slots = state?.inventory?.slots || [];
  const item = slots[s];
  if (isEmptySlot(item)) return { ok: false, slot: s, error: `inventory slot ${s} is empty` };
  const label = itemDisplayName(item) || itemName(item);
  const count = countOf(item);
  if (opts.dryRun) return { ok: true, dryRun: true, slot: s, label, count };
  if (protocol.isConnected?.() === false) return { ok: false, slot: s, error: 'Not connected' };

  let hotbar = s;
  let moved = false;
  try {
    if (s > 8) {
      // Prefer an empty hotbar slot (clean "place"); else swap with the held slot.
      let target = -1;
      for (let i = 0; i < 9; i++) if (isEmptySlot(slots[i])) { target = i; break; }
      const action = target >= 0
        ? { type_id: 'place', count, source: slotInfo(s, stackIdOf(item)), destination: slotInfo(target, 0) }
        : (() => {
          target = Number(state.inventory?.heldSlot || 0);
          return { type_id: 'swap', source: slotInfo(s, stackIdOf(item)), destination: slotInfo(target, stackIdOf(slots[target])) };
        })();
      // viaAuthInput: bare inventory moves on Geyser only ack this way (same as ah_sell).
      const reqId = await protocol.sendItemStackRequest([action], { viaAuthInput: true });
      await waitForResponse(protocol, reqId, opts.moveTimeoutMs ?? 1500);
      await sleepMs(150);
      if (isEmptySlot((state.inventory?.slots || [])[target])) {
        return { ok: false, slot: s, label, error: `couldn't move "${label}" into the hotbar (server rejected the move)` };
      }
      hotbar = target;
      moved = true;
    }

    // player_hotbar ONLY (no mob_equipment): mob_equipment echoes the whole
    // item incl. NBT and got the bot kicked on Geyser ("Invalid packet
    // received!"). Same bare select ah_sell uses, live-validated on Geyser.
    if (typeof protocol.selectHotbarSlotBare === 'function') await protocol.selectHotbarSlotBare(hotbar);
    else await protocol.selectHotbarSlot(hotbar);
    await sleepMs(opts.selectDelayMs ?? 200); // let the server register the held item
    sendUseItemInAir(protocol);
  } catch (e) {
    return { ok: false, slot: s, label, error: e.message };
  }
  return { ok: true, slot: s, hotbarSlot: hotbar, moved, label, count };
}

module.exports = { useInventorySlot, inventoryDump, sendUseItemInAir, buildUseItemInAir, lightItem };
