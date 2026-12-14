import { batchOrder, inventoryExpiry, inventoryPolicyFor } from '../lib/inventoryPolicy.js';
import { calculateInventory } from '../lib/currentInventory.js';
import test from 'node:test';
import assert from 'node:assert/strict';

import { computeWasteRisk } from '../lib/computeWasteRisk.js';
import { applyInventoryCounts } from '../lib/applyInventoryCounts.js';

const INGREDIENT_ID = 'ingredient-chicken';

function delivery(id, date, quantity) {
  return {
    id,
    invoice_id: `invoice-${id}`,
    ingredient_id: INGREDIENT_ID,
    item_name: 'Chicken Breast',
    quantity,
    unit: 'oz',
    unit_cost: 0.25,
    invoices: {
      id: `invoice-${id}`,
      date,
    },
    ingredients: {
      id: INGREDIENT_ID,
      name: 'Chicken Breast',
      unit: 'oz',
    },
  };
}

function sale(id, date, quantity) {
  return {
    id,
    sale_date: date,
    item_name: 'Chicken Sandwich',
    quantity_sold: quantity,
    refunds: 0,
  };
}

function physicalCount(id, date, quantity, timing = 'after_closing') {
  return {
    id,
    ingredient_id: INGREDIENT_ID,
    effective_date: date,
    count_timing: timing,
    quantity,
    unit: 'oz',
    submitted_at: `${date}T23:00:00Z`,
    ingredients: {
      id: INGREDIENT_ID,
      name: 'Chicken Breast',
      unit: 'oz',
    },
  };
}

function confirmation(id, invoiceItemId, date, quantity) {
  return {
    id,
    invoice_item_id: invoiceItemId,
    status: 'confirmed_wasted',
    confirmed_at: `${date}T16:00:00Z`,
    presumed_qty: quantity,
    confirmed_waste_qty: null,
    adjustment_qty: quantity,
  };
}

function calculate({
  deliveries = [],
  sales = [],
  counts = [],
  confirmations = [],
  timeZone = 'America/New_York',
  throughDate = '2026-11-05',
  activation = null,
} = {}) {
  const invoices = deliveries.map((item) => ({
    id: item.invoice_id,
    date: item.invoices.date,
    delivery_date: item.invoices.delivery_date ?? null,
  }));

  const menuItems = [{
    id: 'dish-1',
    name: 'Chicken Sandwich',
    menu_item_components: [{
      component_ingredients: [{
        quantity: 1,
        unit: 'oz',
        ingredients: {
          id: INGREDIENT_ID,
          name: 'Chicken Breast',
          unit: 'oz',
        },
      }],
    }],
  }];

  // The inventory functions must enforce delivery cutoffs themselves.
  const eligibleDeliveries = deliveries;

  const eligibleSales = sales.filter(
    (item) => item.sale_date <= throughDate
  );

  const policy = inventoryPolicyFor('r1', activation);
  const inputs = {
    ...policy,
    invoiceItems: eligibleDeliveries,
    invoices,
    posSales: eligibleSales,
    menuItems,
    freezeSettings: {},
    keptItemIds: new Set(),
    learnedShelfLives: {},
    confirmationEvents: confirmations,
    timeZone,
  };

  const base = computeWasteRisk(
    eligibleDeliveries,
    invoices,
    eligibleSales,
    menuItems,
    new Date(`${throughDate}T12:00:00`),
    {},
    new Set(),
    {},
    new Map(),
    policy.effectiveDate,
    policy.allowanceOn
  );

  return applyInventoryCounts(
    base,
    inputs,
    counts,
    throughDate
  );
}

function remaining(rows, invoiceItemId) {
  return rows
    .filter((row) => row.invoiceItemId === invoiceItemId)
    .reduce((sum, row) => sum + row.remainingQty, 0);
}

function totalRemaining(rows) {
  return rows.reduce(
    (sum, row) => sum + row.remainingQty,
    0
  );
}

