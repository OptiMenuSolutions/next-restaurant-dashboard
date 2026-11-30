import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readConversionInvoiceLines,
  rebuildConversionInventory,
  saveConfirmedInventoryConversion,
} from '../lib/admin/inventoryConversionActions.js';
import { describeInventoryConversionAlerts } from '../lib/inventoryConversionReview.js';

test('alerts report distinct dishes and invoice lines per ingredient and unit pair', () => {
  const issue = { ingredient_id: 'sauce', ingredient_name: 'BBQ Sauce', from_unit: 'oz', to_unit: 'each' };
  assert.deepEqual(describeInventoryConversionAlerts([
    { ...issue, dish_id: 'ribs' },
    { ...issue, dish_id: 'ribs' },
    { ...issue, dish_id: 'burger' },
    { ...issue, from_unit: 'lb', invoice_item_id: 'line' },
  ]), [
    'BBQ Sauce · lb → each · 1 invoice line',
    'BBQ Sauce · recipe oz → each · 2 dishes',
  ]);
});

test('invoice evidence is loaded once per line and scoped to the selected restaurant', async () => {
  const calls = [];
  const query = {
    select: () => query,
    in(key, ids) { calls.push([key, ids]); return query; },
    async eq(column, value) {
      calls.push([column, value]);
      return { data: [{ id: 'one', item_name: 'Product on invoice', invoices: { restaurant_id: 'echo' } }] };
    },
  };
  const lines = await readConversionInvoiceLines({ from: () => query }, 'echo', [
    { invoice_item_id: 'one' }, { invoice_item_id: 'one' }, { dish_id: 'ribs' },
  ]);
  assert.deepEqual(calls, [['id', ['one']], ['invoices.restaurant_id', 'echo']]);
  assert.deepEqual([...lines.values()], [{ id: 'one', item_name: 'Product on invoice' }]);
});

test('save requires real evidence and writes a confirmed can factor exactly once', async () => {
  const calls = [];
  const query = {
    select: () => query, eq: () => query,
    maybeSingle: async () => ({ data: { unit: 'fl oz' } }),
  };
  const db = { from: () => query, rpc: async (name, args) => { calls.push([name, args]); return {}; } };
  const input = { ingredientId: 'test-product', fromUnit: 'can', toUnit: 'fl oz', factor: 15, basis: 'package_label' };
  await assert.rejects(saveConfirmedInventoryConversion(db, 'echo', input), /enter the evidence/);
  await assert.rejects(saveConfirmedInventoryConversion(db, 'echo', {
    ...input, toUnit: 'oz', evidence: 'Fixture label',
  }), /tracking unit changed/);
  await saveConfirmedInventoryConversion(db, 'echo', { ...input, evidence: 'Fixture label' });
  assert.deepEqual(calls, [['save_pos_conversion', {
    p_restaurant_id: 'echo', p_ingredient_id: 'test-product', p_from: 'can', p_to: 'fl oz',
    p_factor: 15, p_basis: 'package_label', p_evidence: 'Fixture label',
  }]]);
});

test('reviewed estimates require evidence and keep their basis when saved', async () => {
  const calls = [];
  const query = {
    select: () => query, eq: () => query,
    maybeSingle: async () => ({ data: { unit: 'oz' } }),
  };
  const db = { from: () => query, rpc: async (name, args) => { calls.push([name, args]); return {}; } };
  const input = { ingredientId: 'test-product', fromUnit: 'slice', toUnit: 'oz',
    factor: 1.25, basis: 'reviewed_estimate' };
  await assert.rejects(saveConfirmedInventoryConversion(db, 'maple', input), /enter the evidence/);
  await assert.rejects(saveConfirmedInventoryConversion(db, 'maple', {
    ...input, basis: 'estimated', evidence: 'Fixture supplier specification',
  }), /choose a basis/i);
  await saveConfirmedInventoryConversion(db, 'maple', {
    ...input, evidence: ' Fixture supplier specification ',
  });
  assert.deepEqual(calls, [['save_pos_conversion', {
    p_restaurant_id: 'maple', p_ingredient_id: 'test-product', p_from: 'slice', p_to: 'oz',
    p_factor: 1.25, p_basis: 'reviewed_estimate', p_evidence: 'Fixture supplier specification',
  }]]);
});

test('Rebuild now bypasses POS when disabled, and waits for an enabled POS rebuild', async () => {
  let enabled = false;
  let ready = false;
  const steps = [];
  const query = {
    select: () => query, eq: () => query,
    maybeSingle: async () => ({ data: { enabled } }),
  };
  const db = { from: () => query, rpc: async name => { steps.push(name); return {}; } };
  const deps = {
    runUsage: async () => { steps.push('usage'); return { applied: ready, retryPending: !ready }; },
    rebuild: async () => { steps.push('inventory'); },
  };

  assert.deepEqual(await rebuildConversionInventory(db, 'echo', deps), { rebuilt: true });
  enabled = true;
  assert.equal((await rebuildConversionInventory(db, 'echo', deps)).rebuilt, false);
  ready = true;
  assert.deepEqual(await rebuildConversionInventory(db, 'echo', deps), { rebuilt: true });
  assert.deepEqual(steps, ['inventory', 'enqueue_pos_usage', 'usage', 'enqueue_pos_usage', 'usage']);
});