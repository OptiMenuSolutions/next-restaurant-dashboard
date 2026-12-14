const total = (rows, read) => rows.reduce((sum, row) => sum + read(row), 0);
const nonnegative = n => Number.isFinite(n) && n >= 0;
const pending = (reason, dish_id = null) => ({ status: 'pending', reason, dish_id });

function distribute(others, gap, tolerance) {
  let remaining = gap;
  let eligible = others.filter(d => d.share > 0);
  while (eligible.length && remaining !== 0) {
    const weight = total(eligible, d => d.share);
    const change = d => remaining * (d.share / weight);
    const capped = eligible.filter(d => d.sold + change(d) < 0);
    if (!capped.length) {
      for (const d of eligible) d.without = d.sold + change(d);
      return true;
    }
    for (const d of capped) {
      d.without = 0;
      remaining += d.sold;
    }
    const saturated = new Set(capped);
    eligible = eligible.filter(d => !saturated.has(d));
  }
  return Math.abs(remaining) <= tolerance;
}

// facts contains one explicit row per forecast dish for the same restaurant and service date.
// recipe_cost is the raw per-plate recipe cost at that date's invoice prices.
export function calculateNightProfitLift(forecast, facts) {
  if (forecast.status !== 'ready') return forecast;
  const dishes = [];
  const courses = [];
  const seen = new Set();

  for (const group of forecast.courses) {
    const rows = [];
    for (const { dish_id, share } of group.dishes) {
      if (seen.has(dish_id)) throw new Error('Duplicate forecast dish.');
      seen.add(dish_id);
      const fact = facts.get(dish_id);
      if (!nonnegative(fact?.sold) || typeof fact.picked !== 'boolean') {
        return pending('sales_or_pick_unknown', dish_id);
      }
      if (!nonnegative(fact.price) || !nonnegative(fact.recipe_cost)) {
        return pending('margin_unavailable', dish_id);
      }
      rows.push({ dish_id, course: group.course, share, picked: fact.picked,
        sold: fact.sold, without: fact.sold, margin: fact.price - fact.recipe_cost });
    }

    const plates = total(rows, d => d.sold);
    const tolerance = 1e-9 * Math.max(1, plates);
    const picks = rows.filter(d => d.picked);
    const others = rows.filter(d => !d.picked);
    for (const d of picks) d.without = plates * d.share;
    const gap = total(picks, d => d.sold - d.without);
    if (others.length && !distribute(others, gap, tolerance)) {
      return pending('displacement_weights_unavailable');
    }
    if (Math.abs(total(rows, d => d.without) - plates) > tolerance) {
      return pending('plates_do_not_balance');
    }
    for (const d of rows) {
      d.profit_lift = (d.sold - d.without) * d.margin;
      dishes.push(d);
    }
    courses.push({ course: group.course, plates, incremental_plates: gap,
      profit_lift: total(rows, d => d.profit_lift) });
  }
  for (const [id, fact] of facts) {
    if (!seen.has(id) && (fact.sold !== 0 || fact.picked !== false)) {
      return pending('dish_missing_from_forecast', id);
    }
  }
  return { status: 'ready', profit_lift: total(courses, c => c.profit_lift), courses, dishes };
}