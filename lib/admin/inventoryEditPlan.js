import { conversionUnit } from './inventoryConversionActions.js';
import { convertIngredientQuantity } from '../ingredientUnitConversions.js';

const storedTo = new Set(['each', 'can', 'oz', 'lb', 'g', 'kg', 'fl oz', 'cup', 'pt', 'qt', 'gal', 'ml', 'l', 'tsp', 'tbsp']);
const storedFrom = new Set([...storedTo, 'slice', 'bunch', 'package']);

export function planAdminInventoryEdit(state, requestedUnit) {
  if (state.blocked) return { blockers: [state.blocked] };
  const ingredient = {
    ...state.ingredient,
    ingredient_unit_conversions: state.conversions,
    ingredient_conversion_default_links: state.defaults,
    allowAiEstimates: false,
  };
  const blockers = [];
  const factor = (from, to, label) => {
    const converted = convertIngredientQuantity(1, from, to, ingredient);
    if (!converted || converted.estimated || !(converted.quantity > 0)) {
      blockers.push(`${label} needs a confirmed ${from || 'unknown unit'} → ${to} conversion.`);
      return 1;
    }
    return converted.quantity;
  };

  if (state.invoiceLine) {
    const line = state.invoiceLine;
    if (!line.ingredient_id) return { blockers: ['This line is unlinked. Open it in Invoice Review.'] };
    if (line.ingredient_id === ingredient.id) return { blockers: ['Choose a different ingredient.'] };
    const converted = convertIngredientQuantity(1, line.unit, ingredient.unit, ingredient);
    return {
      blockers,
      before: { item: line.item_name, quantity: line.quantity, unit: line.unit, linkedTo: state.sourceName },
      after: { linkedTo: ingredient.name, trackingUnit: ingredient.unit },
      note: converted && !converted.estimated
        ? null : 'The destination needs a confirmed purchase conversion. The line will remain under review after rebuild.',
      changes: { source: line.ingredient_id, destination: ingredient.id },
    };
  }

  const unit = conversionUnit(requestedUnit);
  const old = conversionUnit(ingredient.unit);
  if (!storedFrom.has(unit) || unit === old) return { blockers: ['Choose a different supported tracking unit.'] };
  const bridge = factor(old, unit, 'Tracking unit');
  const selected = convertIngredientQuantity(1, old, unit, ingredient);
  const sourceId = selected?.conversionId;
  if (ingredient.last_price != null && ingredient.standard_unit && conversionUnit(ingredient.standard_unit) !== old) {
    blockers.push('Verify the price denominator first. The tracking unit and the stored price unit differ.');
  }
  const quantity = (value, by, label) => {
    if (value == null || value === '' || !Number.isFinite(Number(value) * by)) {
      blockers.push(`${label} has an invalid quantity.`);
      return value;
    }
    return Number(value) * by;
  };
  const price = (value, by, label) => value == null ? null : quantity(value, 1 / by, label);
  const changeLine = (row, label) => ({
    ...row, unit, quantity: quantity(row.quantity, factor(row.unit, unit, label), label),
  });
  const recipes = state.recipes.map(row => changeLine(row, `Recipe line ${row.id}`));
  const counts = state.counts.map(row => changeLine(row, `Count line ${row.id}`));
  const rules = state.rules.map(row => ({
    context_key: row.context_key,
    context: Array.isArray(row.context?.recipe) ? {
      ...row.context,
      recipe: row.context.recipe.map(part => {
        if (part.id !== ingredient.id) return part;
        const label = `POS context ${row.context_key}`;
        const by = factor(part.unit, unit, label);
        return {
          ...part, unit, quantity: quantity(part.quantity, by, label),
          components: part.components?.map(component => ({
            ...component, quantity: quantity(component.quantity, by, label),
          })),
        };
      }),
    } : row.context,
    plan: {
      ...row.plan,
      operations: (row.plan?.operations ?? []).map(op => {
        const target = op.action === 'replace' ? op.target_id : op.ingredient_id;
        if (target !== ingredient.id || op.action === 'remove') return op;
        return changeLine(op, `POS rule ${row.context_key}`);
      }),
    },
  }));

  const workspace = state.workspace?.nodes ? {
    ...state.workspace,
    nodes: state.workspace.nodes.map(node => {
      const updated = { ...node };
      for (const part of ['draft', 'published']) {
        const revision = node[part];
        if (!Array.isArray(revision?.lines)) continue;
        updated[part] = {
          ...revision,
          lines: revision.lines.map(row => row.ingredient_id === ingredient.id
            ? changeLine(row, `Recipe workspace ${node.name || node.id}`)
            : row),
        };
      }
      return updated;
    }),
  } : state.workspace;
  const onHand = state.onHand.map(row => {
    const label = `Inventory batch ${row.id}`;
    const by = factor(row.unit, unit, label);
    return {
      id: row.id,
      invoiced_qty: row.invoiced_qty == null ? null : quantity(row.invoiced_qty, by, label),
      remaining_qty: quantity(row.remaining_qty, by, label),
      unit_cost: price(row.unit_cost, by, label),
    };
  });
  const waste = state.waste.map(row => Object.fromEntries([
    ['id', row.id],
    ...['presumed_qty', 'confirmed_waste_qty', 'adjustment_qty'].map(field =>
      [field, row[field] == null ? null : quantity(row[field], bridge, `Waste confirmation ${row.id}`)]),
  ]));

  // Keep the old-to-new bridge as evidence for invoices still entered in the old unit.
  const conversions = state.conversions.map(row => {
    let from = conversionUnit(row.from_unit);
    let to = conversionUnit(row.to_unit);
    if (row.id === sourceId || (from !== old && to !== old) || from === unit || to === unit) return row;
    let value = Number(row.factor);
    if (from === old) {
      from = unit;
      value /= bridge;
    } else {
      to = unit;
      value *= bridge;
    }
    if (!storedTo.has(to)) [from, to, value] = [to, from, 1 / value];
    if (!storedFrom.has(from) || !storedTo.has(to) || !(value > 0) || !Number.isFinite(value)) {
      blockers.push(`Conversion ${row.from_unit} → ${row.to_unit} cannot be stored in the proposed units.`);
    }
    return { ...row, from_unit: from, to_unit: to, factor: value };
  });
  const pairs = new Set();
  for (const row of conversions) {
    const key = [row.from_unit, row.to_unit].sort().join('|');
    if (pairs.has(key)) blockers.push(`Resolve duplicate conversion ${row.from_unit} → ${row.to_unit} first.`);
    pairs.add(key);
  }
  ingredient.ingredient_unit_conversions = conversions;
  for (const row of state.purchases) factor(row.unit, unit, `Invoice line ${row.id}`);

  const lastPrice = price(ingredient.last_price, bridge, 'Last price');
  const aiEstimate = price(ingredient.ai_estimate, bridge, 'Price estimate');
  const evidence = sourceId?.startsWith('shared:')
    ? state.defaults.find(link => `shared:${link.ingredient_conversion_defaults.id}` === sourceId)?.ingredient_conversion_defaults?.evidence
    : state.conversions.find(row => row.id === sourceId)?.evidence;
  const details = [
    ...state.recipes.map((row, index) => ({
      id: row.id, label: 'Recipe line', before: [row.quantity, row.unit], after: [recipes[index].quantity, unit],
    })),
    ...state.counts.map((row, index) => ({
      id: row.id, label: 'Count line', before: [row.quantity, row.unit], after: [counts[index].quantity, unit],
    })),
    ...state.rules.flatMap((row, index) => (row.plan?.operations ?? []).flatMap((op, opIndex) => {
      const next = rules[index].plan.operations[opIndex];
      return next === op ? [] : [{
        id: `${row.context_key}:${opIndex}`, label: 'POS rule',
        before: [op.quantity, op.unit], after: [next.quantity, unit],
      }];
    })),
    ...state.conversions.flatMap((row, index) => {
      const next = conversions[index];
      return next === row ? [] : [{
        id: row.id, label: 'Saved conversion',
        before: [`1 ${row.from_unit} = ${row.factor} ${row.to_unit}`],
        after: [`1 ${next.from_unit} = ${next.factor} ${next.to_unit}`],
      }];
    }),
  ];
  return {
    blockers: [...new Set(blockers)],
    details,
    factorEvidence: evidence || (selected && !selected.estimated && !sourceId ? 'Standard unit conversion' : null),
    before: { unit: old, lastPrice: ingredient.last_price, recipes: state.recipes.length, counts: state.counts.length, rules: state.rules.length },
    after: { unit, lastPrice, factor: bridge, purchases: state.purchases.length, batches: state.onHand.length },
    changes: { unit, lastPrice, aiEstimate, recipes, counts, rules, workspace, onHand, waste,
      conversions: conversions.filter((row, index) => row !== state.conversions[index]) },
  };
}