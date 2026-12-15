import test from 'node:test';
import assert from 'node:assert/strict';
import { inventoryPolicyFor } from '../lib/inventoryPolicy.js';
import { projectedOn, projectedUsage, scoreWasteNights, withoutPicksUsage } from '../lib/valueWasteRecovered.js';
import { fixtures } from './fixtures/value-waste-v22.js';

const policyFor = ({ effectiveDate, bps }) =>
  inventoryPolicyFor('r', { restaurant_id: 'r', effective_date: effectiveDate, allowance_bps: bps, allowance_changes: [] });

const usageMap = rows => new Map(rows.map(([day, actual, without]) => [day, { actual, without }]));

function run(fixture, overrides = {}) {
  const ingredients = fixture.ingredients.map(ing => ({
    ...ing,
    usage: usageMap(overrides.usage ?? ing.usage),
    projected: ing.projected ? new Map(ing.projected) : undefined,
  }));
  return scoreWasteNights({ policy: policyFor(fixture.policy), through: overrides.through ?? fixture.through,
    nights: fixture.nights, ingredients, acknowledged: overrides.acknowledged });
}

function check(result, expected) {
  for (const [night, [value, status]] of Object.entries(expected)) {
    const got = result.nights.get(night);
    assert.equal(got.status, status, `${night} status`);
    assert.ok(Math.abs(got.waste_recovered - value) < 1e-9, `${night}: ${got.waste_recovered} vs ${value}`);
  }
}

for (const fixture of fixtures) {
  test(`fixture: ${fixture.name}`, () => {
    check(run(fixture), fixture.expected);
    if (fixture.later) check(run(fixture, fixture.later), fixture.later.expected);
  });
}

test('the nightly numbers add up to all picks undone at once when every lot was on hand from the start', () => {
  // Pseudo-random week, two lots delivered on day one, picks every night.
  let seed = 7;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const days = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12'];
  for (let trial = 0; trial < 25; trial++) {
    const usage = days.map(d => [d, Math.round(rand() * 60) / 10, Math.round(rand() * 60) / 10]);
    const ing = {
      ingredient_id: 'x',
      batches: [
        { id: 'a', received: days[0], use_by: days[2], quantity: 9, unit_cost: 3 },
        { id: 'b', received: days[0], use_by: days[5], quantity: 14, unit_cost: 2 },
      ],
      usage: usageMap(usage),
    };
    const policy = policyFor({ effectiveDate: '2026-12-01', bps: 300 });
    // Random usage can run past the stock; treat those days as answered so nothing is held.
    const acknowledged = new Set(days.map(d => `x|${d}`));
    const result = scoreWasteNights({ policy, through: days.at(-1), nights: days, ingredients: [ing], acknowledged });
    const sum = days.reduce((n, d) => n + result.nights.get(d).waste_recovered, 0);
    // Undo every night at once: the whole week without picks against the week as it happened.
    const whole = path => {
      const lots = ing.batches.map(b => ({ ...b, left: b.quantity }));
      let value = 0;
      for (const [i, d] of days.entries()) {
        let need = usage[i][path] * 1.03;
        for (const lot of [...lots].sort((p, q) => p.use_by.localeCompare(q.use_by))) {
          if (lot.use_by < d) continue;
          const take = Math.min(need, lot.left);
          lot.left -= take;
          need -= take;
        }
        for (const lot of lots) if (lot.use_by === d) { value += lot.left * lot.unit_cost; lot.left = 0; }
      }
      return value;
    };
    assert.ok(Math.abs(sum - (whole(2) - whole(1))) < 1e-9, `trial ${trial}`);
  }
});

test('a night is pending when a later night has no without-picks usage, a lot has no cost, or the forecast is missing', () => {
  const [one] = fixtures;
  let result = run(one, { usage: [['2026-12-07', 3, 2], ['2026-12-08', 3, null], ['2026-12-09', 2, 2]] });
  assert.deepEqual(result.nights.get('2026-12-07'),
    { status: 'pending', reason: 'without_usage_unavailable', ingredient_id: 'romaine', day: '2026-12-08' });

  const costless = { ...one, ingredients: [{ ...one.ingredients[0],
    batches: [{ ...one.ingredients[0].batches[0], unit_cost: null }] }] };
  assert.equal(run(costless).nights.get('2026-12-07').reason, 'batch_cost_unavailable');

  const salmon = fixtures.find(f => f.name.startsWith('projected'));
  const blind = { ...salmon, ingredients: [{ ...salmon.ingredients[0], projected: undefined }] };
  assert.equal(run(blind).nights.get('2026-12-07').reason, 'projection_unavailable');
});

