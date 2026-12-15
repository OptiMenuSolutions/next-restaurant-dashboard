import { randomUUID } from 'node:crypto';
import { loadInventoryInputs, readAllInventoryRows } from './currentInventory';
import { inventoryPolicyFor, loadInventoryActivation } from './inventoryPolicy.js';
import { projectionBusinessDate, shiftProjectionDate } from './projections/businessTime.js';
import { readValueCourseShares } from './valueCourseShares.js';
import { buildValueInventory } from './valueInventoryInputs.js';
import { calculateNightProfitLift } from './valueProfitLift.js';
import { readServiceMenuFacts } from './valueServiceMenu.js';
import { projectedUsage, scoreWasteNights, withoutPicksUsage } from './valueWasteRecovered.js';

// The morning job (spec v2.2 section 2). For each activated restaurant, once the day's projection
// exists: score every pick night that has not settled, re-run waste for it with that morning's
// projection, save a new revision of the night when anything changed, and record the days whose
// usage ran past the stock on record. Settled nights are never rewritten; a recent settled night
// that would now come out differently gets an audit row instead.

const AUDIT_DAYS = 14;
const SAME = 1e-6;

const rounded = n => (n == null ? null : Math.round(n * 1e6) / 1e6);

async function rows(db, label, makeQuery) {
  return readAllInventoryRows(makeQuery, label);
}

async function rpc(db, name, args) {
  const { data, error } = await db.rpc(name, args);
  if (error) throw error;
  return data;
}

// Profit lift and waste recovered for one night, as one stored status.
export function nightOutcome(lift, waste) {
  // The projection had the restaurant closed and nothing sold: there is nothing to score.
  if (lift.status === 'closed') return { status: 'closed', reason: 'closed', profit_lift: null, waste_recovered: null };
  if (lift.status !== 'ready') {
    return { status: 'pending', reason: lift.reason ?? lift.status, profit_lift: null, waste_recovered: null };
  }
  if (!waste) return { status: 'pending', reason: 'waste_not_scored', profit_lift: lift.profit_lift, waste_recovered: null };
  if (waste.status === 'pending') {
    return { status: 'pending', reason: waste.reason, profit_lift: lift.profit_lift, waste_recovered: null };
  }
  return {
    status: waste.status === 'settled' ? 'settled' : 'open',
    reason: waste.status === 'settled' ? 'settled' : 'projected',
    profit_lift: lift.profit_lift,
    waste_recovered: waste.waste_recovered,
  };
}

// A new revision is saved only when the stored status, reason or either number changed.
export function changed(previous, outcome) {
  if (!previous) return true;
  const differs = (a, b) => (a == null) !== (b == null) || (a != null && Math.abs(Number(a) - b) > SAME);
  return previous.status !== outcome.status || previous.reason !== outcome.reason ||
    differs(previous.profit_lift, outcome.profit_lift) || differs(previous.waste_recovered, outcome.waste_recovered);
}

// The projection made for a night: the newest run dated on or before it that forecast it.
export function pinnedRun(runs, forecastNights, night) {
  const forecast = new Set(forecastNights.filter(n => n.target_date === night).map(n => n.run_id));
  return runs.filter(r => r.run_date <= night && forecast.has(r.id))
    .sort((a, b) => b.run_date.localeCompare(a.run_date) || b.issued_at.localeCompare(a.issued_at))[0] ?? null;
}

async function readPicks(db, restaurantId, from, through) {
  const list = await rows(db, 'saved picks', () => db.from('ai_recommendations')
    .select('generated_date,recommendations').eq('restaurant_id', restaurantId)
    .gte('generated_date', from).lte('generated_date', through).order('generated_date'));
  return new Set(list.filter(r => Array.isArray(r.recommendations) && r.recommendations.length).map(r => r.generated_date));
}