test('POS usage drains delivered stock', () => {
  const rows = calculate({
    deliveries: [delivery('a', '2026-11-01', 100)],
    sales: [sale('sale-1', '2026-11-02', 60)],
  });

  assert.equal(remaining(rows, 'a'), 40);
});

test('confirmed disposal clears the estimated remainder', () => {
  const rows = calculate({
    deliveries: [delivery('a', '2026-11-01', 100)],
    sales: [sale('sale-1', '2026-11-02', 60)],
    confirmations: [
      confirmation('confirmation-a', 'a', '2026-11-03', 40),
    ],
  });

  assert.equal(remaining(rows, 'a'), 0);
});

test('confirmed adjustment cannot make inventory negative', () => {
  const rows = calculate({
    deliveries: [delivery('a', '2026-11-01', 100)],
    sales: [sale('sale-1', '2026-11-02', 90)],
    confirmations: [
      confirmation('confirmation-a', 'a', '2026-11-03', 40),
    ],
  });

  assert.equal(remaining(rows, 'a'), 0);
});

test('confirmation never deducts from another delivery', () => {
  const rows = calculate({
    deliveries: [
      delivery('a', '2026-11-01', 100),
      delivery('b', '2026-11-02', 50),
    ],
    sales: [sale('sale-1', '2026-11-03', 60)],
    confirmations: [
      confirmation('confirmation-a', 'a', '2026-11-04', 40),
    ],
  });

  assert.equal(remaining(rows, 'a'), 0);
  assert.equal(remaining(rows, 'b'), 50);
});

test('physical count before confirmation prevents double deduction', () => {
  const rows = calculate({
    deliveries: [delivery('a', '2026-11-01', 100)],
    sales: [sale('sale-1', '2026-11-02', 60)],
    counts: [physicalCount('count-1', '2026-11-03', 15)],
    confirmations: [
      confirmation('confirmation-a', 'a', '2026-11-04', 40),
    ],
  });

  assert.equal(totalRemaining(rows), 15);
});

test('physical count after confirmation reconciles inventory', () => {
  const rows = calculate({
    deliveries: [delivery('a', '2026-11-01', 100)],
    sales: [sale('sale-1', '2026-11-02', 60)],
    confirmations: [
      confirmation('confirmation-a', 'a', '2026-11-03', 40),
    ],
    counts: [physicalCount('count-1', '2026-11-04', 15)],
  });

  assert.equal(totalRemaining(rows), 15);
});

test('historical inventory excludes future confirmations', () => {
  const rows = calculate({
    deliveries: [delivery('a', '2026-11-01', 100)],
    sales: [sale('sale-1', '2026-11-02', 60)],
    confirmations: [
      confirmation('confirmation-a', 'a', '2026-11-04', 40),
    ],
    throughDate: '2026-11-03',
  });

  assert.equal(remaining(rows, 'a'), 40);
});

test('replaying identical history produces identical inventory', () => {
  const scenario = {
    deliveries: [
      delivery('a', '2026-11-01', 100),
      delivery('b', '2026-11-03', 50),
    ],
    sales: [sale('sale-1', '2026-11-02', 60)],
    confirmations: [
      confirmation('confirmation-a', 'a', '2026-11-04', 40),
    ],
  };

  const first = calculate(scenario);
  const second = calculate(scenario);

  assert.deepEqual(first, second);
});

test('estimated expiration alone does not remove inventory', () => {
  const rows = calculate({
    deliveries: [delivery('a', '2026-10-01', 100)],
    throughDate: '2026-11-05',
  });

  assert.equal(remaining(rows, 'a'), 100);
});


