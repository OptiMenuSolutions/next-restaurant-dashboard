import { batchOrder, inventoryUsage } from './inventoryPolicy.js';
import { shiftProjectionDate } from './projections/businessTime.js';

// Waste recovered, spec v2.2. Each pick night is scored on its own: path W runs the night without
// its picks and path A runs it as it happened, both from the stock actually on hand when service
// started. Later nights that have happened use their own without-picks usage in both paths, and
// nights still ahead use the projection, so the nightly numbers add up in order.

const EPS = 1e-9;
// A day is flagged for a missing invoice when usage beat the stock on record by more than this
// share of the day's raw usage. Raw means before the inventory allowance.
export const MISSING_INVOICE_SHARE = 0.1;
// Only lots that last this many days or fewer count as perishable. Canned, frozen and dry goods
// still move through the walk, but never count toward waste recovered or hold a night open.
export const PERISHABLE_DAYS = 30;

const days = (from, to) => {
  const list = [];
  for (let d = from; d <= to; d = shiftProjectionDate(d, 1)) list.push(d);
  return list;
};
const lifeDays = lot => (Date.parse(`${lot.use_by}T00:00:00Z`) -
  Date.parse(`${lot.received ?? lot.deliveryDate}T00:00:00Z`)) / 86400000;
const isPerishable = lot => lot.use_by != null && (lot.received ?? lot.deliveryDate) != null &&
  lifeDays(lot) <= PERISHABLE_DAYS;

// The projection covers a few nights ahead. Past its end, a date repeats the latest projected
// date that falls on the same weekday.
export function projectedOn(projected, day) {
  if (projected.has(day)) return projected.get(day);
  const first = [...projected.keys()].sort()[0];
  for (let d = shiftProjectionDate(day, -7); first && d >= first; d = shiftProjectionDate(d, -7)) {
    if (projected.has(d)) return projected.get(d);
  }
  return null;
}

// Without-picks usage of each ingredient on one night: actual usage, adjusted by the plates each
// dish gained or gave up. dishes come from the profit lift result; recipes are per plate, in base units.
export function withoutPicksUsage(actual, dishes, recipes) {
  const result = new Map(actual);
  for (const dish of dishes) {
    const change = dish.without - dish.sold;
    if (change === 0) continue;
    const recipe = recipes.get(dish.dish_id);
    if (!recipe) throw new Error(`No recipe for ${dish.dish_id}.`);
    for (const part of recipe) {
      result.set(part.ingredient_id, (result.get(part.ingredient_id) ?? 0) + change * part.quantity);
    }
  }
  // Actual usage can sit slightly under plates x recipe (a modifier that removed an ingredient).
  for (const [id, quantity] of result) if (quantity < 0) result.set(id, 0);
  return result;
}

// Projected usage of each ingredient on one night, course by course (spec section 10).
export function projectedUsage(courseShares, recipes) {
  if (courseShares.status !== 'ready') return null;
  const result = new Map();
  for (const course of courseShares.courses) {
    for (const dish of course.dishes) {
      const recipe = recipes.get(dish.dish_id);
      if (!recipe) return null;
      for (const part of recipe) {
        result.set(part.ingredient_id,
          (result.get(part.ingredient_id) ?? 0) + course.projected_plates * dish.share * part.quantity);
      }
    }
  }
  return result;
}

function checkIngredient(ing) {
  if (!ing?.ingredient_id || !Array.isArray(ing.batches)) throw new TypeError('Ingredient lots are required.');
  const ids = new Set();
  for (const lot of ing.batches) {
    if (!lot.id || ids.has(lot.id) || !lot.received || !Number.isFinite(lot.quantity) || lot.quantity < 0 ||
        (lot.use_by != null && lot.use_by < lot.received)) {
      throw new Error(`Invalid lot for ${ing.ingredient_id}.`);
    }
    ids.add(lot.id);
  }
}

function startState(ing) {
  const lots = ing.batches
    .map(lot => ({
      id: lot.id, deliveryDate: lot.received, use_by: lot.use_by ?? null,
      unit_cost: lot.unit_cost ?? null, left: lot.quantity, waste: 0, expired: false,
    }))
    .sort((a, b) => a.deliveryDate.localeCompare(b.deliveryDate) || a.id.localeCompare(b.id));
  return { lots, lastCountDay: null, expiredUncounted: 0 };
}

function cloneState(state) {
  return { ...state, lots: state.lots.map(lot => ({ ...lot })) };
}

const active = (lot, day) => !lot.expired && (lot.deliveryDate == null || lot.deliveryDate <= day);
const onHand = (state, day) => state.lots.reduce((n, lot) => n + (active(lot, day) ? lot.left : 0), 0);

function drain(state, day, quantity, effectiveDate) {
  // Delivery order before activation, earliest use-by first from activation (shared with inventory).
  const order = batchOrder(state.lots, effectiveDate, lot => lot.use_by);
  for (const lot of order(day)) {
    if (quantity <= 0) break;
    if (!active(lot, day)) continue;
    const used = Math.min(quantity, lot.left);
    lot.left -= used;
    quantity -= used;
  }
  return Math.max(0, quantity);
}