test('lots with no use-by date never change the number, and nights before activation are not scored', () => {
  const [one] = fixtures;
  const withRice = { ...one, ingredients: [...one.ingredients, {
    ingredient_id: 'rice', batches: [{ id: 'rice-1', received: '2026-12-07', use_by: null, quantity: 50, unit_cost: 1 }],
    usage: [['2026-12-07', 4, 1]],
  }] };
  check(run(withRice), one.expected);
  const early = { ...one, policy: { effectiveDate: '2026-12-08', bps: 0 } };
  assert.deepEqual(run(early).nights.get('2026-12-07'), { status: 'not_scored', reason: 'before_activation' });
});

test('the forecast repeats the same weekday past its last night', () => {
  const projected = new Map([['2026-12-09', 2], ['2026-12-10', 5], ['2026-12-15', 1]]);
  assert.equal(projectedOn(projected, '2026-12-16'), 2);
  assert.equal(projectedOn(projected, '2026-12-24'), 5);
  assert.equal(projectedOn(projected, '2026-12-08'), null);
});

test('without-picks usage moves each ingredient by the plates each dish gained or gave up', () => {
  const recipes = new Map([['salmon', [{ ingredient_id: 'fish', quantity: 6 }]],
    ['burger', [{ ingredient_id: 'beef', quantity: 8 }, { ingredient_id: 'bun', quantity: 1 }]]]);
  const usage = withoutPicksUsage(new Map([['fish', 96], ['beef', 104], ['bun', 13]]), [
    { dish_id: 'salmon', sold: 16, without: 11.02 },
    { dish_id: 'burger', sold: 13, without: 15.6 },
  ], recipes);
  assert.ok(Math.abs(usage.get('fish') - 66.12) < 1e-9);
  assert.ok(Math.abs(usage.get('beef') - 124.8) < 1e-9);
  assert.ok(Math.abs(usage.get('bun') - 15.6) < 1e-9);
  const projected = projectedUsage({ status: 'ready', courses: [{ course: 'entree', projected_plates: 50,
    dishes: [{ dish_id: 'salmon', share: 0.4 }, { dish_id: 'burger', share: 0.6 }] }] }, recipes);
  assert.deepEqual([...projected], [['fish', 120], ['beef', 240], ['bun', 30]]);
});

test('only lots that last 30 days or fewer count as perishable', () => {
  // Same romaine numbers as the first fixture, plus tomato sauce good for 2 years and
  // cheese good for 30 days, both used less on the pick night.
  const [one] = fixtures;
  const extra = (ingredient_id, use_by) => ({
    ingredient_id, batches: [{ id: `${ingredient_id}-1`, received: '2026-12-07', use_by, quantity: 10, unit_cost: 5 }],
    usage: [['2026-12-07', 1, 3]],
  });
  const withShelfStable = { ...one, nights: ['2026-12-07'],
    ingredients: [...one.ingredients, extra('tomato sauce', '2028-12-07')] };
  const result = run(withShelfStable).nights.get('2026-12-07');
  assert.equal(result.status, 'settled');
  assert.ok(Math.abs(result.waste_recovered - 2) < 1e-9);
  assert.deepEqual(result.lots.map(l => l.ingredient_id), ['romaine']);

  // Cheese good for exactly 30 days does count: its walk runs past the last night that
  // happened, and this fixture has no forecast, so the night waits for one.
  const withCheese = { ...one, nights: ['2026-12-07'], ingredients: [...one.ingredients, extra('cheese', '2027-01-06')] };
  assert.deepEqual(run(withCheese).nights.get('2026-12-07'),
    { status: 'pending', reason: 'projection_unavailable', ingredient_id: 'cheese', day: '2026-12-10' });
});