function conversionScenario({
  ingredientId,
  ingredientName,
  trackedUnit,
  recipeUnit,
  recipeQuantity,
  conversionFrom,
  conversionTo,
  factor,
  deliveries,
  sales,
  confirmations = [],
  timeZone = 'America/New_York',
}) {
  const ingredient = {
    id: ingredientId,
    name: ingredientName,
    unit: trackedUnit,
    ingredient_unit_conversions: [{
      id: `conversion-${ingredientId}`,
      ingredient_id: ingredientId,
      from_unit: conversionFrom,
      to_unit: conversionTo,
      factor,
      basis: 'package_label',
      evidence: 'Regression test conversion',
    }],
    ingredient_conversion_default_links: [],
  };

  const invoiceItems = deliveries.map((item) => ({
    id: item.id,
    invoice_id: `invoice-${item.id}`,
    ingredient_id: ingredientId,
    item_name: ingredientName,
    quantity: item.quantity,
    unit: item.unit || trackedUnit,
    unit_cost: 1,
    invoices: {
      id: `invoice-${item.id}`,
      date: item.date,
    },
    ingredients: ingredient,
  }));

  const invoices = invoiceItems.map((item) => ({
    id: item.invoice_id,
    date: item.invoices.date,
    delivery_date: item.invoices.delivery_date ?? null,
  }));

  const menuItems = [{
    id: 'conversion-dish',
    name: 'Conversion Test Dish',
    menu_item_components: [{
      component_ingredients: [{
        quantity: recipeQuantity,
        unit: recipeUnit,
        ingredients: ingredient,
      }],
    }],
  }];

  const posSales = sales.map((item) => ({
    id: item.id,
    item_name: 'Conversion Test Dish',
    quantity_sold: item.quantity,
    refunds: 0,
    sale_date: item.date,
  }));

  const throughDate = '2026-11-05';

  const base = computeWasteRisk(
    invoiceItems,
    invoices,
    posSales,
    menuItems,
    new Date(`${throughDate}T12:00:00`),
    {},
    new Set(),
    {}
  );

  const inputs = {
    invoiceItems,
    invoices,
    posSales,
    menuItems,
    freezeSettings: {},
    keptItemIds: new Set(),
    learnedShelfLives: {},
    confirmationEvents: confirmations,
    timeZone,
  };

  return {
    base,
    replay: applyInventoryCounts(
      base,
      inputs,
      [],
      throughDate
    ),
  };
}

test('saved slice-to-oz conversion deducts American Cheese', () => {
  const { base } = conversionScenario({
    ingredientId: 'american-cheese',
    ingredientName: 'American Cheese',
    trackedUnit: 'oz',
    recipeUnit: 'slice',
    recipeQuantity: 1,
    conversionFrom: 'slice',
    conversionTo: 'oz',
    factor: 0.5,
    deliveries: [{
      id: 'cheese-delivery',
      date: '2026-11-01',
      quantity: 20,
    }],
    sales: [{
      id: 'cheese-sale',
      date: '2026-11-02',
      quantity: 4,
    }],
  });

  // Four slices at 0.5 oz each = 2 oz consumed.
  assert.equal(remaining(base, 'cheese-delivery'), 18);
});

test('saved reverse conversion deducts Green Leaf Lettuce', () => {
  const { base } = conversionScenario({
    ingredientId: 'green-leaf-lettuce',
    ingredientName: 'Green Leaf Lettuce',
    trackedUnit: 'oz',
    recipeUnit: 'each',
    recipeQuantity: 0.0625,
    conversionFrom: 'oz',
    conversionTo: 'each',
    factor: 0.0625,
    deliveries: [{
      id: 'lettuce-delivery',
      date: '2026-11-01',
      quantity: 32,
    }],
    sales: [{
      id: 'lettuce-sale',
      date: '2026-11-02',
      quantity: 2,
    }],
  });

  // 0.0625 each per dish = 1 oz per dish.
  assert.equal(remaining(base, 'lettuce-delivery'), 30);
});

test('converted POS usage drains the correct FIFO delivery', () => {
  const { base } = conversionScenario({
    ingredientId: 'fifo-cheese',
    ingredientName: 'American Cheese',
    trackedUnit: 'oz',
    recipeUnit: 'slice',
    recipeQuantity: 1,
    conversionFrom: 'slice',
    conversionTo: 'oz',
    factor: 0.5,
    deliveries: [
      {
        id: 'older-cheese',
        date: '2026-11-01',
        quantity: 2,
      },
      {
        id: 'newer-cheese',
        date: '2026-11-02',
        quantity: 10,
      },
    ],
    sales: [{
      id: 'fifo-sale',
      date: '2026-11-03',
      quantity: 6,
    }],
  });

  // Three ounces consumed: first 2 from older, then 1 from newer.
  assert.equal(remaining(base, 'older-cheese'), 0);
  assert.equal(remaining(base, 'newer-cheese'), 9);
});