// A count is an independent correction: the change it made to the actual stock is applied,
// unchanged, to any other path.
function correct(state, day, delta, id, effectiveDate) {
  state.lastCountDay = day;
  state.expiredUncounted = 0;
  if (delta < 0) drain(state, day, -delta, effectiveDate);
  if (delta > 0) {
    state.lots.push({ id: `count:${id}`, deliveryDate: null, use_by: null, unit_cost: null,
      left: delta, waste: 0, expired: false });
  }
}

function dispose(state, day, disposal) {
  const lot = state.lots.find(l => l.id === disposal.batch_id);
  if (!lot) throw new Error(`Disposal of an unknown lot ${disposal.batch_id}.`);
  // A count after this delivery already reconciled its balance (same rule as the inventory replay).
  if (state.lastCountDay != null && state.lastCountDay >= lot.deliveryDate) return;
  lot.left = Math.max(0, lot.left - Math.min(disposal.quantity, lot.left));
}

function closeDay(state, day) {
  for (const lot of state.lots) {
    if (lot.expired || lot.use_by !== day) continue;
    lot.waste = lot.left;
    state.expiredUncounted += lot.left;
    lot.left = 0;
    lot.expired = true;
  }
}

function eventsByDay(ing) {
  const counts = new Map();
  for (const c of ing.counts ?? []) {
    if (!['before_opening', 'closing'].includes(c.timing) || !Number.isFinite(c.quantity) || c.quantity < 0) {
      throw new Error(`Invalid count for ${ing.ingredient_id}.`);
    }
    const key = `${c.day}|${c.timing}`;
    counts.set(key, [...(counts.get(key) ?? []), c]);
  }
  const disposals = new Map();
  for (const d of ing.disposals ?? []) disposals.set(d.day, [...(disposals.get(d.day) ?? []), d]);
  return { counts, disposals };
}

// Replays the actual history once, keeping the stock at the start of each scored night,
// each count's correction and each day the usage ran past the stock on record.
function replayActual(ing, first, through, nights, policy) {
  const state = startState(ing);
  const { counts, disposals } = eventsByDay(ing);
  const deltas = new Map();
  const snapshots = new Map();
  const shortfalls = [];
  const count = (day, timing) => {
    for (const c of counts.get(`${day}|${timing}`) ?? []) {
      const delta = c.quantity - onHand(state, day);
      deltas.set(c.id, delta);
      correct(state, day, delta, c.id, policy.effectiveDate);
    }
  };
  for (const day of days(first, through)) {
    count(day, 'before_opening');
    if (nights.has(day)) snapshots.set(day, cloneState(state));
    const raw = ing.usage.get(day)?.actual ?? 0;
    if (!Number.isFinite(raw) || raw < 0) throw new Error(`Invalid usage for ${ing.ingredient_id} on ${day}.`);
    const onRecord = onHand(state, day) + state.expiredUncounted;
    const missing = raw - onRecord;
    if (ing.batches.length && missing > EPS && missing > MISSING_INVOICE_SHARE * raw) {
      shortfalls.push({ ingredient_id: ing.ingredient_id, day, used: raw, on_record: onRecord, missing });
    }
    drain(state, day, inventoryUsage(raw, policy.allowanceOn(day)), policy.effectiveDate);
    for (const d of disposals.get(day) ?? []) dispose(state, day, d);
    count(day, 'closing');
    closeDay(state, day);
  }
  return { deltas, snapshots, shortfalls, counts, disposals };
}

function walkPath(start, night, endDay, usageOn, replay, ing, through, policy) {
  const state = cloneState(start);
  for (const day of days(night, endDay)) {
    if (day !== night) {
      for (const c of replay.counts.get(`${day}|before_opening`) ?? []) {
        if (day <= through) correct(state, day, replay.deltas.get(c.id), c.id, policy.effectiveDate);
      }
    }
    const raw = usageOn(day);
    if (raw === null) return null;
    drain(state, day, inventoryUsage(raw, policy.allowanceOn(day)), policy.effectiveDate);
    if (day <= through) {
      for (const d of replay.disposals.get(day) ?? []) dispose(state, day, d);
      for (const c of replay.counts.get(`${day}|closing`) ?? []) {
        correct(state, day, replay.deltas.get(c.id), c.id, policy.effectiveDate);
      }
    }
    closeDay(state, day);
    if (day === through) state.goneByThrough = new Set(state.lots.filter(l => l.left <= EPS).map(l => l.id));
  }
  return state;
}

