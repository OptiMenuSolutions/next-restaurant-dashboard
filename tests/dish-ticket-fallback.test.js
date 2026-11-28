import test from 'node:test';
import assert from 'node:assert/strict';
import { fillDishTickets, missingDishCategories, recommendationHistory } from '../lib/ai/fillDishTickets.js';

const main = (name, extra = {}) => ({ name, category: 'Mains', normalCategory: true, hasRecipe: true, ...extra });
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
    { step: 'rotation', eligible: 2, added: 0 }, { step: 'categories', eligible: 3, added: 1 },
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

test('all blank categories qualify; a mixed menu produces one list of missing categories', () => {
  const menu = ['A', 'B', 'C'].map(name => main(name, { category: '  ', normalCategory: false }));
  assert.equal(fill(menu).tickets.length, 3);
  assert.deepEqual(missingDishCategories(menu), []);
  menu[0].category = 'Entrees';
  menu[0].normalCategory = true;
  assert.deepEqual(fill(menu).tickets.map(ticket => ticket.title), ['A']);
  assert.deepEqual(missingDishCategories(menu).map(dish => dish.name), ['B', 'C']);
});

test('rerun supplies only a distinct candidate for an open slot', () => {
  const saved = [pick('A'), pick('B')];
  const result = fill([main('C')], [pick('A')], { saved });
  assert.deepEqual(result.tickets.map(ticket => ticket.title), ['C']);
  assert.deepEqual(saved, [pick('A'), pick('B')]);
});