async function scoreLift(db, restaurantId, night, context) {
  const { runs, forecastNights, dishMenu, menuPrices, inventory } = context;
  const sales = await rpc(db, 'value_service_sales', { p_restaurant: restaurantId, p_date: night });
  if (sales?.status !== 'ready') return { lift: { status: 'pending', reason: sales?.reason ?? 'sales_not_complete' } };

  const sold = new Map(sales.dishes.map(d => [d.dish_id, Number(d.sold)]));
  let menu = await readServiceMenuFacts(db, restaurantId, night, sold);
  if (menu.status !== 'ready') menu = { dishes: new Map(), unavailable: new Set() };

  const run = pinnedRun(runs, forecastNights, night);
  if (!run) return { lift: { status: 'pending', reason: 'forecast_unavailable' } };
  const shares = await readValueCourseShares(db, restaurantId, run.id, night, menu.unavailable);
  if (shares.status === 'closed') {
    // A closed night that still sold something means the projection was wrong about it.
    if ([...sold.values()].some(n => n > 0)) return { lift: { status: 'pending', reason: 'forecast_said_closed' }, run };
    return { lift: { status: 'closed' }, plates: [], run, shares };
  }

  const prices = await rpc(db, 'value_service_prices', { p_restaurant: restaurantId, p_date: night });
  const posPrice = new Map((prices?.dishes ?? []).map(d => [d.dish_id, Number(d.price)]));
  const saleSource = prices?.source === 'csv' ? 'csv' : 'pos';

  const facts = new Map();
  const add = (dishId, sale) => {
    const menuItemId = dishMenu.get(dishId) ?? null;
    const served = menu.dishes.get(dishId);
    facts.set(dishId, {
      sold: sale.sold, picked: sale.picked, sale_source: saleSource,
      price: posPrice.get(dishId) ?? null,
      catalog_price: served?.catalog_price ?? null,
      menu_price: served?.menu_price ?? menuPrices.get(menuItemId) ?? null,
      recipe_cost: menuItemId ? inventory.recipeCost(menuItemId, night) : null,
    });
  };
  for (const d of sales.dishes) add(d.dish_id, { sold: Number(d.sold), picked: d.picked === true });
  // The nightly facts reconcile to the night's total, so a forecast dish with no row sold nothing.
  for (const course of shares.courses ?? []) {
    for (const d of course.dishes) if (!facts.has(d.dish_id)) add(d.dish_id, { sold: 0, picked: false });
  }

  const lift = calculateNightProfitLift(shares, facts);
  // Plates without the picks do not depend on margins, so waste can use them even when a
  // margin is still missing.
  let plates = lift.status === 'ready' ? lift.dishes : null;
  if (!plates && shares.status === 'ready') {
    const plain = new Map([...facts].map(([id, f]) => [id, { ...f, price: 0, catalog_price: 0, menu_price: 0, recipe_cost: 0 }]));
    const counted = calculateNightProfitLift(shares, plain);
    if (counted.status === 'ready') plates = counted.dishes;
  }
  return { lift, plates, run, shares };
}

