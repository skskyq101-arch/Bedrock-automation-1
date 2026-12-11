'use strict';
// node src/tests/inv_click.test.js — inventory click (/guiclick action:inv, macro invclick, /inv)
const assert = require('assert');
const { EventEmitter } = require('events');
const { useInventorySlot, inventoryDump } = require('../automation/actions/inv_click');
const M = require('../automation/actions/macro');

let pass = 0;
const t = async (name, fn) => { await fn(); pass++; console.log(`  ✓ ${name}`); };
const item = (id, name, count = 1, stack = 7) => ({ network_id: id, count, stack_id: stack, name });

function mockProto(state) {
  const p = new EventEmitter();
  p.sent = [];
  p.config = { gameplay: {} };
  p.isConnected = () => true;
  p._isAtLeast = () => true;
  p._buildUseItemData = (o) => ({ action_type: o.actionType, face: o.face, hotbar_slot: state.inventory.heldSlot });
  p._sendInventoryTransactionUse = (d) => p.sent.push(['use', d]);
  p.selectHotbarSlot = async (s) => { p.sent.push(['select', s]); state.inventory.heldSlot = s; };
  p.sendItemStackRequest = async (actions, opts) => {
    p.sent.push(['move', actions[0], opts]);
    const a = actions[0];
    const sl = state.inventory.slots;
    const src = sl[a.source.slot]; sl[a.source.slot] = sl[a.destination.slot]; sl[a.destination.slot] = src;
    setTimeout(() => p.emit('itemStackResponse', { responses: [{ request_id: -1, status: 'ok' }] }), 5);
    return -1;
  };
  return p;
}

