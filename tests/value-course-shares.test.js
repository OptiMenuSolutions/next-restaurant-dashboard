import test from 'node:test';
import assert from 'node:assert/strict';
import { valueCourseShares } from '../lib/valueCourseShares.js';

const night = { restaurant_id: 'r', run_id: 'run', target_date: '2026-12-14',
  availability: 'available', expected: 100, trace: { share_status: 'ok', categories: [{ active_dish_count: 6 }] } };

const menu = new Map();
const rows = [
  ['burger', 'Burger', 0.25], ['toast', 'Sandwich', 0.125],
  ['fish', 'Entrée', 0.125], ['caesar', 'Salad', 0.25, 'entree'],
  ['greens', 'Salad', 0.125, 'starter'], ['soup', 'Starter', 0.125],
].map(([id, category, share, course]) => {
  menu.set(id, { restaurant_id: 'r', category, course });
  return { ...night, dish_id: id, share, trace: { status: 'ok', active: true } };
});

test('course shares recover the original projected plates for every dish', () => {
  const result = valueCourseShares(night, rows, menu);
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.courses.map(c => [c.course, c.projected_plates]),
    [['entree', 75], ['starter', 25]]);
  for (const course of result.courses) {
    const total = course.dishes.reduce((n, d) => n + d.share, 0);
    assert.ok(Math.abs(total - 1) < 1e-12);
    for (const d of course.dishes) {
      assert.equal(course.projected_plates * d.share, 100 * rows.find(r => r.dish_id === d.dish_id).share);
    }
  }
});

test('salads without an assignment are placed by protein, then by price against the mains', () => {
  const auto = new Map(menu);
  auto.set('burger', { restaurant_id: 'r', category: 'Burgers', price: 18 });
  auto.set('toast', { restaurant_id: 'r', category: 'Signature Sandwiches', price: 16 });
  auto.set('fish', { restaurant_id: 'r', category: 'Entrées', price: 28 });
  auto.set('caesar', { restaurant_id: 'r', category: 'Salads', price: 12,
    ingredient_names: ['Romaine', 'Grilled chicken breast'] });
  auto.set('greens', { restaurant_id: 'r', category: 'Salads', price: 9, ingredient_names: ['Mixed greens'] });
  const shares = valueCourseShares(night, rows, auto);
  assert.equal(shares.status, 'ready');
  assert.deepEqual(shares.courses.map(c => [c.course, c.dishes.map(d => d.dish_id)]),
    [['entree', ['burger', 'toast', 'fish', 'caesar']], ['starter', ['greens', 'soup']]]);
  auto.set('greens', { restaurant_id: 'r', category: 'Salads', price: 15, ingredient_names: ['Mixed greens'] });
  assert.ok(valueCourseShares(night, rows, auto).courses[0].dishes.some(d => d.dish_id === 'greens'));
  auto.set('greens', { restaurant_id: 'r', category: 'Salads', price: 15, course: 'starter' });
  assert.ok(valueCourseShares(night, rows, auto).courses[1].dishes.some(d => d.dish_id === 'greens'));
});

test('restaurant category names map to courses, and unknown ones hold the date for review', () => {
  const cases = [['Brick Oven Pizza', 'entree'], ['South of the Border', 'entree'], ['Main Courses', 'entree'],
    ['Signature Starters', 'starter'], ['Soup', 'starter'], ["Kid's Entrée", 'kids'], ["Kid's Beverage", 'kids'],
    ['Beverage', 'beverage'], ['Breakfast', 'breakfast'], ['Sides', 'side'], ['Dessert', 'dessert']];
  for (const [category, course] of cases) {
    const one = new Map(menu);
    one.set('soup', { restaurant_id: 'r', category });
    const result = valueCourseShares(night, rows, one);
    assert.ok(result.courses.find(c => c.course === course).dishes.some(d => d.dish_id === 'soup'), category);
  }
  for (const category of ['Menu', '', null]) {
    const one = new Map(menu);
    one.set('soup', { restaurant_id: 'r', category });
    assert.deepEqual(valueCourseShares(night, rows, one),
      { status: 'pending', reason: 'course_assignment_required', dish_id: 'soup' });
  }
});

test('incomplete and mixed forecasts cannot produce usable shares', () => {
  assert.equal(valueCourseShares(night, rows.slice(1), menu).status, 'pending');
  assert.throws(() => valueCourseShares(night, [...rows, rows[0]], menu), /duplicate/);
  assert.throws(() => valueCourseShares(night, [{ ...rows[0], run_id: 'other' }], menu), /Mixed/);
});

test('a dish the POS never offered is dropped and the rest of its course scales back to 100%', () => {
  const result = valueCourseShares(night, rows, menu, new Set(['fish']));
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.unavailable, ['fish']);
  const entree = result.courses.find(c => c.course === 'entree');
  assert.equal(entree.projected_plates, 62.5);
  assert.deepEqual(entree.dishes.map(d => [d.dish_id, d.share]),
    [['burger', 0.4], ['toast', 0.2], ['caesar', 0.4]]);
  assert.deepEqual(result.courses.find(c => c.course === 'starter').dishes.map(d => d.share), [0.5, 0.5]);
});