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

test('a missing salad assignment holds the date for review', () => {
  const unassigned = new Map(menu);
  unassigned.set('caesar', { restaurant_id: 'r', category: 'Salad' });
  assert.deepEqual(valueCourseShares(night, rows, unassigned), {
    status: 'pending', reason: 'course_assignment_required', dish_id: 'caesar',
  });
});

test('incomplete and mixed forecasts cannot produce usable shares', () => {
  assert.equal(valueCourseShares(night, rows.slice(1), menu).status, 'pending');
  assert.throws(() => valueCourseShares(night, [...rows, rows[0]], menu), /duplicate/);
  assert.throws(() => valueCourseShares(night, [{ ...rows[0], run_id: 'other' }], menu), /Mixed/);
});