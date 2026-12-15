import test from 'node:test';
import assert from 'node:assert/strict';
import { changed, nightOutcome, pinnedRun, recordValueRun, scoreValueNights } from '../lib/valueMorningJob.js';
import { buildValueInventory } from '../lib/valueInventoryInputs.js';
import { fakeSupabase } from './helpers/fakeSupabase.js';
import { R, restaurantTables, rpcs } from './fixtures/value-morning-restaurant.js';

// Thu Dec 11, 10:00 in New York: the morning after Wed Dec 10.
const now = new Date('2026-12-11T15:00:00Z');
const close = (a, b) => Math.abs(a - b) < 1e-6;

test('inventory inputs: lots, daily usage, recipes and costs by date', () => {
  const t = restaurantTables();
  const inventory = buildValueInventory({
    invoices: t.invoices, invoiceItems: t.invoice_items, posSales: t.pos_sales, menuItems: t.menu_items,
    freezeSettings: {}, keptItemIds: new Set(), learnedShelfLives: {}, timeZone: 'America/New_York',
  }, '2026-12-10');
  const salmon = inventory.ingredients.find(i => i.ingredient_id === 'salmon');
  assert.deepEqual(salmon.batches, [{ id: 'line-salmon', received: '2026-12-07', use_by: '2026-12-09', quantity: 200, unit_cost: 1 }]);
  assert.deepEqual(salmon.usage.get('2026-12-08'), { actual: 60 });
  assert.deepEqual(inventory.recipesByMenuItem.get('m-burger'), [{ ingredient_id: 'ground beef', quantity: 8 }]);
  assert.equal(inventory.recipeCost('m-salmon', '2026-12-08'), 6);
  assert.equal(inventory.recipeCost('m-salmon', '2026-12-06'), null);
});

test('the morning job scores and settles the pick night, then leaves it alone', async () => {
  const db = fakeSupabase(restaurantTables(), rpcs);
  const result = await scoreValueNights(db, R, { now, skipIfDone: true });
  assert.equal(result.status, 'scored');
  assert.equal(result.morning, '2026-12-11');
  assert.deepEqual(result.written, [{ night: '2026-12-08', status: 'settled' }]);

  const [row] = db.tables.value_nights;
  assert.equal(row.revision, 1);
  assert.equal(row.run_id, 'run-dec8');
  assert.equal(row.reason, 'settled');
  assert.ok(close(row.profit_lift, 20));
  // Salmon (good through Wed, 3% allowance): without picks 57.86 oz out, as it happened 45.50: +12.36.
  // Beef (good through Thu): without 44.56 oz out, as it happened 61.04, at $0.50: -8.24. Night +4.12.
  assert.ok(close(row.waste_recovered, 4.12), String(row.waste_recovered));
  assert.deepEqual(row.snapshot.lift.dishes.filter(d => !d.picked).map(d => d.without), [8]);

  await recordValueRun(db, R, result);
  assert.equal((await scoreValueNights(db, R, { now, skipIfDone: true })).status, 'done_earlier');
  const again = await scoreValueNights(db, R, { now });
  assert.deepEqual(again.written, []);
  assert.deepEqual(again.audited, []);
  assert.equal(db.tables.value_nights.length, 1);
});

test('a settled night that would now come out differently gets one audit row', async () => {
  const db = fakeSupabase(restaurantTables(), rpcs);
  await scoreValueNights(db, R, { now });
  db.tables.invoice_items[1].unit_cost = 0.75;
  const result = await scoreValueNights(db, R, { now });
  assert.deepEqual(result.audited, [{ night: '2026-12-08' }]);
  const audit = db.tables.value_nights.at(-1);
  assert.equal(audit.status, 'audit');
  assert.equal(audit.revision, 2);
  assert.equal(audit.profit_lift, null);
  await scoreValueNights(db, R, { now });
  assert.equal(db.tables.value_nights.length, 2);
});

test('usage past the stock on record holds the night and lists the day until it is answered', async () => {
  const db = fakeSupabase(restaurantTables({ salmonDelivered: 50 }), rpcs);
  let result = await scoreValueNights(db, R, { now });
  let row = db.tables.value_nights.at(-1);
  assert.equal(row.status, 'pending');
  assert.equal(row.reason, 'missing_invoice');
  assert.ok(close(row.profit_lift, 20));
  assert.equal(row.waste_recovered, null);
  // Only 50 oz of salmon is on record, and every night from Tuesday on used more than was left.
  const days = ['2026-12-08', '2026-12-09', '2026-12-10'];
  assert.deepEqual(db.tables.value_shortfalls.map(s => [s.ingredient_key, s.business_date, s.ingredient_name]),
    days.map(d => ['salmon', d, 'Salmon']));
  assert.equal(result.shortfalls, 3);

  for (const business_date of days) {
    db.tables.value_shortfall_answers.push({ restaurant_id: R, ingredient_key: 'salmon', business_date,
      answer: 'recipes_differ' });
  }
  result = await scoreValueNights(db, R, { now });
  row = db.tables.value_nights.at(-1);
  assert.equal(row.revision, 2);
  assert.equal(row.status, 'settled');

  // Once the invoice is in, the day drops off the list.
  db.tables.invoice_items[0].quantity = 200;
  await scoreValueNights(db, R, { now });
  assert.deepEqual(db.tables.value_shortfalls, []);
});

