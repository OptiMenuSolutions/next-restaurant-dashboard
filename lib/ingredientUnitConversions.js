import { convertQuantity } from './computeWasteRisk';
import {
  normalizeUnit,
  getUnitCategory,
} from './standardizedUnits';

const unit = (value) => {
  const normalized = normalizeUnit(value);

  return ({
    slices: 'slice',
    bunches: 'bunch',
    packages: 'package',
  })[normalized] || normalized;
};

const physical = new Set([
  'oz', 'lb', 'g', 'kg',
  'fl oz', 'cup', 'pt', 'qt', 'gal', 'ml', 'l',
  'tsp', 'tbsp', 'each', 'dozen',
]);

function exact(qty, from, to) {
  if (!from || !to) return null;
  if (from === to) return qty;

  if (!physical.has(from) || !physical.has(to)) {
    return null;
  }

  if (getUnitCategory(from) !== getUnitCategory(to)) {
    return null;
  }

  return convertQuantity(qty, from, to, '');
}

export function convertIngredientQuantity(
  qty,
  fromUnit,
  toUnit,
  ingredient
) {
  if (!Number.isFinite(qty) || qty < 0) return null;

  const from = unit(fromUnit);
  const to = unit(toUnit);

  if (!from || !to) return null;

  const direct = exact(qty, from, to);

  if (Number.isFinite(direct)) {
    return {
      quantity: direct,
      estimated: false,
      conversionId: null,
    };
  }

  const matches = [];

  const local = (ingredient?.ingredient_unit_conversions || [])
    .filter((row) => ingredient.allowAiEstimates !== false || row.basis !== 'estimated')
    .map((row) => ({
      ...row,
      priority: 2,
    }));

  const shared = (
    ingredient?.ingredient_conversion_default_links || []
  ).flatMap((link) => {
    const row = link.ingredient_conversion_defaults;

    if (!row || !ingredient?.id) return [];

    return [{
      ...row,
      id: `shared:${row.id}`,
      ingredient_id: ingredient.id,
      basis: 'shared_default',
      priority: 1,
    }];
  });

  const estimated = (
    ingredient?.allowAiEstimates === false ? [] : ingredient?.ai_unit_conversions || []
  ).map((row) => ({
    ...row,
    basis: 'estimated',
    priority: 0,
  }));

  for (const row of [...local, ...shared, ...estimated]) {
    // Never use another ingredient's local conversion.
    if (row.ingredient_id !== ingredient.id) continue;

    const factor = Number(row.factor);

    if (!Number.isFinite(factor) || factor <= 0) {
      continue;
    }

    const left = unit(row.from_unit);
    const right = unit(row.to_unit);

    // A saved conversion works in either direction.
    for (const [start, end, multiplier] of [
      [left, right, factor],
      [right, left, 1 / factor],
    ]) {
      const input = exact(qty, from, start);

      if (!Number.isFinite(input)) continue;

      const quantity = exact(
        input * multiplier,
        end,
        to
      );

      if (!Number.isFinite(quantity) || quantity < 0) {
        continue;
      }

      matches.push({
        quantity,
        estimated: row.basis === 'estimated',
        conversionId: row.id,
        priority: row.priority,
      });
    }
  }

  // A usable restaurant conversion takes priority over a shared average.
  // Conflicting conversions at the selected priority still require review.
  if (matches.length) {
    const priority = Math.max(
      ...matches.map((match) => match.priority)
    );

    const preferred = matches.filter(
      (match) => match.priority === priority
    );

    const first = preferred[0].quantity;

    const conflict = preferred.some((match) =>
      Math.abs(match.quantity - first) >
      1e-8 * Math.max(1, Math.abs(first))
    );

    if (conflict) return null;

    return {
      quantity: first,
      estimated: preferred.some((match) => match.estimated),
      conversionId: preferred[0].conversionId,
    };
  }

  // Preserve the existing weight/volume density estimate.
  // Never invent a piece, slice, bunch, or package weight.
  if (!physical.has(from) || !physical.has(to)) {
    return null;
  }

  const fromCategory = getUnitCategory(from);
  const toCategory = getUnitCategory(to);

  const densityConversion =
    (fromCategory === 'weight' && toCategory === 'volume') ||
    (fromCategory === 'volume' && toCategory === 'weight');

  if (!densityConversion) return null;

  const quantity = convertQuantity(
    qty,
    from,
    to,
    ingredient?.name || ''
  );

  return Number.isFinite(quantity) && quantity >= 0
    ? {
        quantity,
        estimated: true,
        conversionId: null,
      }
    : null;
}

export function requireIngredientConversion(
  qty,
  fromUnit,
  toUnit,
  ingredient
) {
  if (
    !Number.isFinite(qty) ||
    qty < 0 ||
    !ingredient?.id
  ) {
    throw new Error('Invalid ingredient conversion input');
  }

  const from = unit(fromUnit);
  const to = unit(toUnit);

  if (!from || !to) {
    throw new Error('Missing conversion unit');
  }

  if (qty === 0) {
    return {
      quantity: 0,
      estimated: false,
      conversionId: null,
    };
  }

  const result = convertIngredientQuantity(
    qty,
    from,
    to,
    ingredient
  );

  if (result) return result;

  // A null result can also mean contradictory saved factors.
  // Never ask AI to override an existing conversion conflict.
  const groups = [
    'ingredient_unit_conversions',
    'ingredient_conversion_default_links',
    ...(ingredient.allowAiEstimates === false ? [] : ['ai_unit_conversions']),
  ];

  for (const group of groups) {
    for (const row of ingredient[group] || []) {
      const isolated = {
        ...ingredient,
        ingredient_unit_conversions: [],
        ingredient_conversion_default_links: [],
        ai_unit_conversions: [],
        [group]: [row],
      };

      if (
        convertIngredientQuantity(qty, from, to, isolated)
      ) {
        throw new Error(
          `Conflicting saved conversions for ${ingredient.name}`
        );
      }
    }
  }

  const error = new Error(
    `Missing conversion for ${ingredient.name}: ` +
    `${qty} ${from} -> ${to}`
  );

  error.code = 'INGREDIENT_CONVERSION_REQUIRED';
  error.ingredientId = ingredient.id;
  error.quantity = qty;
  error.fromUnit = from;
  error.toUnit = to;

  throw error;
}