(async () => {
  console.log('inv_click');
  await t('parse: invclick / inv click / use aliases', () => {
    for (const txt of ['invclick 4', 'inv click 4', 'inv use 4', 'use 4', 'useitem 4']) {
      const r = M.parseStep(txt);
      assert.ok(r.ok, txt);
      assert.deepStrictEqual(r.steps, [{ type: 'invclick', slot: 4 }]);
    }
    assert.strictEqual(M.parseStep('invclick 36').ok, false);
    assert.strictEqual(M.parseStep('invclick').ok, false);
    assert.strictEqual(M.stepToText({ type: 'invclick', slot: 3 }), 'invclick 3');
    const s = M.parseScript('invclick 0 | waitgui | click 13');
    assert.ok(s.ok && s.steps[0].type === 'invclick');
    assert.ok(M.ACTIONS.some((a) => a.key === 'invclick'));
  });

  await t('hotbar slot: select then use in air', async () => {
    const slots = Array(36).fill(null); slots[4] = item(345, 'compass');
    const state = { inventory: { slots, heldSlot: 0 } };
    const p = mockProto(state);
    const r = await useInventorySlot(p, state, 4, { selectDelayMs: 1 });
    assert.ok(r.ok, r.error);
    assert.deepStrictEqual(p.sent.map((x) => x[0]), ['select', 'use']);
    assert.strictEqual(p.sent[0][1], 4);
    assert.strictEqual(p.sent[1][1].action_type, 'click_air');
    assert.strictEqual(p.sent[1][1].hotbar_slot, 4);
  });

  await t('main inventory slot: moved to empty hotbar slot first', async () => {
    const slots = Array(36).fill(null);
    for (let i = 0; i < 9; i++) slots[i] = item(1, 'stone');
    slots[6] = null; slots[20] = item(345, 'compass');
    const state = { inventory: { slots, heldSlot: 0 } };
    const p = mockProto(state);
    const r = await useInventorySlot(p, state, 20, { selectDelayMs: 1 });
    assert.ok(r.ok, r.error);
    assert.strictEqual(r.hotbarSlot, 6);
    assert.strictEqual(p.sent[0][1].type_id, 'place');
    assert.strictEqual(p.sent[0][2].viaAuthInput, true);
    assert.deepStrictEqual(p.sent.slice(1).map((x) => x[0]), ['select', 'use']);
  });

  await t('main inventory slot: full hotbar → swap with held', async () => {
    const slots = Array(36).fill(null);
    for (let i = 0; i < 9; i++) slots[i] = item(1, 'stone');
    slots[30] = item(345, 'compass');
    const state = { inventory: { slots, heldSlot: 2 } };
    const p = mockProto(state);
    const r = await useInventorySlot(p, state, 30, { selectDelayMs: 1 });
    assert.ok(r.ok, r.error);
    assert.strictEqual(p.sent[0][1].type_id, 'swap');
    assert.strictEqual(r.hotbarSlot, 2);
  });

  await t('empty slot / dry run / bad slot', async () => {
    const slots = Array(36).fill(null); slots[1] = item(345, 'compass', 3);
    const state = { inventory: { slots, heldSlot: 0 } };
    const p = mockProto(state);
    assert.strictEqual((await useInventorySlot(p, state, 5)).ok, false);
    assert.strictEqual((await useInventorySlot(p, state, 99)).ok, false);
    const d = await useInventorySlot(p, state, 1, { dryRun: true });
    assert.ok(d.ok && d.dryRun && d.count === 3);
    assert.strictEqual(p.sent.length, 0);
  });

  await t('real 1.26.60 packet: face 0 (255 gets BattlePie kick), held item as-is, encodes', () => {
    const { buildUseItemInAir } = require('../automation/actions/inv_click');
    const { createSerializer } = require('bedrock-protocol/src/transforms/serializer');
    const held = { network_id: 400, count: 1, metadata: 0, has_stack_id: true, stack_id: 9, block_runtime_id: 0,
      extra: { has_nbt: 'true', nbt: { version: 1, nbt: { type: 'compound', name: '', value: { display: { type: 'compound', value: { Name: { type: 'string', value: '§aServer Selector' } } } } } }, can_place_on: [], can_destroy: [] } };
    const p = { getActiveVersion: () => '1.26.60', _buildUseItemData: (o) => ({ action_type: o.actionType, trigger_type: 'player_input', block_position: { x: 0, y: 0, z: 0 }, face: o.face, hotbar_slot: 1, held_item: held, player_pos: { x: 0, y: 66, z: 0 }, click_pos: o.clickPos, block_runtime_id: 0, client_prediction: 'success', client_cooldown_state: 'off' }) };
    const { data } = buildUseItemInAir(p);
    assert.strictEqual(data.face, 0);
    assert.strictEqual(data.held_item, held);
    createSerializer('1.26.60').createPacketBuffer({ name: 'inventory_transaction', params: { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_use', actions: [], transaction_data: data } } });
  });

  await t('selectHotbarSlot: mob_equipment item has no stack_id (Geyser kicks otherwise)', async () => {
    const { BedrockProtocolClient } = require('../protocol/client');
    const c = new BedrockProtocolClient({ server: {}, auth: {} }, { inventory: { slots: [null, { raw: item(400, 'compass', 1, 9) }], heldSlot: 0 }, player: {} });
    const q = [];
    c._connected = true; c._client = { queue: (n, p) => q.push([n, p]) };
    await c.selectHotbarSlot(1);
    const eq = q.find(([n]) => n === 'mob_equipment')[1];
    assert.strictEqual(eq.item.network_id, 400);
    assert.strictEqual('stack_id' in eq.item, false);
    assert.strictEqual(eq.item.has_stack_id, false);
  });

  await t('inventoryDump lists slots + held', () => {
    const slots = Array(36).fill(null); slots[0] = item(345, 'compass'); slots[12] = item(2, 'dirt', 64);
    const d = inventoryDump({ inventory: { slots, heldSlot: 0 } });
    assert.deepStrictEqual(d.items.map((x) => [x.slot, x.count, x.held]), [[0, 1, true], [12, 64, false]]);
  });

  await t('discord command JSON builds (/inv, /guiclick action)', () => {
    const inv = require('../discord/inv_command');
    const so = (o) => o.setName('session').setDescription('s').setRequired(false);
    assert.strictEqual(inv.buildInvCommand(so).toJSON().name, 'inv');
    const embed = inv.buildInvEmbed('bot1', { inventory: { slots: [item(345, 'compass')], heldSlot: 0 } });
    assert.ok(embed.toJSON().fields.length === 2);
  });

  console.log(`\n  ${pass} passed`);
})().catch((e) => { console.error('  ✕', e); process.exit(1); });