test('inventory replay uses the same approved conversion as FIFO', () => {
  const { base, replay } = conversionScenario({
    ingredientId: 'replay-cheese',
    ingredientName: 'American Cheese',
    trackedUnit: 'oz',
    recipeUnit: 'slice',
    recipeQuantity: 1,
    conversionFrom: 'slice',
    conversionTo: 'oz',
    factor: 0.5,
    deliveries: [{
      id: 'replay-delivery',
      date: '2026-11-01',
      quantity: 20,
    }],
    sales: [{
      id: 'replay-sale',
      date: '2026-11-02',
      quantity: 4,
    }],
    confirmations: [{
      id: 'replay-confirmation',
      invoice_item_id: 'replay-delivery',
      status: 'confirmed_wasted',
      confirmed_at: '2026-11-04T16:00:00Z',
      presumed_qty: 0,
      confirmed_waste_qty: null,
      adjustment_qty: 0,
    }],
  });

  assert.equal(remaining(base, 'replay-delivery'), 18);
  assert.equal(remaining(replay, 'replay-delivery'), 18);
});

test('future deliveries stay out of inventory while physical counts remain usable', () => {
  const future = delivery('future', '2026-11-01', 100);
  future.invoices.delivery_date = '2999-12-31';

  assert.equal(
    totalRemaining(calculate({ deliveries: [future] })),
    0
  );

  const counted = calculate({
    deliveries: [future],
    counts: [
      physicalCount('count-future', '2026-11-04', 20),
    ],
  });

  assert.equal(totalRemaining(counted), 20);
  assert.ok(
    counted.every(row => row.stockSource === 'count')
  );
});

test('delivered stock is included even when its invoice date is later than the cutoff', () => {
  const received = delivery('received', '2026-11-10', 100);
  received.invoices.delivery_date = '2026-11-02';

  const rows = calculate({
    deliveries: [received],
    sales: [
      sale('received-sale', '2026-11-03', 25),
    ],
  });

  assert.equal(remaining(rows, 'received'), 75);
  assert.equal(rows[0].deliveryDate, '2026-11-02');
});

test('unknown delivery and invoice dates do not create inventory', () => {
  const unknown = delivery('unknown', null, 100);
  unknown.invoices.delivery_date = null;

  assert.equal(
    totalRemaining(calculate({ deliveries: [unknown] })),
    0
  );
});

test('sales before actual delivery do not consume that delivery', () => {
  const received = delivery('later-arrival', '2026-11-01', 100);
  received.invoices.delivery_date = '2026-11-03';

  const rows = calculate({
    deliveries: [received],
    sales: [
      sale('before-arrival', '2026-11-02', 20),
      sale('after-arrival', '2026-11-04', 30),
    ],
  });

  assert.equal(remaining(rows, 'later-arrival'), 70);
});

test('FIFO follows delivery order when invoice dates have the opposite order', () => {
  const later = delivery('later-batch', '2026-11-01', 100);
  later.invoices.delivery_date = '2026-11-04';

  const earlier = delivery('earlier-batch', '2026-11-03', 100);
  earlier.invoices.delivery_date = '2026-11-02';

  const rows = calculate({
    deliveries: [later, earlier],
    sales: [
      sale('first-sale', '2026-11-03', 60),
      sale('second-sale', '2026-11-05', 50),
    ],
  });

  assert.equal(remaining(rows, 'earlier-batch'), 0);
  assert.equal(remaining(rows, 'later-batch'), 90);
});

