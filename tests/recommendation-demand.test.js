import test from 'node:test';
import assert from 'node:assert/strict';

import {
  selectProjectedDemand,
  applyRecommendationDemand,
  readRecommendationDemand,
} from '../lib/ai/recommendationDemand.js';

import {
  scoreRecommendationCandidates,
  prepareRecommendationPool,
} from '../lib/ai/recommendationScoring.js';

const demandOnly = {
  inventoryWeight: 0,
  profitabilityWeight: 0,
  salesWeight: 100,
  shortlistSize: 12,
};

test('only verified clean-baseline forecast rows supply demand', () => {
  const forecasts = selectProjectedDemand([
    {
      expected: '20.5',
      status: 'ok',
      baseline_method: 'CLEAN ONLY',
      projection_dishes: { menu_item_id: 'a' },
    },
    {
      expected: 100,
      status: 'needs_baseline',
      baseline_method: 'CLEAN ONLY',
      projection_dishes: { menu_item_id: 'b' },
    },
    {
      expected: 50,
      status: 'ok',
      baseline_method: 'OTHER',
      projection_dishes: { menu_item_id: 'c' },
    },
  ]);

  assert.deepEqual(
    [...forecasts.entries()],
    [['a', 20.5]]
  );
});


test('projected demand overrides contradictory recent sales', () => {
  const menu = [
    { id: 'a', name: 'Steak', qty7d: 100 },
    { id: 'b', name: 'Salmon', qty7d: 5 },
  ];

  const enriched = applyRecommendationDemand(
    menu,
    {
      input: { mode: 'projection' },
      byMenuItem: new Map([
        ['a', 4],
        ['b', 20],
      ]),
    }
  );

  const result = scoreRecommendationCandidates(
    enriched,
    demandOnly
  );

  assert.equal(
    result.candidates[0].name,
    'Salmon'
  );

  assert.equal(
    result.candidates[0]
      .recommendationScoring.scores.sales,
    100
  );
});


test('missing projections do not silently mix in seven-day sales', () => {
  const items = applyRecommendationDemand(
    [
      { id: 'a', name: 'Steak', qty7d: 50 },
      { id: 'b', name: 'Salmon', qty7d: 100 },
    ],
    {
      input: { mode: 'projection' },
      byMenuItem: new Map([['a', 10]]),
    }
  );

  const result = scoreRecommendationCandidates(
    items,
    demandOnly
  );

  const salmon = result.candidates.find(
    item => item.name === 'Salmon'
  );

  assert.equal(
    salmon.recommendationScoring.scores.sales,
    null
  );
});


test('zero projected demand never receives a perfect score', () => {
  const result = scoreRecommendationCandidates(
    [
      {
        name: 'Steak',
        demandSource: 'projection',
        projectedUnits: 0,
      },
      {
        name: 'Salmon',
        demandSource: 'projection',
        projectedUnits: 0,
      },
    ],
    demandOnly
  );

  for (const item of result.candidates) {
    assert.equal(
      item.recommendationScoring.scores.sales,
      0
    );
  }
});


test('verified projected demand can score dishes without recipes', () => {
  const result = prepareRecommendationPool(
    [
      {
        name: 'Steak',
        hasRecipe: false,
        demandSource: 'projection',
        projectedUnits: 12,
      },
      {
        name: 'Salmon',
        hasRecipe: false,
        demandSource: 'projection',
        projectedUnits: 5,
      },
    ],
    demandOnly
  );

  assert.equal(result.menuOnly, false);
  assert.equal(result.candidates[0].name, 'Steak');
});


test('recent sales remain the fallback when projections are unavailable', () => {
  const items = applyRecommendationDemand(
    [
      { name: 'Steak', qty7d: 50 },
      { name: 'Salmon', qty7d: 10 },
    ],
    {
      input: { mode: 'legacy' },
      byMenuItem: new Map(),
    }
  );

  const result = scoreRecommendationCandidates(
    items,
    demandOnly
  );

  assert.equal(
    result.candidates[0].name,
    'Steak'
  );
});

const serviceDate = '2026-12-20';
const observedAt = '2026-12-20T15:00:00Z';
const restaurantId = 'test-restaurant';

