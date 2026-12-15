import { isProtein } from './shelfLife.js';

const normalize = value => String(value ?? '').normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').replace(/['\u2019]/g, '').trim().toLowerCase();

// First match wins, so kids and small plates are caught before the entree words.
const COURSE_RULES = [
  ['kids', /\bkids?\b/],
  ['beverage', /\b(beverages?|drinks?)\b/],
  ['dessert', /\b(desserts?|sweets?)\b/],
  ['side', /\bsides?\b/],
  ['salad', /\bsalads?\b/],
  ['starter', /\b(starters?|appetizers?|apps|soups?|small plates?|shareables?)\b/],
  ['breakfast', /\b(breakfast|brunch)\b/],
  ['entree', /\b(entrees?|mains?|main courses?|burgers?|sandwich(es)?|handhelds?|pizzas?|flatbreads?|pastas?|tacos?|burritos?|south of the border|grill|steaks?|seafood|bowls?|wraps?|platters?|specialties|plates?)\b/],
];
// A salad priced at or above this share of the median main price is a main.
const SALAD_MAIN_PRICE_SHARE = 0.8;

function categoryCourse(item) {
  const category = normalize(item?.category);
  for (const [course, pattern] of COURSE_RULES) if (pattern.test(category)) return course;
  return null;
}

// An admin assignment always wins. Salads are mains when the recipe has a protein
// or the price is close to the mains; otherwise they are starters.
function courseFor(item, mainFloor) {
  const assigned = normalize(item?.course);
  if (assigned) return assigned;
  const course = categoryCourse(item);
  if (course !== 'salad') return course;
  const names = Array.isArray(item?.ingredient_names) ? item.ingredient_names : [];
  if (names.some(name => isProtein(name))) return 'entree';
  return mainFloor !== null && Number.isFinite(item?.price) && item.price >= mainFloor ? 'entree' : 'starter';
}

function mainPriceFloor(rows, menuByDish) {
  const prices = rows
    .filter(row => row.trace?.active === true)
    .map(row => menuByDish.get(row.dish_id))
    .filter(item => item && categoryCourse(item) !== 'salad' &&
      (normalize(item.course) || categoryCourse(item)) === 'entree' &&
      Number.isFinite(item.price) && item.price > 0)
    .map(item => item.price)
    .sort((a, b) => a - b);
  if (!prices.length) return null;
  const mid = Math.floor(prices.length / 2);
  const median = prices.length % 2 ? prices[mid] : (prices[mid - 1] + prices[mid]) / 2;
  return median * SALAD_MAIN_PRICE_SHARE;
}

// Read one pinned forecast night and its dishes. Menu assignments are keyed by projection dish ID.
// unavailable holds dishes the POS catalog never offered that night and that sold nothing; they are
// dropped and the rest of their course is scaled back up to 100%.
export function valueCourseShares(night, rows, menuByDish, unavailable = new Set()) {
  const pending = (reason, dish_id = null) => ({ status: 'pending', reason, dish_id });
  if (!night?.restaurant_id || !night.run_id || !night.target_date ||
      !Array.isArray(rows) || !(menuByDish instanceof Map)) {
    throw new TypeError('A pinned forecast night, dish rows and course assignments are required.');
  }
  if (night.availability === 'closed') return { status: 'closed', courses: [] };
  if (night.availability !== 'available' || night.trace?.share_status !== 'ok' ||
      !Number.isFinite(night.expected) || night.expected < 0) return pending('forecast_unavailable');

  const groups = new Map();
  const seen = new Set();
  const dropped = [];
  const mainFloor = mainPriceFloor(rows, menuByDish);
  let total = 0;
  for (const row of rows) {
    const id = row.dish_id;
    if (row.restaurant_id !== night.restaurant_id || row.run_id !== night.run_id ||
        row.target_date !== night.target_date || !id || seen.has(id)) {
      throw new Error('Mixed or duplicate forecast rows.');
    }
    seen.add(id);
    if (row.trace?.active === false) continue;
    if (row.trace?.active !== true || row.trace.status !== 'ok' ||
        !Number.isFinite(row.share) || row.share < 0 || row.share > 1) {
      return pending('dish_share_unavailable', id);
    }
    total += row.share;
    if (unavailable.has(id)) {
      dropped.push(id);
      continue;
    }
    const item = menuByDish.get(id);
    if (item && item.restaurant_id !== night.restaurant_id) throw new Error('Foreign menu assignment.');
    const course = courseFor(item, mainFloor);
    if (!course) return pending('course_assignment_required', id);
    if (!groups.has(course)) groups.set(course, { course, mass: 0, dishes: [] });
    const group = groups.get(course);
    group.mass += row.share;
    group.dishes.push({ dish_id: id, share: row.share });
  }

  const categories = night.trace.categories;
  if (!Array.isArray(categories) || categories.some(c =>
    !Number.isSafeInteger(c.active_dish_count) || c.active_dish_count < 0)) {
    return pending('incomplete_forecast');
  }
  const expectedCount = categories.reduce((n, c) => n + c.active_dish_count, 0);
  const activeCount = rows.filter(row => row.trace.active).length;
  if (activeCount !== expectedCount || Math.abs(total - 1) > 1e-9) {
    return pending('incomplete_forecast');
  }
  const courses = [];
  for (const group of groups.values()) {
    if (group.mass === 0) return pending('course_has_no_projected_share', group.dishes[0].dish_id);
    courses.push({
      course: group.course,
      projected_plates: night.expected * group.mass,
      dishes: group.dishes.map(d => ({ dish_id: d.dish_id, share: d.share / group.mass })),
    });
  }
  return { status: 'ready', courses, unavailable: dropped };
}

export async function readValueCourseShares(db, restaurantId, runId, targetDate, unavailable = new Set()) {
  const { data, error } = await db.rpc('value_course_input', {
    p_restaurant: restaurantId, p_run: runId, p_date: targetDate,
  });
  if (error) throw error;
  if (!data) return { status: 'pending', reason: 'forecast_unavailable', dish_id: null };

  const { night, dishes } = data;
  if (night.restaurant_id !== restaurantId || night.run_id !== runId || night.target_date !== targetDate) {
    throw new Error('Course forecast does not match the requested night.');
  }
  const identity = { restaurant_id: restaurantId, run_id: runId, target_date: targetDate };
  const rows = dishes.map(d => ({ ...identity, ...d }));
  const menu = new Map(rows.map(d => [d.dish_id, d]));
  return valueCourseShares(night, rows, menu, unavailable);
}