test('stock age and remaining shelf life start at delivery date', () => {
  const received = delivery('age-test', '2026-11-01', 100);
  received.invoices.delivery_date = '2026-11-03';

  const [row] = calculate({
    deliveries: [received],
  });

  assert.equal(row.daysSinceDelivery, 2);
  assert.equal(row.daysLeft, row.shelfLife - 2);
  assert.equal(row.deliveryDate, '2026-11-03');
});

test('delivery-date corrections rebuild stock deterministically', () => {
  const received = delivery('corrected', '2026-11-01', 100);
  received.invoices.delivery_date = '2026-11-03';

  const scenario = {
    deliveries: [received],
    sales: [
      sale('correction-before', '2026-11-02', 30),
      sale('correction-after', '2026-11-04', 20),
    ],
  };

  assert.equal(
    remaining(calculate(scenario), 'corrected'),
    80
  );

  received.invoices.delivery_date = '2026-11-01';

  const rebuilt = calculate(scenario);

  assert.equal(remaining(rebuilt, 'corrected'), 50);
  assert.deepEqual(calculate(scenario), rebuilt);

  received.invoices.delivery_date = '2999-12-31';

  assert.equal(totalRemaining(calculate(scenario)), 0);
});

test('a confirmation before the corrected delivery date cannot deduct that stock', () => {
  const received = delivery('confirmation-date', '2026-11-01', 100);
  received.invoices.delivery_date = '2026-11-03';

  const rows = calculate({
    deliveries: [received],
    confirmations: [
      confirmation(
        'too-early',
        'confirmation-date',
        '2026-11-02',
        100
      ),
    ],
  });

  assert.equal(remaining(rows, 'confirmation-date'), 100);
});

test('confirmation replay assigns events to the restaurant local day', () => {
  const event = {
    ...confirmation('timezone-confirmation', 'a', '2026-11-03', 20),
    confirmed_at: '2026-11-04T06:00:00Z',
  };

  const eastern = calculate({
    timeZone: 'America/New_York',
    deliveries: [delivery('a', '2026-11-01', 100)],
    confirmations: [event],
    throughDate: '2026-11-03',
  });

  const pacific = calculate({
    timeZone: 'America/Los_Angeles',
    deliveries: [delivery('a', '2026-11-01', 100)],
    confirmations: [event],
    throughDate: '2026-11-03',
  });

  assert.equal(remaining(eastern, 'a'), 100);
  assert.equal(remaining(pacific, 'a'), 80);
});

test('confirmation replay cannot guess an unconfigured time zone', () => {
  assert.throws(
    () => calculate({
      timeZone: null,
      deliveries: [delivery('a', '2026-11-01', 100)],
      confirmations: [
        confirmation('timezone-confirmation', 'a', '2026-11-03', 20),
      ],
    }),
    { code: 'RESTAURANT_TIMEZONE_REQUIRED' }
  );
});


test('sales and count replay switch batch order on the same day', () => {
  const old = delivery('old', '2026-11-01', 1);
  old.unit = 'can';
  old.ingredients.ingredient_unit_conversions = [{
    id: 'can-size', ingredient_id: INGREDIENT_ID, from_unit: 'can',
    to_unit: 'oz', factor: 10, basis: 'package_label', evidence: '10 oz',
  }];
  const invoiceItems = [old, delivery('fresh', '2026-11-02', 10)];
  const invoices = invoiceItems.map(item => item.invoices);
  const posSales = [sale('a', '2026-11-02', 3), sale('b', '2026-11-03', 4)];
  const menuItems = [{
    id: 'dish-1', name: 'Chicken Sandwich',
    menu_item_components: [{ component_ingredients: [
      { quantity: 1, unit: 'oz', ingredients: old.ingredients },
    ] }],
  }];
  const effectiveDate = '2026-11-03';
  const args = [invoiceItems, invoices, posSales, menuItems, new Date('2026-11-03T12:00:00')];
  const legacy = computeWasteRisk(...args);
  assert.equal(remaining(legacy, 'old'), 3);
  const base = computeWasteRisk(...args, {}, new Set(), {}, new Map(), effectiveDate);
  const replay = applyInventoryCounts(base, {
    invoiceItems, invoices, posSales, menuItems, effectiveDate,
    freezeSettings: {}, keptItemIds: new Set(), learnedShelfLives: {},
    timeZone: 'America/New_York',
  }, [physicalCount('check', '2026-11-02', 17)], '2026-11-03');
  for (const rows of [base, replay]) {
    assert.equal(remaining(rows, 'old'), 7);
    assert.equal(remaining(rows, 'fresh'), 6);
  }
});

