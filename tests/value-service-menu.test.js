import test from 'node:test';
import assert from 'node:assert/strict';
import { serviceMenuFacts } from '../lib/valueServiceMenu.js';

const opens = '2026-12-11T15:00:00.000Z';
let revision = 0;
const at = (minutes, source, source_id, state) => ({
  source, source_id, revision: ++revision, state,
  observed_at: new Date(Date.parse(opens) + minutes * 60000).toISOString(),
});
const menu = (price, archived_at = null) => ({ price, archived_at });
const pos = (menu_item_id, price, is_active = true, removed_at = null) =>
  ({ menu_item_id, price, is_active, removed_at, pos_system: 'shift4', external_id: 'x' });

const dishes = [
  { dish_id: 'burger', menu_item_id: 'm-burger' },
  { dish_id: 'special', menu_item_id: 'm-special' },
  { dish_id: 'fish', menu_item_id: 'm-fish' },
  { dish_id: 'soup', menu_item_id: 'm-soup' },
  { dish_id: 'pie', menu_item_id: 'm-pie' },
];
const history = [
  at(-600, 'menu_items', 'm-burger', menu(17)),
  at(-600, 'pos_menu_items', 'p-burger', pos('m-burger', 18)),
  // 86'd before opening, back on the POS two hours into service at a new price
  at(-600, 'menu_items', 'm-special', menu(30)),
  at(-60, 'pos_menu_items', 'p-special', pos('m-special', 32, false)),
  at(120, 'pos_menu_items', 'p-special', pos('m-special', 34, true)),
  // off the POS all night
  at(-600, 'menu_items', 'm-fish', menu(28)),
  at(-600, 'pos_menu_items', 'p-fish', pos('m-fish', 28, false)),
  // no POS row at all: judged by the menu, which has it
  at(-600, 'menu_items', 'm-soup', menu(9)),
  // archived on the menu, though the POS still lists it
  at(-600, 'menu_items', 'm-pie', menu(8, '2026-12-01T00:00:00Z')),
  at(-600, 'pos_menu_items', 'p-pie', pos('m-pie', 8)),
];

test('dishes the POS never offered that night are dropped, and prices are the ones in force', () => {
  const result = serviceMenuFacts({ opens, history, dishes }, new Map([['burger', 9]]));
  assert.equal(result.status, 'ready');
  assert.deepEqual([...result.unavailable].sort(), ['fish', 'pie']);
  assert.deepEqual(result.dishes.get('burger'),
    { menu_item_id: 'm-burger', available: true, catalog_price: 18, menu_price: 17 });
  assert.deepEqual(result.dishes.get('special'),
    { menu_item_id: 'm-special', available: true, catalog_price: 34, menu_price: 30 });
  assert.equal(result.dishes.get('soup').catalog_price, null);
  assert.equal(result.dishes.get('soup').menu_price, 9);
});

test('a dish that sold is kept even when the catalog had it off', () => {
  const result = serviceMenuFacts({ opens, history, dishes }, new Map([['fish', 2]]));
  assert.ok(!result.unavailable.has('fish'));
  assert.equal(result.dishes.get('fish').available, false);
});

test('a night with no service window stays pending', () => {
  assert.deepEqual(serviceMenuFacts(null), { status: 'pending', reason: 'service_menu_unavailable' });
});