const total = (rows, read) => rows.reduce((sum, row) => sum + read(row), 0);
const nonnegative = n => Number.isFinite(n) && n >= 0;
const pending = (reason, dish_id = null) => ({ status: 'pending', reason, dish_id });

// The reader supplies catalog_price and menu_price in force on the service date.
function servicePrice(fact) {
  if (fact.sale_source === 'csv') return fact.price ?? fact.menu_price;
  if (fact.sold > 0) return fact.price;
  return fact.catalog_price ?? fact.menu_price;
}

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
      rows.push({ dish_id, course: group.course, share, picked: fact.picked,
        sold: fact.sold, without: fact.sold });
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
      const fact = facts.get(d.dish_id);
      const price = servicePrice(fact);
      if (!nonnegative(price) || !nonnegative(fact.recipe_cost)) {
        if (d.sold > 0 || d.without > 0) return pending('margin_unavailable', d.dish_id);
        d.margin = null;
        d.profit_lift = 0;
      } else {
        d.margin = price - fact.recipe_cost;
        d.profit_lift = (d.sold - d.without) * d.margin;
      }
      dishes.push(d);
    }
    courses.push({ course: group.course, plates, incremental_plates: gap,
      profit_lift: total(rows, d => d.profit_lift) });
  }
  // A sold dish with no forecast row (a special, or a POS item the forecast does not know yet)
  // has no baseline, so it stays out of its course and is listed. A pick must have a forecast row.
  // A dish dropped because the POS never offered it that night (and it sold nothing) is skipped.
  const dropped = new Set(forecast.unavailable ?? []);
  const unforecast = [];
  for (const [id, fact] of facts) {
    if (seen.has(id) || dropped.has(id)) continue;
    if (fact.picked !== false) return pending('pick_missing_from_forecast', id);
    if (fact.sold !== 0) unforecast.push({ dish_id: id, sold: fact.sold });
  }
  return { status: 'ready', profit_lift: total(courses, c => c.profit_lift), courses, dishes, unforecast };
}