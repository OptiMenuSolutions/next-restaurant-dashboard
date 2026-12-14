import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateNightProfitLift } from '../lib/valueProfitLift.js';

function score(rows) {
  const dishes = rows.map(([dish_id, share]) => ({ dish_id, share }));
  const facts = new Map(rows.map(([id, , sold, picked, price, recipe_cost]) =>
    [id, { sold, picked, price, recipe_cost }]));
  return calculateNightProfitLift({ status: 'ready', courses: [{ course: 'entree', dishes }] }, facts);
}

test('signed-off Friday lift and all five displaced plate counts', () => {
  const result = score([
    ['salmon', .151, 16, true, 31, 8.076],
    ['short rib', .123, 11, true, 38, 11.0625],
    ['risotto', .096, 8, true, 24, 3.835],
    ['burger', .205, 13, false, 19, 5.698],
    ['chicken', .137, 8, false, 26, 7.795],
    ['Caesar', .110, 7, false, 22, 6.3775],
    ['tagliatelle', .096, 5, false, 22, 4.83625],
    ['grilled cheese', .082, 5, false, 18, 5.0375],
  ]);
  assert.equal(result.profit_lift.toFixed(2), '66.15');
  assert.equal(result.courses[0].incremental_plates.toFixed(2), '7.99');
  assert.deepEqual(result.dishes.filter(d => !d.picked).map(d => (d.without - d.sold).toFixed(2)),
    ['2.60', '1.74', '1.40', '1.22', '1.04']);
});

test('a weak pick gives negative lift and redistribution stops at zero plates', () => {
  const result = score([
    ['pick', .5, 1, true, 10, 0], ['empty', .4, 0, false, 6, 0],
    ['other', .1, 9, false, 5, 0],
  ]);
  assert.deepEqual(result.dishes.map(d => d.without), [5, 0, 5]);
  assert.equal(result.profit_lift, -20);
});

test('all-pick courses can earn lift even when the net plate change is zero', () => {
  assert.equal(score([['a', .5, 7, true, 10, 2], ['b', .5, 3, true, 5, 1]]).profit_lift, 8);
});

test('missing costs and exhausted weights keep the night pending', () => {
  assert.equal(score([['a', 1, 2, true, 5, null]]).reason, 'margin_unavailable');
  assert.equal(score([['a', 1, 1, true, 5, 1], ['b', 0, 4, false, 4, 1]]).reason,
    'displacement_weights_unavailable');
});