test('the job waits for the day projection, and a preview writes nothing', async () => {
  const tables = restaurantTables();
  tables.projection_forecast_runs.pop();
  const db = fakeSupabase(tables, rpcs);
  assert.equal((await scoreValueNights(db, R, { now })).status, 'waiting_for_projection');

  const fresh = fakeSupabase(restaurantTables(), { ...rpcs, restaurant_inventory_policy: () => null });
  assert.equal((await scoreValueNights(fresh, R, { now })).status, 'not_activated');
  const preview = await scoreValueNights(fresh, R, { preview: { effectiveDate: '2026-12-07', through: '2026-12-10' } });
  assert.equal(preview.status, 'preview');
  assert.equal(preview.nights[0].outcome.status, 'settled');
  assert.equal(fresh.log.inserts.length + fresh.log.upserts.length, 0);
});

test('outcome, change detection and the pinned forecast run', () => {
  const ready = { status: 'ready', profit_lift: 5 };
  assert.deepEqual(nightOutcome({ status: 'pending', reason: 'sales_not_complete' }, null),
    { status: 'pending', reason: 'sales_not_complete', profit_lift: null, waste_recovered: null });
  assert.deepEqual(nightOutcome(ready, { status: 'projected', waste_recovered: 2 }),
    { status: 'open', reason: 'projected', profit_lift: 5, waste_recovered: 2 });
  assert.deepEqual(nightOutcome(ready, { status: 'pending', reason: 'missing_invoice' }),
    { status: 'pending', reason: 'missing_invoice', profit_lift: 5, waste_recovered: null });

  const previous = { status: 'open', reason: 'projected', profit_lift: '5.000000', waste_recovered: '2' };
  assert.equal(changed(previous, { status: 'open', reason: 'projected', profit_lift: 5.0000001, waste_recovered: 2 }), false);
  assert.equal(changed(previous, { status: 'open', reason: 'projected', profit_lift: 5, waste_recovered: 2.01 }), true);
  assert.equal(changed(null, { status: 'pending' }), true);

  const runs = [{ id: 'a', run_date: '2026-12-06', issued_at: '1' }, { id: 'b', run_date: '2026-12-08', issued_at: '1' },
    { id: 'c', run_date: '2026-12-08', issued_at: '2' }, { id: 'd', run_date: '2026-12-09', issued_at: '1' }];
  const nights = ['a', 'b', 'c', 'd'].map(run_id => ({ run_id, target_date: '2026-12-08' }));
  assert.equal(pinnedRun(runs, nights, '2026-12-08').id, 'c');
  assert.equal(pinnedRun(runs, nights.slice(0, 1), '2026-12-08').id, 'a');
  assert.equal(pinnedRun(runs, [], '2026-12-08'), null);
});

test('a pick night the projection had closed is skipped and does not hold earlier nights', async () => {
  const withClosedPick = () => {
    const t = restaurantTables();
    t.ai_recommendations.push({ restaurant_id: R, generated_date: '2026-12-09', recommendations: [{ title: 'Burger' }] });
    t.projection_forecast_nights.push({ restaurant_id: R, run_id: 'run-dec8', target_date: '2026-12-09' });
    return t;
  };
  const closed = {
    ...rpcs,
    value_course_input: args => (args.p_date === '2026-12-09'
      ? { night: { restaurant_id: R, run_id: args.p_run, target_date: args.p_date, availability: 'closed' }, dishes: [] }
      : rpcs.value_course_input(args)),
    value_service_sales: args => (args.p_date === '2026-12-09'
      ? { status: 'ready', dishes: [{ dish_id: 'd-salmon', sold: 0, picked: false }, { dish_id: 'd-burger', sold: 0, picked: true }] }
      : rpcs.value_service_sales(args)),
  };
  const db = fakeSupabase(withClosedPick(), closed);
  const result = await scoreValueNights(db, R, { now });
  assert.deepEqual(result.written, [{ night: '2026-12-08', status: 'settled' }]);
  assert.ok(close(db.tables.value_nights[0].waste_recovered, 4.12));

  const preview = await scoreValueNights(fakeSupabase(withClosedPick(), { ...closed, restaurant_inventory_policy: () => null }),
    R, { preview: { effectiveDate: '2026-12-07', through: '2026-12-10' } });
  assert.deepEqual(preview.nights.map(n => [n.night, n.outcome.status]),
    [['2026-12-08', 'settled'], ['2026-12-09', 'closed']]);
});

test('a night ahead the projection has closed uses nothing instead of holding the walk', async () => {
  // Thu Dec 10 morning: Wed Dec 9 is the last night that happened, and the projection has
  // Thu Dec 10 closed. The beef lot is good through Thu, so the walk for Tue Dec 8 crosses it.
  const morning = new Date('2026-12-10T15:00:00Z');
  const tables = restaurantTables();
  tables.projection_forecast_runs.push({ id: 'run-dec10', restaurant_id: R, run_date: '2026-12-10', issued_at: '2026-12-10T11:00:00Z' });
  tables.projection_forecast_nights.push({ restaurant_id: R, run_id: 'run-dec10', target_date: '2026-12-10' });
  const closedAhead = {
    ...rpcs,
    value_course_input: args => (args.p_run === 'run-dec10'
      ? { night: { restaurant_id: R, run_id: args.p_run, target_date: args.p_date, availability: 'closed' }, dishes: [] }
      : rpcs.value_course_input(args)),
  };
  const db = fakeSupabase(tables, closedAhead);
  const result = await scoreValueNights(db, R, { now: morning });
  assert.deepEqual(result.written, [{ night: '2026-12-08', status: 'open' }]);
  // Salmon is settled as before (+12.36). Beef with nothing used on Thu: without picks
  // 234.08 - 65.92 - 57.68 = 110.48 out, as it happened 234.08 - 49.44 - 57.68 = 126.96 out.
  // (110.48 - 126.96) x 0.50 = -8.24. Night +4.12, still open until Thursday has happened.
  assert.ok(close(db.tables.value_nights[0].waste_recovered, 4.12), String(db.tables.value_nights[0].waste_recovered));
});