function forecastRow(id, expected, overrides = {}) {
  return {
    dish_id: `dish-${id}`,
    status: 'ok',
    baseline_method: 'CLEAN ONLY',
    expected,
    projection_dishes: {
      menu_item_id: id,
    },
    ...overrides,
  };
}

function currentForecast(overrides = {}) {
  return {
    id: 'forecast-run-1',
    run_date: '2026-12-20',
    issued_at: '2026-12-20T10:00:00Z',
    source_through: '2026-12-18',
    projection_forecast_nights: [
      {
        target_date: serviceDate,
        availability: 'available',
      },
    ],
    ...overrides,
  };
}

function mockForecastDatabase({
  enabled = true,
  run = currentForecast(),
  rows = [],
  failPage = null,
} = {}) {
  const calls = [];

  const db = {
    from(table) {
      const query = {};

      for (const method of [
        'select',
        'eq',
        'gte',
        'lte',
        'order',
        'limit',
      ]) {
        query[method] = (...args) => {
          calls.push({ table, method, args });
          return query;
        };
      }

      query.maybeSingle = async () => {
        calls.push({
          table,
          method: 'maybeSingle',
          args: [],
        });

        if (table === 'projection_restaurant_config') {
          return {
            data: { enabled },
            error: null,
          };
        }

        if (table === 'projection_forecast_runs') {
          return {
            data: run,
            error: null,
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      query.range = async (start, end) => {
        calls.push({
          table,
          method: 'range',
          args: [start, end],
        });

        if (table !== 'projection_forecast_dishes') {
          throw new Error(`Unexpected table: ${table}`);
        }

        if (start === failPage) {
          return {
            data: null,
            error: { code: '57014' },
          };
        }

        return {
          data: rows.slice(start, end + 1),
          error: null,
        };
      };

      return query;
    },
  };

  return { db, calls };
}

test('published forecasts flow through the reader and scoring across pages', async () => {
  const rows = [
    forecastRow('a', 4),
    ...Array.from(
      { length: 499 },
      (_, index) => forecastRow(`extra-${index}`, 1)
    ),
    forecastRow('b', '25.5'),
  ];

  const { db, calls } = mockForecastDatabase({ rows });

  const demand = await readRecommendationDemand(
    db,
    restaurantId,
    serviceDate,
    observedAt
  );

  assert.equal(demand.input.mode, 'projection');
  assert.equal(demand.input.run_id, 'forecast-run-1');
  assert.equal(demand.input.source_through, '2026-12-18');
  assert.equal(demand.input.service_date, serviceDate);
  assert.equal(demand.input.matched_dishes, 501);

  assert.equal(demand.byMenuItem.get('a'), 4);
  assert.equal(demand.byMenuItem.get('b'), 25.5);

  const ranges = calls
    .filter(call => call.method === 'range')
    .map(call => call.args);

  assert.deepEqual(ranges, [
    [0, 499],
    [500, 999],
  ]);

  // Every database read must be scoped to the restaurant.
  for (const table of [
    'projection_restaurant_config',
    'projection_forecast_runs',
    'projection_forecast_dishes',
  ]) {
    assert.ok(
      calls.some(call =>
        call.table === table &&
        call.method === 'eq' &&
        call.args[0] === 'restaurant_id' &&
        call.args[1] === restaurantId
      )
    );
  }

  // Only the target service date and selected run qualify.
  assert.ok(
    calls.some(call =>
      call.table === 'projection_forecast_dishes' &&
      call.method === 'eq' &&
      call.args[0] === 'target_date' &&
      call.args[1] === serviceDate
    )
  );

  assert.ok(
    calls.some(call =>
      call.table === 'projection_forecast_dishes' &&
      call.method === 'eq' &&
      call.args[0] === 'run_id' &&
      call.args[1] === 'forecast-run-1'
    )
  );

  // Future runs must not be used.
  assert.ok(
    calls.some(call =>
      call.table === 'projection_forecast_runs' &&
      call.method === 'lte' &&
      call.args[0] === 'issued_at' &&
      call.args[1] === observedAt
    )
  );

  assert.ok(
    calls.some(call =>
      call.table === 'projection_forecast_runs' &&
      call.method === 'gte' &&
      call.args[0] === 'run_date' &&
      call.args[1] === '2026-12-19'
    )
  );

  const menu = applyRecommendationDemand(
    [
      {
        id: 'a',
        name: 'Steak',
        hasRecipe: false,
        qty7d: 500,
      },
      {
        id: 'b',
        name: 'Salmon',
        hasRecipe: false,
        qty7d: 2,
      },
      {
        id: 'missing',
        name: 'Chicken',
        hasRecipe: false,
        qty7d: 1000,
      },
    ],
    demand
  );

  const result = prepareRecommendationPool(
    menu,
    demandOnly
  );

  assert.equal(result.menuOnly, false);
  assert.equal(result.candidates[0].name, 'Salmon');

  const chicken = menu.find(item => item.id === 'missing');

  assert.equal(chicken.projectedUnits, null);
  assert.equal(chicken.demandSource, 'projection');
});

const fallbackScenarios = [
  {
    name: 'disabled projections',
    options: { enabled: false },
    reason: 'projections_disabled',
  },
  {
    name: 'missing recent forecast',
    options: { run: null },
    reason: 'no_recent_projection',
  },
  {
    name: 'stale forecast source',
    options: {
      run: currentForecast({
        source_through: '2026-12-17',
      }),
    },
    reason: 'projection_source_stale',
  },
  {
    name: 'closed forecast night',
    options: {
      run: currentForecast({
        projection_forecast_nights: [
          {
            target_date: serviceDate,
            availability: 'closed',
          },
        ],
      }),
    },
    reason: 'forecast_unavailable',
  },
  {
    name: 'insufficiently verified forecasts',
    options: {
      rows: [
        forecastRow('a', 100, {
          baseline_method: 'CLEAN PRIOR',
        }),
        forecastRow('b', 200, {
          baseline_method:
            'BASELINE INCLUDES RECOMMENDATION NIGHTS',
        }),
      ],
    },
    reason: 'no_verified_dish_forecasts',
  },
];

for (const scenario of fallbackScenarios) {
  test(`${scenario.name} falls back to recent sales`, async () => {
    const { db } = mockForecastDatabase(
      scenario.options
    );

    const demand = await readRecommendationDemand(
      db,
      restaurantId,
      serviceDate,
      observedAt
    );

    assert.equal(demand.input.mode, 'legacy');
    assert.equal(demand.input.reason, scenario.reason);
    assert.equal(demand.byMenuItem.size, 0);

    const menu = applyRecommendationDemand(
      [
        {
          id: 'a',
          name: 'Steak',
          hasRecipe: true,
          qty7d: 50,
        },
        {
          id: 'b',
          name: 'Salmon',
          hasRecipe: true,
          qty7d: 10,
        },
      ],
      demand
    );

    const result = prepareRecommendationPool(
      menu,
      demandOnly
    );

    assert.equal(result.menuOnly, false);
    assert.equal(result.candidates[0].name, 'Steak');
  });
}

test('a later forecast page failure discards partial projection data', async () => {
  const rows = Array.from(
    { length: 501 },
    (_, index) => forecastRow(`item-${index}`, 10)
  );

  const { db } = mockForecastDatabase({
    rows,
    failPage: 500,
  });

  const demand = await readRecommendationDemand(
    db,
    restaurantId,
    serviceDate,
    observedAt
  );

  assert.equal(demand.input.mode, 'legacy');
  assert.equal(
    demand.input.reason,
    'projection_read_failed'
  );
  assert.equal(demand.byMenuItem.size, 0);
});

test('ambiguous mappings and invalid quantities cannot supply projected demand', () => {
  const result = selectProjectedDemand([
    forecastRow('duplicate', 10),
    forecastRow('duplicate', 20),
    forecastRow('negative', -1),
    forecastRow('invalid', 'not a number'),
    forecastRow('missing', null),
    forecastRow('empty', ''),
    forecastRow('zero', 0),
    forecastRow('valid', '12.5'),
  ]);

  assert.deepEqual(
    [...result.entries()],
    [
      ['zero', 0],
      ['valid', 12.5],
    ]
  );
});