function scoreIngredient(ing, night, replay, through, policy, acknowledged) {
  const start = replay.snapshots.get(night);
  const counted = start.lots.filter(l => isPerishable(l) && active(l, night) && l.left > EPS);
  const pending = (reason, extra = {}) => ({ status: 'pending', reason, ingredient_id: ing.ingredient_id, ...extra });
  const perishable = ing.batches.filter(isPerishable);
  if (!perishable.length) return { status: 'settled', value: 0, lots: [], settles_on: night };

  // A delivery missing from the records could have been on hand at the start of the night if it came
  // in within this ingredient's longest shelf life before it, and could have lasted as long after it.
  // Until the owner answers, the stock the walk starts from cannot be trusted.
  const reach = Math.max(...perishable.map(lifeDays));
  const endDay = counted.length ? counted.map(l => l.use_by).sort().at(-1) : shiftProjectionDate(night, reach);
  const from = shiftProjectionDate(night, -reach);
  const open = replay.shortfalls.find(s => s.day >= from && s.day <= (endDay < through ? endDay : through) &&
    !acknowledged.has(`${s.ingredient_id}|${s.day}`));
  if (open) return pending('missing_invoice', { day: open.day, missing: open.missing });

  if (!counted.length) return { status: 'settled', value: 0, lots: [], settles_on: night };
  if (counted.some(l => !Number.isFinite(l.unit_cost) || l.unit_cost < 0)) return pending('batch_cost_unavailable');

  const later = day => {
    if (day > through) return ing.projected ? projectedOn(ing.projected, day) : null;
    const row = ing.usage.get(day);
    if (!row) return 0;
    return row.without === undefined ? row.actual : row.without;
  };
  const tonight = ing.usage.get(night) ?? { actual: 0 };
  const withoutTonight = tonight.without === undefined ? tonight.actual : tonight.without;
  if (withoutTonight === null) return pending('without_usage_unavailable', { day: night });
  const paths = {};
  for (const [name, first] of [['W', withoutTonight], ['A', tonight.actual]]) {
    const path = walkPath(start, night, endDay, day => (day === night ? first : later(day)),
      replay, ing, through, policy);
    if (!path) {
      const day = days(shiftProjectionDate(night, 1), endDay).find(d => later(d) === null);
      return pending(day > through ? 'projection_unavailable' : 'without_usage_unavailable', { day });
    }
    paths[name] = path;
  }

  const lots = counted.map(lot => {
    const w = paths.W.lots.find(l => l.id === lot.id);
    const a = paths.A.lots.find(l => l.id === lot.id);
    const settled = lot.use_by <= through ||
      Boolean(paths.W.goneByThrough?.has(lot.id) && paths.A.goneByThrough?.has(lot.id));
    return { ingredient_id: ing.ingredient_id, batch_id: lot.id, on_hand: lot.left, use_by: lot.use_by,
      unit_cost: lot.unit_cost, waste_without: w.waste, waste_actual: a.waste,
      value: (w.waste - a.waste) * lot.unit_cost, settled };
  });
  return { status: lots.every(l => l.settled) ? 'settled' : 'projected',
    value: lots.reduce((n, l) => n + l.value, 0), lots, settles_on: endDay };
}

// policy: inventoryPolicyFor(...) result. through: the last service date that has happened.
// ingredients: [{ ingredient_id, batches: [{ id, received, use_by, quantity, unit_cost }],
//   counts: [{ id, day, timing, quantity }], disposals: [{ id, day, batch_id, quantity }],
//   usage: Map(day -> { actual, without }), projected: Map(day -> quantity) }]
// usage.without left undefined means the night had no picks; null means it is not known yet.
// acknowledged: Set of 'ingredient_id|day' shortfalls the owner has answered.
export function scoreWasteNights({ policy, through, nights, ingredients, acknowledged = new Set() }) {
  if (!policy?.allowanceOn || !through || !Array.isArray(nights) || !Array.isArray(ingredients)) {
    throw new TypeError('A policy, the last completed date, nights and ingredients are required.');
  }
  const scored = new Set(nights);
  const results = new Map();
  for (const night of nights) {
    if (night > through) throw new Error('A night is scored only after it has happened.');
    if (policy.effectiveDate == null || night < policy.effectiveDate) {
      results.set(night, { status: 'not_scored', reason: 'before_activation' });
    }
  }
  const first = ingredients.flatMap(ing => [
    ...ing.batches.map(l => l.received), ...(ing.counts ?? []).map(c => c.day), ...ing.usage.keys(),
  ]).concat(nights).sort()[0];

  const replays = ingredients.map(ing => {
    checkIngredient(ing);
    return [ing, replayActual(ing, first, through, scored, policy)];
  });
  const shortfalls = replays.flatMap(([, replay]) => replay.shortfalls);

  for (const night of nights) {
    if (results.has(night)) continue;
    const parts = replays.map(([ing, replay]) => scoreIngredient(ing, night, replay, through, policy, acknowledged));
    const held = parts.find(p => p.status === 'pending');
    if (held) {
      results.set(night, held);
      continue;
    }
    const lots = parts.flatMap(p => p.lots);
    results.set(night, {
      status: parts.every(p => p.status === 'settled') ? 'settled' : 'projected',
      waste_recovered: lots.reduce((n, l) => n + l.value, 0),
      settles_on: parts.map(p => p.settles_on).sort().at(-1),
      lots,
    });
  }
  return { nights: results, shortfalls };
}