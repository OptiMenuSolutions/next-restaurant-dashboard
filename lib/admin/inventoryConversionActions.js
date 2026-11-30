import { normalizeUnit } from '../standardizedUnits.js';

export function conversionUnit(value) {
  const normalized = normalizeUnit(value);
  return ({ slices: 'slice', bunches: 'bunch', packages: 'package' })[normalized] || normalized;
}

export async function readConversionInvoiceLines(db, restaurantId, issues) {
  const ids = [...new Set(issues.map(issue => issue.invoice_item_id).filter(Boolean))];
  const lines = new Map();
  for (let index = 0; index < ids.length; index += 100) {
    const { data, error } = await db.from('invoice_items')
      .select('id,item_name,quantity,unit,unit_cost,purchase_quantity,purchase_unit,purchase_unit_price,package_quantity,package_unit,package_description,package_validation_status,invoices!inner(restaurant_id)')
      .in('id', ids.slice(index, index + 100))
      .eq('invoices.restaurant_id', restaurantId);
    if (error) throw error;
    for (const { invoices, ...line } of data) lines.set(line.id, line);
  }
  return lines;
}

export async function saveConfirmedInventoryConversion(db, restaurantId, input) {
  const { ingredientId, basis } = input;
  const from = conversionUnit(input.fromUnit);
  const to = conversionUnit(input.toUnit);
  const factor = Number(input.factor);
  const evidence = typeof input.evidence === 'string' ? input.evidence.trim() : '';

  if (!from || !to || to === from || !Number.isFinite(factor) || factor <= 0) {
    throw new Error('Enter two different units and a positive factor.');
  }
  if (!['measured', 'package_label', 'reviewed_estimate'].includes(basis) || !evidence) {
    throw new Error('Choose a basis and enter the evidence for this factor.');
  }

  const { data: ingredient, error: loadError } = await db.from('ingredients')
    .select('unit').eq('id', ingredientId).eq('restaurant_id', restaurantId).maybeSingle();
  if (loadError) throw loadError;
  if (!ingredient || conversionUnit(ingredient.unit) !== to) {
    throw new Error('The ingredient or its tracking unit changed. Refresh conversions and try again.');
  }

  // For these units, the existing writer supports storing the reciprocal.
  const reciprocal = ['slice', 'bunch', 'package'].includes(to);
  const savedFactor = reciprocal ? 1 / factor : factor;
  if (!Number.isFinite(savedFactor) || savedFactor <= 0) {
    throw new Error('Enter a positive factor that can be stored in either direction.');
  }

  const { error } = await db.rpc('save_pos_conversion', {
    p_restaurant_id: restaurantId,
    p_ingredient_id: ingredientId,
    p_from: reciprocal ? to : from,
    p_to: reciprocal ? from : to,
    p_factor: savedFactor,
    p_basis: basis,
    p_evidence: evidence,
  });
  if (error) throw error;
}

export async function rebuildConversionInventory(db, restaurantId, { runUsage, rebuild }) {
  const { data: settings, error } = await db.from('pos_usage_settings')
    .select('enabled').eq('restaurant_id', restaurantId).maybeSingle();
  if (error) throw error;

  if (settings?.enabled) {
    const queued = await db.rpc('enqueue_pos_usage', { p_restaurant_id: restaurantId });
    if (queued.error) throw queued.error;
    const usage = await runUsage(db, restaurantId);
    if (usage.error || usage.retryPending || usage.skipped) {
      return { rebuilt: false, reason: usage.error || 'POS usage is still pending.' };
    }
    if (usage.applied) return { rebuilt: true };
  }

  await rebuild(db, restaurantId);
  return { rebuilt: true };
}