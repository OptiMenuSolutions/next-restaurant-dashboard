import { buildDishIngredientMap, buildIngredientSalesMap, computeWasteRisk } from './computeWasteRisk';
import { convertIngredientQuantity } from './ingredientUnitConversions';
import { convertInventoryQuantity } from './inventoryConversionIssues.js';
import { inventoryExpiry } from './inventoryPolicy.js';
import { restaurantLocalDate } from './restaurantTime';

// Turns the inventory replay's inputs (loadInventoryInputs) into what the waste recovered engine
// reads: lots, counts, disposals and daily usage per ingredient, plus each dish's recipe and
// ingredient costs by date. Ingredients are keyed by lower-case name, the same key the inventory
// replay uses to credit sales. Quantities are in each ingredient's tracked unit. Usage is raw:
// the engine adds the allowance in force on each date.

const keyOf = name => String(name || '').trim().toLowerCase();

export function buildValueInventory(inputs, through) {
  const {
    invoices, invoiceItems, posSales, menuItems, recipeItems = menuItems, freezeSettings,
    keptItemIds, learnedShelfLives, confirmationEvents = [], counts = [], timeZone,
  } = inputs;
  const issues = new Map();
  const ingredients = new Map();
  const entry = (name, id = null, unit = null) => {
    const key = keyOf(name);
    if (!ingredients.has(key)) {
      ingredients.set(key, { ingredient_id: key, id, name: String(name).trim(), unit,
        batches: [], counts: [], disposals: [], usage: new Map() });
    }
    const found = ingredients.get(key);
    found.id ??= id;
    found.unit ??= unit;
    return found;
  };

  // One lot per delivered invoice line, converted exactly as the inventory replay converts it.
  const lots = new Map();
  const asOf = new Date(`${through}T12:00:00`);
  for (const item of invoiceItems) {
    const [row] = computeWasteRisk([item], invoices, [], [], asOf, freezeSettings, keptItemIds, learnedShelfLives, issues);
    if (!row || !Number.isFinite(row.invoicedQty) || row.invoicedQty < 0 ||
        !Number.isFinite(row.unitCost) || row.unitCost < 0) continue;
    const ingredient = entry(row.name, row.ingredientId, row.unit);
    if (ingredient.unit !== row.unit) continue;
    const lot = { id: item.id, received: row.deliveryDate, use_by: inventoryExpiry(row),
      quantity: row.invoicedQty, unit_cost: row.unitCost };
    ingredient.batches.push(lot);
    lots.set(item.id, { lot, ingredient });
  }

  for (const line of counts) {
    if (!line.effective_date || line.effective_date > through) continue;
    const source = line.ingredients;
    if (!source?.name) continue;
    const ingredient = entry(source.name, source.id ?? line.ingredient_id, source.unit);
    const converted = convertIngredientQuantity(Number(line.quantity), line.unit, ingredient.unit,
      { ...source, allowAiEstimates: false });
    if (!converted || !Number.isFinite(converted.quantity) || converted.quantity < 0) {
      throw new Error(`Cannot convert the saved count for ${source.name}.`);
    }
    ingredient.counts.push({ id: line.id, day: line.effective_date,
      timing: line.count_timing === 'before_opening' ? 'before_opening' : 'closing', quantity: converted.quantity });
  }

  for (const event of confirmationEvents) {
    const found = lots.get(event.invoice_item_id);
    if (!found || issues.has(`invoice:${event.invoice_item_id}`)) continue;
    const day = restaurantLocalDate(timeZone, new Date(event.confirmed_at));
    if (day > through || day < found.lot.received) continue;
    found.ingredient.disposals.push({ id: event.id, day, batch_id: event.invoice_item_id,
      quantity: Number(event.adjustment_qty) });
  }

  // Daily usage, credited from POS sales through recipes, as the inventory replay credits it.
  const sales = buildIngredientSalesMap(posSales, buildDishIngredientMap(menuItems), through, issues);
  for (const [key, byDay] of Object.entries(sales)) {
    const ingredient = ingredients.get(key) ?? entry(key);
    for (const [day, quantity] of Object.entries(byDay)) ingredient.usage.set(day, { actual: quantity });
  }

  // Each menu item's recipe per plate, in the ingredients' tracked units.
  const recipesByMenuItem = new Map();
  for (const item of recipeItems) {
    if (!item?.id) continue;
    const parts = [];
    for (const part of buildDishIngredientMap([item]).values().next().value ?? []) {
      let quantity = part.quantity;
      if (part.recipeUnit && part.ingredientUnit && part.recipeUnit !== part.ingredientUnit) {
        const converted = convertInventoryQuantity(part.quantity, part.recipeUnit, part.ingredientUnit,
          part.ingredient, part, issues);
        // Usage skips a line it cannot convert, as the inventory replay does; cost becomes unknown.
        if (!converted) {
          parts.unconvertible = true;
          continue;
        }
        quantity = converted.quantity;
      }
      parts.push({ ingredient_id: part.nameLower, quantity });
    }
    if (parts.length || parts.unconvertible) recipesByMenuItem.set(item.id, parts);
  }

  // Cost per unit of an ingredient on a service date: the latest delivery on or before it.
  const byCost = new Map([...ingredients].map(([key, ing]) => [key,
    [...ing.batches].sort((a, b) => a.received.localeCompare(b.received) || String(a.id).localeCompare(String(b.id)))]));
  const costOn = (key, day) => {
    const list = byCost.get(key) ?? [];
    let cost = null;
    for (const lot of list) {
      if (lot.received > day) break;
      cost = lot.unit_cost;
    }
    return cost;
  };
  const recipeCost = (menuItemId, day) => {
    const recipe = recipesByMenuItem.get(menuItemId);
    if (!recipe || recipe.unconvertible) return null;
    let total = 0;
    for (const part of recipe) {
      const cost = costOn(part.ingredient_id, day);
      if (cost === null) return null;
      total += part.quantity * cost;
    }
    return total;
  };

  return { ingredients: [...ingredients.values()], recipesByMenuItem, costOn, recipeCost,
    conversionIssues: [...issues.values()] };
}