export async function scoreValueNights(db, restaurantId, { now = new Date(), preview = null, skipIfDone = false } = {}) {
  // Preview runs the calculation for a restaurant that is not activated yet, writing nothing.
  let activation;
  let morning;
  if (preview) {
    activation = { restaurant_id: restaurantId, effective_date: preview.effectiveDate,
      allowance_bps: preview.allowanceBps ?? 300, allowance_changes: [] };
    morning = shiftProjectionDate(preview.through, 1);
  } else {
    activation = await loadInventoryActivation(db, restaurantId);
    if (!activation) return { status: 'not_activated' };
    const rule = [activation, ...activation.allowance_changes].at(-1);
    morning = projectionBusinessDate(new Date(now).toISOString(), rule.time_zone, rule.cutoff_minutes);
  }
  const through = shiftProjectionDate(morning, -1);
  const policy = inventoryPolicyFor(restaurantId, activation);
  if (through < policy.effectiveDate) return { status: 'nothing_to_score_yet', morning };

  const runs = await rows(db, 'forecast runs', () => db.from('projection_forecast_runs')
    .select('id,run_date,issued_at').eq('restaurant_id', restaurantId).lte('run_date', morning)
    .gte('run_date', shiftProjectionDate(policy.effectiveDate, -14)).order('id'));
  const newest = [...runs].sort((a, b) => b.run_date.localeCompare(a.run_date) || b.issued_at.localeCompare(a.issued_at))[0];
  if (!preview && newest?.run_date !== morning) return { status: 'waiting_for_projection', morning };
  if (!newest) return { status: 'waiting_for_projection', morning };

  if (skipIfDone && !preview) {
    const { data, error } = await db.from('value_runs').select('recorded_at').eq('restaurant_id', restaurantId)
      .eq('business_date', morning).eq('forecast_run_id', newest.id).maybeSingle();
    if (error) throw error;
    if (data) return { status: 'done_earlier', morning };
  }

  // Which nights to score: unsettled pick nights since activation, plus recent settled ones
  // to check for corrections.
  const stored = preview ? [] : await rows(db, 'stored nights', () => db.from('value_current')
    .select('business_date,revision,status,reason,profit_lift,waste_recovered')
    .eq('restaurant_id', restaurantId).gte('business_date', policy.effectiveDate).order('business_date'));
  const current = new Map(stored.map(r => [r.business_date, r]));
  const picks = await readPicks(db, restaurantId, policy.effectiveDate, through);
  const auditFrom = shiftProjectionDate(through, -AUDIT_DAYS);
  const nights = [...picks].sort().filter(d => current.get(d)?.status !== 'settled' || d >= auditFrom);
  if (!nights.length) return { status: 'no_open_nights', morning };

  const inputs = await loadInventoryInputs(db, restaurantId, through);
  const inventory = buildValueInventory(inputs, through);
  const dishRows = await rows(db, 'projection dishes', () => db.from('projection_dishes')
    .select('id,menu_item_id').eq('restaurant_id', restaurantId).order('id'));
  const dishMenu = new Map(dishRows.map(d => [d.id, d.menu_item_id]));
  const menuRows = await rows(db, 'menu prices', () => db.from('menu_items')
    .select('id,price').eq('restaurant_id', restaurantId).order('id'));
  const menuPrices = new Map(menuRows.map(m => [m.id, m.price == null ? null : Number(m.price)]));
  const recipesByDish = new Map(dishRows.map(d => [d.id, inventory.recipesByMenuItem.get(d.menu_item_id) ?? []]));
  const forecastNights = await rows(db, 'forecast nights', () => db.from('projection_forecast_nights')
    .select('run_id,target_date').eq('restaurant_id', restaurantId)
    .gte('target_date', nights[0]).order('run_id').order('target_date'));
  const context = { runs, forecastNights, dishMenu, menuPrices, inventory };

  // Every pick night from the first scored night on, settled or not, feeds the later walks.
  const scored = new Map();
  for (const night of [...picks].sort().filter(d => d >= nights[0])) {
    scored.set(night, await scoreLift(db, restaurantId, night, context));
  }

  const actualOn = day => new Map(inventory.ingredients.flatMap(ing =>
    ing.usage.has(day) ? [[ing.ingredient_id, ing.usage.get(day).actual]] : []));
  const without = new Map();
  for (const [night, result] of scored) {
    without.set(night, result.plates ? withoutPicksUsage(actualOn(night), result.plates, recipesByDish) : null);
  }

  // Nights still ahead use this morning's newest projection, course by course.
  const projected = new Map();
  for (const day of [...new Set(forecastNights.filter(n => n.run_id === newest.id && n.target_date >= morning)
    .map(n => n.target_date))].sort()) {
    const shares = await readValueCourseShares(db, restaurantId, newest.id, day);
    // A night the projection has the restaurant closed uses nothing.
    const usage = shares.status === 'closed' ? new Map() : projectedUsage(shares, recipesByDish);
    if (usage) projected.set(day, usage);
  }

  const ingredients = inventory.ingredients.map(ing => {
    const usage = new Map(ing.usage);
    for (const [night, map] of without) {
      const actual = usage.get(night)?.actual ?? 0;
      usage.set(night, { actual, without: map ? map.get(ing.ingredient_id) ?? 0 : null });
    }
    const ahead = new Map([...projected].map(([day, map]) => [day, map.get(ing.ingredient_id) ?? 0]));
    return { ...ing, usage, projected: ahead };
  });

  const answers = preview ? [] : await rows(db, 'shortfall answers', () => db.from('value_shortfall_answers')
    .select('ingredient_key,business_date').eq('restaurant_id', restaurantId).order('business_date'));
  const acknowledged = new Set(answers.map(a => `${a.ingredient_key}|${a.business_date}`));
  const waste = scoreWasteNights({ policy, through, nights, ingredients, acknowledged });

  const results = [];
  for (const night of nights) {
    const { lift, run, shares } = scored.get(night);
    const outcome = nightOutcome(lift, waste.nights.get(night));
    const snapshot = {
      morning, through, run_id: run?.id ?? null,
      forecast: shares?.status === 'ready' ? { courses: shares.courses, unavailable: shares.unavailable } : null,
      lift: lift.status === 'ready'
        ? { courses: lift.courses, dishes: lift.dishes, unforecast: lift.unforecast } : { ...lift },
      waste: waste.nights.get(night) ?? null,
    };
    results.push({ night, outcome, snapshot, run_id: run?.id ?? null });
  }

  const shortfalls = waste.shortfalls.filter(s => s.day >= policy.effectiveDate);
  if (preview) return { status: 'preview', morning, through, nights: results, shortfalls };

  const written = [];
  const audited = [];
  for (const { night, outcome, snapshot, run_id } of results) {
    if (outcome.status === 'closed') continue;
    const previous = current.get(night);
    if (previous?.status === 'settled') {
      const moved = outcome.status === 'pending' ? false : changed(previous, { ...outcome, status: 'settled', reason: 'settled' });
      if (moved) audited.push(await recordAudit(db, restaurantId, night, previous, outcome, snapshot));
      continue;
    }
    if (outcome.status !== 'pending' && !run_id) throw new Error('A scored night needs its forecast run.');
    if (!changed(previous, outcome)) continue;
    await insertNight(db, restaurantId, night, outcome, snapshot, run_id);
    written.push({ night, status: outcome.status });
  }

  await saveShortfalls(db, restaurantId, policy.effectiveDate, shortfalls, inventory);
  return { status: 'scored', morning, forecast_run_id: newest.id, written, audited: audited.filter(Boolean),
    open: results.filter(r => !['settled', 'closed'].includes(r.outcome.status)).length, shortfalls: shortfalls.length };
}