test('inventory rejects another restaurant activation before reading sales', async () => {
  await assert.rejects(
    calculateInventory({
      rpc: async () => ({ data: { restaurant_id: 'r2', effective_date: '2026-11-03' } }),
    }, 'r1', '2026-11-03'),
    /restaurant mismatch/
  );
});

test('new deliveries enter the order and undated stock stays last', () => {
  const batches = [
    { id: 'count', deliveryDate: null, shelfLife: null },
    { id: 'old', deliveryDate: '2026-11-01', shelfLife: 5 },
    { id: 'tie', deliveryDate: '2026-11-02', shelfLife: 4 },
  ];
  const orderOn = batchOrder(batches, '2026-11-03', inventoryExpiry);
  const ids = day => orderOn(day).map(b => b.id);
  assert.deepEqual(ids('2026-11-03'), ['old', 'tie', 'count']);
  batches.push({ id: 'new', deliveryDate: '2026-11-04', shelfLife: 1 });
  assert.deepEqual(ids('2026-11-04'), ['new', 'old', 'tie', 'count']);
  assert.deepEqual(batches.map(b => b.id), ['count', 'old', 'tie', 'new']);
});


test('POS depletion uses the rate on each date exactly once', () => {
  const options = {
    deliveries: [delivery('a', '2026-11-01', 500)],
    sales: [
      sale('a', '2026-11-02', 100),
      sale('b', '2026-11-03', 100),
      sale('c', '2026-11-04', 100),
    ],
  };
  const activation = {
    restaurant_id: 'r1', effective_date: '2026-11-03',
    allowance_changes: [
      { restaurant_id: 'r1', effective_date: '2026-11-04', allowance_bps: 500 },
    ],
  };
  assert.equal(remaining(calculate(options), 'a'), 200);
  const rows = calculate({ ...options, activation });
  assert.equal(remaining(rows, 'a'), 192);
  assert.equal(rows[0].invoicedQty, 500);
  assert.equal(rows[0].unitCost, 0.25);
  const replay = calculate({
    ...options, activation,
    counts: [physicalCount('check', '2026-11-02', 400)],
  });
  assert.equal(remaining(replay, 'a'), 192);
});

test('counts and confirmed disposal stay raw after activation', () => {
  const options = {
    activation: { restaurant_id: 'r1', effective_date: '2026-11-01' },
    deliveries: [delivery('a', '2026-11-01', 500)],
    sales: [sale('a', '2026-11-03', 100)],
  };
  assert.equal(remaining(calculate({
    ...options, counts: [physicalCount('check', '2026-11-02', 300)],
  }), 'a'), 197);
  assert.equal(remaining(calculate({
    ...options, confirmations: [confirmation('waste', 'a', '2026-11-04', 50)],
  }), 'a'), 347);
});

test('allowance history rejects foreign, duplicate and invalid rates', () => {
  const row = { restaurant_id: 'r1', effective_date: '2026-11-02', allowance_bps: 0 };
  const policy = change => inventoryPolicyFor('r1', {
    restaurant_id: 'r1', effective_date: '2026-11-01', allowance_changes: [change],
  });
  assert.equal(policy(row).allowanceOn('2026-11-02'), 0);
  assert.throws(() => policy({ ...row, restaurant_id: 'r2' }), /mismatch/);
  assert.throws(() => policy({ ...row, effective_date: '2026-11-01' }), /increasing/);
  assert.throws(() => policy({ ...row, allowance_bps: -1 }), /Invalid/);
});