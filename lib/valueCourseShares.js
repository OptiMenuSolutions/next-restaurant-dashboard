const normalize = value => String(value ?? '').normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();

const categoryCourses = new Map([
  ['entree', 'entree'], ['entrees', 'entree'], ['main', 'entree'], ['mains', 'entree'],
  ['burger', 'entree'], ['burgers', 'entree'], ['sandwich', 'entree'], ['sandwiches', 'entree'],
  ['starter', 'starter'], ['starters', 'starter'], ['appetizer', 'starter'], ['appetizers', 'starter'],
  ['dessert', 'dessert'], ['desserts', 'dessert'], ['side', 'side'], ['sides', 'side'],
]);

function courseFor(item) {
  const category = normalize(item?.category);
  const assigned = normalize(item?.course);
  if (category === 'salad' || category === 'salads') {
    return ['entree', 'starter'].includes(assigned) ? assigned : null;
  }
  return categoryCourses.get(category) || assigned || null;
}

// Read one pinned forecast night and its dishes. Menu assignments are keyed by projection dish ID.
export function valueCourseShares(night, rows, menuByDish) {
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
    const item = menuByDish.get(id);
    if (item && item.restaurant_id !== night.restaurant_id) throw new Error('Foreign menu assignment.');
    const course = courseFor(item);
    if (!course) return pending('course_assignment_required', id);
    if (!groups.has(course)) groups.set(course, { course, mass: 0, dishes: [] });
    const group = groups.get(course);
    group.mass += row.share;
    group.dishes.push({ dish_id: id, share: row.share });
    total += row.share;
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
  return { status: 'ready', courses };
}

export async function readValueCourseShares(db, restaurantId, runId, targetDate) {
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
  return valueCourseShares(night, rows, menu);
}