async function latestRevision(db, restaurantId, night) {
  const { data, error } = await db.from('value_nights').select('revision,status,snapshot')
    .eq('restaurant_id', restaurantId).eq('business_date', night)
    .order('revision', { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  return data;
}

async function insertNight(db, restaurantId, night, outcome, snapshot, runId) {
  const latest = await latestRevision(db, restaurantId, night);
  const { error } = await db.from('value_nights').insert({
    restaurant_id: restaurantId, business_date: night, revision: (latest?.revision ?? 0) + 1,
    request_id: randomUUID(), run_id: runId ?? null, status: outcome.status,
    profit_lift: rounded(outcome.profit_lift), waste_recovered: rounded(outcome.waste_recovered),
    reason: outcome.reason, snapshot,
  });
  if (error) throw error;
}

// A settled night never changes. If it would now come out differently, keep a record of that once.
async function recordAudit(db, restaurantId, night, settled, outcome, snapshot) {
  const latest = await latestRevision(db, restaurantId, night);
  const recomputed = { profit_lift: rounded(outcome.profit_lift), waste_recovered: rounded(outcome.waste_recovered) };
  const last = latest?.status === 'audit' ? latest.snapshot?.recomputed : null;
  if (last && last.profit_lift === recomputed.profit_lift && last.waste_recovered === recomputed.waste_recovered) return null;
  const { error } = await db.from('value_nights').insert({
    restaurant_id: restaurantId, business_date: night, revision: latest.revision + 1,
    request_id: randomUUID(), run_id: null, status: 'audit', profit_lift: null, waste_recovered: null,
    reason: 'correction_after_settlement',
    snapshot: { recomputed, settled: { profit_lift: settled.profit_lift, waste_recovered: settled.waste_recovered },
      detail: snapshot },
  });
  if (error) throw error;
  return { night };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function saveShortfalls(db, restaurantId, from, shortfalls, inventory) {
  const byKey = new Map(inventory.ingredients.map(i => [i.ingredient_id, i]));
  const rowsToSave = shortfalls.map(s => {
    const ing = byKey.get(s.ingredient_id);
    return { restaurant_id: restaurantId, ingredient_key: s.ingredient_id, business_date: s.day,
      ingredient_id: UUID.test(ing?.id ?? '') ? ing.id : null, ingredient_name: ing?.name ?? s.ingredient_id,
      unit: ing?.unit ?? null, used: rounded(s.used), on_record: rounded(s.on_record), missing: rounded(s.missing) };
  });
  if (rowsToSave.length) {
    const { error } = await db.from('value_shortfalls')
      .upsert(rowsToSave, { onConflict: 'restaurant_id,ingredient_key,business_date' });
    if (error) throw error;
  }
  // A shortfall that no longer shows up (the invoice was uploaded, a count fixed it) is cleared.
  const saved = await rows(db, 'saved shortfalls', () => db.from('value_shortfalls')
    .select('ingredient_key,business_date').eq('restaurant_id', restaurantId).gte('business_date', from)
    .order('business_date').order('ingredient_key'));
  const keep = new Set(rowsToSave.map(r => `${r.ingredient_key}|${r.business_date}`));
  for (const row of saved) {
    if (keep.has(`${row.ingredient_key}|${row.business_date}`)) continue;
    const { error } = await db.from('value_shortfalls').delete().eq('restaurant_id', restaurantId)
      .eq('ingredient_key', row.ingredient_key).eq('business_date', row.business_date);
    if (error) throw error;
  }
}

// Marks a restaurant's morning as done for this projection, so later hourly runs skip it.
// A failed run leaves no mark and is tried again the next hour.
export async function recordValueRun(db, restaurantId, result) {
  if (result?.status !== 'scored') return;
  const { error } = await db.from('value_runs').insert({
    restaurant_id: restaurantId, business_date: result.morning, forecast_run_id: result.forecast_run_id,
    detail: { written: result.written, audited: result.audited, open: result.open, shortfalls: result.shortfalls },
  });
  if (error) throw error;
}