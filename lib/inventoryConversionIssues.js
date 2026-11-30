import { convertIngredientQuantity } from './ingredientUnitConversions.js';
import { normalizeUnit } from './standardizedUnits.js';

export function convertInventoryQuantity(quantity, from, to, ingredient, source, issues) {
  if (!Number.isFinite(quantity) || quantity < 0) {
    throw new Error('Invalid inventory conversion quantity.');
  }

  const converted = convertIngredientQuantity(quantity, from, to, {
    ...ingredient, allowAiEstimates: false,
  });
  if (converted && Number.isFinite(converted.quantity) && converted.quantity >= 0) {
    return converted;
  }
  if (converted) throw new Error('Invalid inventory conversion result.');

  const ingredient_id = ingredient?.id ?? source.ingredient_id;
  const { invoice_item_id, dish_id, recipe_component_id } = source;
  const from_unit = normalizeUnit(from) || from;
  const to_unit = normalizeUnit(to) || to;
  const key = invoice_item_id
    ? `invoice:${invoice_item_id}`
    : JSON.stringify(['recipe', dish_id, recipe_component_id, from_unit, to_unit]);

  issues.set(key, {
    key, ingredient_id, ingredient_name: ingredient?.name ?? source.ingredient_name,
    reason: invoice_item_id ? 'invoice_conversion_required' : 'recipe_usage_conversion_required',
    from_unit, to_unit,
    ...(invoice_item_id ? { invoice_item_id } : { dish_id, recipe_component_id }),
  });
  return null;
}

export async function readOpenInventoryConversionIssues(db, restaurantId) {
  const issues = [];
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await db.from('inventory_conversion_issues')
      .select('issue').eq('restaurant_id', restaurantId).is('resolved_at', null)
      .order('issue_key').range(offset, offset + pageSize - 1);
    if (error) throw error;
    issues.push(...data.map(row => row.issue));
    if (data.length < pageSize) return issues;
  }
}