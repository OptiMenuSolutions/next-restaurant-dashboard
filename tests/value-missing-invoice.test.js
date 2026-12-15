import test from 'node:test';
import assert from 'node:assert/strict';
import { inventoryPolicyFor } from '../lib/inventoryPolicy.js';
import { scoreWasteNights } from '../lib/valueWasteRecovered.js';

const policy = bps => inventoryPolicyFor('r', { restaurant_id: 'r', effective_date: '2026-12-01',
  allowance_bps: bps, allowance_changes: [] });
const usage = rows => new Map(rows.map(([day, actual, without]) => [day, { actual, without }]));

function score({ lots, rows, nights = ['2026-12-08'], through = '2026-12-11', bps = 0, acknowledged, extra = [] }) {
  return scoreWasteNights({ policy: policy(bps), through, nights, acknowledged, ingredients: [
    { ingredient_id: 'chicken', batches: lots, usage: usage(rows) }, ...extra] });
}

const lot = (quantity, received = '2026-12-07', use_by = '2026-12-11') =>
  ({ id: `lot-${received}-${quantity}`, received, use_by, quantity, unit_cost: 3.95 });

test('usage well past the stock on record holds the night until the owner answers', () => {
  // 14 lb on record, 44 lb used: 30 lb is not on record.
  const rows = [['2026-12-07', 0], ['2026-12-08', 44, 40], ['2026-12-09', 0], ['2026-12-10', 0], ['2026-12-11', 0]];
  let result = score({ lots: [lot(14)], rows });
  assert.deepEqual(result.shortfalls,
    [{ ingredient_id: 'chicken', day: '2026-12-08', used: 44, on_record: 14, missing: 30 }]);
  assert.deepEqual(result.nights.get('2026-12-08'),
    { status: 'pending', reason: 'missing_invoice', ingredient_id: 'chicken', day: '2026-12-08', missing: 30 });

  result = score({ lots: [lot(14)], rows, acknowledged: new Set(['chicken|2026-12-08']) });
  assert.equal(result.nights.get('2026-12-08').status, 'settled');
});

test('small overruns, the allowance, and stock past its use-by do not count as a missing invoice', () => {
  // 10.5 used against 10 on record is under 10% of the day.
  let result = score({ lots: [lot(10)], rows: [['2026-12-07', 0], ['2026-12-08', 10.5, 9]] });
  assert.deepEqual(result.shortfalls, []);
  // 10 raw against 10 on record: the 3% allowance alone never raises a flag.
  result = score({ lots: [lot(10)], rows: [['2026-12-07', 0], ['2026-12-08', 10, 9]], bps: 300 });
  assert.deepEqual(result.shortfalls, []);
  // A lot past its use-by is still on record until a count says otherwise.
  result = score({ lots: [lot(5, '2026-12-06', '2026-12-07'), lot(6)],
    rows: [['2026-12-06', 0], ['2026-12-07', 0], ['2026-12-08', 10, 8]] });
  assert.deepEqual(result.shortfalls, []);
});

test('a shortfall holds only nights it could have changed', () => {
  // Shortfall on Mon. The chicken lots last at most 4 days, so Tue is held and a night
  // a week later is not. An ingredient with no lots on hand that night never holds it.
  const rows = [['2026-12-07', 20], ['2026-12-08', 2, 1], ['2026-12-14', 1, 0], ['2026-12-15', 1]];
  const lots = [lot(10, '2026-12-07', '2026-12-11'), lot(8, '2026-12-14', '2026-12-18')];
  const result = score({ lots, rows, nights: ['2026-12-08', '2026-12-14'], through: '2026-12-18', extra: [
    { ingredient_id: 'basil', batches: [], usage: usage([['2026-12-14', 3]]) }] });
  assert.equal(result.nights.get('2026-12-08').reason, 'missing_invoice');
  assert.equal(result.nights.get('2026-12-14').status, 'settled');
});