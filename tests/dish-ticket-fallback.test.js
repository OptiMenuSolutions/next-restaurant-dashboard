import test from 'node:test';
import assert from 'node:assert/strict';
import { fillDishTickets, missingDishCategories, recommendationHistory } from '../lib/ai/fillDishTickets.js';

const main = (name, extra = {}) => ({
  name,
  category: 'Mains',
  price: 15,
  normalCategory: true,
  hasRecipe: true,
  ...extra,
});
const pick = title => ({ title, type: 'margin', description: 'Original copy' });
const day = '2026-11-28';
const fill = (candidates, normal = [], options = {}) => fillDishTickets({
  saved: [], normal, candidates, menu: candidates, history: [], day, ...options,
});

test('three normal tickets retain their contents and order', () => {
  const normal = ['A', 'B', 'C'].map(pick);
  assert.deepEqual(fill([], normal), { tickets: normal, summary: { existing: 0, normal: 3, steps: [] } });
});

test('two mains get a Small-Plates fallback and forbidden categories stay out', () => {
  const menu = [
    main('A'), main('B'),
    main('Fried Pickles', { category: ' Small-Plates ', normalCategory: false }),
    main('Ice Cream', { category: 'Desserts', normalCategory: false }),
    main('Coffee', { category: 'Drinks', normalCategory: false }),
    main('Fries', { category: 'Sides', normalCategory: false }),
    main('Junior Burger', { category: 'Kids, Handhelds', normalCategory: false }),
    main('Recipe Missing', { category: 'Shareables', normalCategory: false, hasRecipe: false }),
  ];
  const result = fill(menu, ['A', 'B'].map(pick));
  assert.deepEqual(result.tickets.map(ticket => [ticket.title, ticket.type]),
    [['A', 'margin'], ['B', 'margin'], ['Fried Pickles', 'feature']]);
  assert.doesNotMatch(result.tickets[2].reason_selected, /inventory|margin|trending/i);
  assert.deepEqual(result.summary.steps, [
    { step: 'rotation', eligible: 2, added: 0 },
    { step: 'recipe_free', eligible: 2, added: 0 },
    { step: 'categories', eligible: 3, added: 1 },
  ]);
});

test('a saved feature is visible to rotation, with least recent first and verified margin breaking ties', () => {
  const prior = fill([main('Toastie')]).tickets[0];
  const history = recommendationHistory([
    { generated_date: '2026-11-27', recommendations: [prior] },
    { generated_date: '2026-11-25', recommendations: [pick('Pie'), pick('Fish')] },
  ]);
  const result = fill([
    main('Pie', { margin: 5, marginDollars: 1 }),
    main('Toastie', { margin: 100, marginDollars: 10 }),
    main('Fish', { margin: 40, marginDollars: 7 }),
  ], [], { history });
  assert.deepEqual(result.tickets.map(ticket => ticket.title), ['Fish', 'Pie', 'Toastie']);
});

test('uncategorized dishes are excluded and reported for classification', () => {
  const menu = ['A', 'B', 'C'].map(name =>
    main(name, {
      category: '  ',
      normalCategory: false,
    })
  );

  assert.equal(fill(menu).tickets.length, 0);

  assert.deepEqual(
    missingDishCategories(menu).map(dish => dish.name),
    ['A', 'B', 'C']
  );

  menu[0].category = 'Entrees';
  menu[0].normalCategory = true;

  assert.deepEqual(
    fill(menu).tickets.map(ticket => ticket.title),
    ['A']
  );

  assert.deepEqual(
    missingDishCategories(menu).map(dish => dish.name),
    ['B', 'C']
  );
});

test('rerun supplies only a distinct candidate for an open slot', () => {
  const saved = [pick('A'), pick('B')];
  const result = fill([main('C')], [pick('A')], { saved });
  assert.deepEqual(result.tickets.map(ticket => ticket.title), ['C']);
  assert.deepEqual(saved, [pick('A'), pick('B')]);
});

test('fallback returns fewer than three tickets instead of recommending unclassified or excluded items', () => {
  const menu = [
    main('Ribeye', {
      category: 'Steak',
      hasRecipe: false,
    }),
    main('Black Truffle Butter', {
      category: 'Signature Butter',
    }),
    main('Black Garlic Cream', {
      category: 'Finishing Sauce',
    }),
    main('Unknown Item', {
      category: 'Unrecognized Category',
    }),
    main('Unpriced Entree', {
      category: 'Entrees',
      price: null,
    }),
  ];

  const result = fill(menu);

  assert.deepEqual(
    result.tickets.map(ticket => ticket.title),
    ['Ribeye']
  );
});

test('fallback prioritizes projected demand over historical sales', () => {
  const menu = [
    main('Filet Mignon', {
      demandSource: 'projection',
      projectedUnits: 4,
      qty7d: 200,
    }),
    main('Ribeye', {
      demandSource: 'projection',
      projectedUnits: 25,
      qty7d: 10,
    }),
    main('Wood-Fired Salmon', {
      demandSource: 'projection',
      projectedUnits: null,
      qty7d: 500,
    }),
  ];

  const result = fill(menu, [], {
    saved: [pick('Existing A'), pick('Existing B')],
  });

  assert.deepEqual(
    result.tickets.map(ticket => ticket.title),
    ['Ribeye']
  );

  assert.equal(result.tickets[0].type, 'feature');
});

test('recipe-free fallback respects projections and rotation', () => {
  const menu = [
    main('Filet Mignon', {
      hasRecipe: false,
      demandSource: 'projection',
      projectedUnits: 4,
      qty7d: 200,
    }),
    main('Ribeye', {
      hasRecipe: false,
      demandSource: 'projection',
      projectedUnits: 25,
      qty7d: 10,
    }),
  ];

  const options = {
    saved: [pick('Existing A'), pick('Existing B')],
  };

  assert.deepEqual(
    fill(menu, [], options).tickets.map(ticket => ticket.title),
    ['Ribeye']
  );

  assert.deepEqual(
    fill(menu, [], {
      ...options,
      history: [
        {
          title: 'Ribeye',
          date: '2026-11-27',
        },
      ],
    }).tickets.map(ticket => ticket.title),
    ['Filet Mignon']
  );
});