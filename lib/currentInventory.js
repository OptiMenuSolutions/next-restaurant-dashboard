// lib/currentInventory.js
// Estimated on-hand inventory: every delivery still in stock, per restaurant.
// Built by rebuildCurrentInventory (overnight, and after any invoice save or
// line link) and read by the dashboard Waste Risk panel and Tonight's Dish, so
// both read the same stored estimates without recalculating history on each visit.
//
// Estimated, not counted: deliveries minus what recipes say POS sales used.
// Days left is not stored; it is worked out at read time from the delivery
// date and shelf life, so rows never go stale just because the date changed.

import { inventoryPolicyFor, loadInventoryActivation } from './inventoryPolicy.js';
import { computeWasteRisk } from './computeWasteRisk';
import { isDeliveredInvoice } from './invoiceRepricing';
import { applyInventoryCounts } from './applyInventoryCounts';
import { inventoryCountHistory } from './inventoryCountHistory';
import { inventoryBuild } from './inventoryBuild';
import { inventoryPosInputs } from './pos/usageInventory';
import { shiftProjectionDate } from './projections/businessTime.js';

import {
  loadRestaurantTimezone,
  requireRestaurantTimezone,
  restaurantLocalDate,
} from './restaurantTime';

function daysBetween(fromIso, toIso) {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${String(fromIso).slice(0, 10)}T00:00:00Z`)) / 86400000);
}

export async function readAllInventoryRows(makeQuery, label) {
  const rows = [];
  const PAGE = 500;

  for (let from = 0; ; ) {
    let page;

    try {
      const { data, error } = await makeQuery()
        .range(from, from + PAGE - 1);

      if (error) throw error;

      if (!Array.isArray(data)) {
        throw new Error('Expected a list of records.');
      }

      page = data;
    } catch (error) {
      throw new Error(
        `Inventory rebuild stopped: could not load ${label}. ${
          error?.message || 'Request failed.'
        }`
      );
    }

    if (page.length === 0) return rows;

    rows.push(...page);
    from += page.length;
  }
}

/**
 * Shelf lives this restaurant's own kitchen has shown us, from waste prompt
 * answers. { ingredientNameLower: days }. An ingredient needs at least
 * MIN_ANSWERS "thrown away" answers; its shelf life is their median, never
 * shorter than the longest "all used up" answer (it was still good then).
 */
export async function loadLearnedShelfLives(
  supabase,
  restaurantId
) {
  // Historical confirmation dates are not verified spoilage dates.
  // Do not derive shelf life from response timing.
  //
  // Keep existing observations in Supabase. Learning will resume
  // when we have sufficiently reliable event dates and evidence.
  return {};
}

/** Rebuilds and submissions are committed atomically by the database. */
export async function rebuildCurrentInventory(
  supabase,
  restaurantId,
  submission = null
) {
  return inventoryBuild(
    supabase,
    restaurantId,
    calculateInventory,
    submission
  );
}

// Everything the inventory replay reads, loaded once. Shared with the nightly value job so both
// work from the same deliveries, counts, sales and recipes.
export async function loadInventoryInputs(
  supabase,
  restaurantId,
  throughDate,
  submission = null,
  posBoundary = null
) {
  if (!restaurantId) {
    throw new Error('Restaurant ID is required.');
  }

  const activation = await loadInventoryActivation(supabase, restaurantId);
  const { effectiveDate, allowanceOn } = inventoryPolicyFor(restaurantId, activation);
  const startedAt = new Date();

  const counts = await inventoryCountHistory(
    supabase,
    restaurantId,
    throughDate,
    submission
  );

  const { data: rest, error: restaurantError } = await supabase
    .from('restaurants')
    .select('name, operational_timezone, freezes_beef, freezes_poultry, freezes_pork, freezes_seafood, freezes_bakery')
    .eq('id', restaurantId)
    .single();

  if (restaurantError || !rest) {
    throw new Error(
      `Inventory rebuild stopped: could not load restaurant settings. ${
        restaurantError?.message || 'Restaurant not found.'
      }`
    );
  }

  const timeZone = requireRestaurantTimezone(rest.operational_timezone);
  const scope = effectiveDate && throughDate >= effectiveDate
    ? { activation, throughDate, readAllInventoryRows } : null;
  const salesThrough = scope && !posBoundary && throughDate < restaurantLocalDate(timeZone)
    ? shiftProjectionDate(throughDate, 1) : throughDate;

  const [
    invoices,
    invoiceItems,
    posSales,
    menuItems,
    kept,
    learnedShelfLives,
    confirmationEvents,
  ] = await Promise.all([
    readAllInventoryRows(
      () => supabase
        .from('invoices')
        .select('id, date, delivery_date')
        .eq('restaurant_id', restaurantId)
        .order('id', { ascending: true }),
      'invoices'
    ),
    readAllInventoryRows(
      () => supabase
        .from('invoice_items')
        .select(`
          *,
          invoices!inner(id, date, delivery_date, restaurant_id),
          ingredients(
            id,
            name,
            unit,
            ingredient_unit_conversions(
              id, ingredient_id, from_unit, to_unit,
              factor, basis, evidence
            ),
            ingredient_conversion_default_links(
              ingredient_conversion_defaults(
                id, label, from_unit, to_unit,
                factor, basis, evidence, source_url
              )
            )
          )
        `)
        .eq('invoices.restaurant_id', restaurantId)
        .order('id', { ascending: true }),
      'invoice lines'
    ),
    readAllInventoryRows(
      () => supabase
        .from('pos_sales')
        .select(posBoundary || scope
          ? 'id, item_name, quantity_sold, refunds, sale_date, pos_system, upload_session_id, hour_of_day'
          : 'id, item_name, quantity_sold, refunds, sale_date, pos_system, upload_session_id')
        .eq('restaurant_id', restaurantId)
        .lte('sale_date', salesThrough)
        .order('id', { ascending: true }),
      'POS sales'
    ),
    // Archived dishes remain included because their sales consumed stock.
    readAllInventoryRows(
      () => supabase
        .from('menu_items')
        .select(`
          id,
          name,
          menu_item_components(
            id,
            component_ingredients(
              id,
              quantity,
              unit,
              ingredients(
                id,
                name,
                unit,
                ingredient_unit_conversions(
                  id,
                  ingredient_id,
                  from_unit,
                  to_unit,
                  factor,
                  basis,
                  evidence
                ),
                ingredient_conversion_default_links(
                  ingredient_conversion_defaults(
                    id,
                    label,
                    from_unit,
                    to_unit,
                    factor,
                    basis,
                    evidence,
                    source_url
                  )
                )
              )
            )
          )
        `)
        .eq('restaurant_id', restaurantId)
        .order('id', { ascending: true }),
      'menu recipes'
    ),
    readAllInventoryRows(
      () => supabase
        .from('waste_confirmations')
        .select('id, invoice_item_id')
        .eq('restaurant_id', restaurantId)
        .or('status.eq.kept,and(status.eq.pending,kept_days.gt.0)')
        .order('id', { ascending: true }),
      'kept-stock confirmations'
    ),
    loadLearnedShelfLives(supabase, restaurantId),
    readAllInventoryRows(
      () => supabase
        .from('waste_confirmations')
        .select(`
          id,
          invoice_item_id,
          status,
          confirmed_at,
          presumed_qty,
          confirmed_waste_qty,
          adjustment_qty
        `)
        .eq('restaurant_id', restaurantId)
        .in('status', ['confirmed_wasted', 'confirmed_used'])
        .not('confirmed_at', 'is', null)
        .not('adjustment_qty', 'is', null)
        .lt(
          'confirmed_at',
          posBoundary ? new Date(posBoundary.instant).toISOString() : new Date(
            Date.parse(`${throughDate}T00:00:00Z`) +
              2 * 86400000
          ).toISOString()
        )
        .order('id', { ascending: true }),
      'confirmed inventory events'
    ),
  ]);

    for (const event of confirmationEvents) {
    const presumedQty = Number(event.presumed_qty);

    if (
      !event.invoice_item_id ||
      !Number.isFinite(presumedQty) ||
      presumedQty < 0
    ) {
      throw new Error(
        'Inventory rebuild stopped: invalid confirmation event.'
      );
    }

    for (const field of [
      'confirmed_waste_qty',
      'adjustment_qty',
    ]) {
      if (
        event[field] != null &&
        (
          !Number.isFinite(Number(event[field])) ||
          Number(event[field]) < 0
        )
      ) {
        throw new Error(
          `Inventory rebuild stopped: invalid ${field}.`
        );
      }
    }
  }

  const freezeSettings = {
    beef: !!rest.freezes_beef,
    poultry: !!rest.freezes_poultry,
    pork: !!rest.freezes_pork,
    seafood: !!rest.freezes_seafood,
    bakery: !!rest.freezes_bakery,
  };

  const keptItemIds = new Set(
    kept.map((row) => row.invoice_item_id).filter(Boolean)
  );

  const usageInputs = await inventoryPosInputs(
    supabase,
    restaurantId,
    salesThrough,
    posSales,
    menuItems,
    posBoundary,
    scope
  );

  return {
    effectiveDate, allowanceOn, startedAt, counts, restaurantName: rest.name, timeZone,
    invoices, invoiceItems, posSales: usageInputs.posSales, menuItems: usageInputs.menuItems,
    recipeItems: menuItems, freezeSettings, keptItemIds, learnedShelfLives, confirmationEvents,
  };
}

export async function calculateInventory(
  supabase,
  restaurantId,
  throughDate,
  submission = null,
  posBoundary = null
) {
  const {
    effectiveDate, allowanceOn, startedAt, counts, restaurantName, timeZone,
    invoices, invoiceItems, posSales, menuItems, freezeSettings, keptItemIds,
    learnedShelfLives, confirmationEvents,
  } = await loadInventoryInputs(supabase, restaurantId, throughDate, submission, posBoundary);

  const conversionIssues = new Map();
  const base = computeWasteRisk(
    invoiceItems,
    invoices,
    posSales,
    menuItems,
    new Date(`${throughDate}T12:00:00`),
    freezeSettings,
    keptItemIds,
    learnedShelfLives,
    conversionIssues,
    effectiveDate,
    allowanceOn
  );

  const risks = applyInventoryCounts(
    base,
    {
      invoiceItems,
      invoices,
      posSales,
      menuItems,
      freezeSettings,
      keptItemIds,
      learnedShelfLives,
      confirmationEvents,
      effectiveDate,
      allowanceOn,
      conversionIssues,
      timeZone,
    },
    counts,
    throughDate
  );

  const now = startedAt.toISOString();

  for (const row of risks) {
    const counted = row.stockSource === 'count';

    if (
      !Number.isFinite(row.remainingQty) ||
      row.remainingQty < 0 ||
      (
        !counted &&
        (
          !row.invoiceItemId ||
          !Number.isFinite(row.invoicedQty) ||
          !Number.isFinite(row.unitCost) ||
          !Number.isInteger(row.shelfLife) ||
          row.invoicedQty < 0 ||
          row.remainingQty > row.invoicedQty ||
          row.unitCost < 0 ||
          row.shelfLife < 0
        )
      )
    ) {
      throw new Error(
        `Invalid inventory calculation for ${row.name || 'an ingredient'}.`
      );
    }
  }

  const rows = risks
    .filter((row) => row.remainingQty > 0)
    .map((row) => ({
      restaurant_id: restaurantId,
      stock_source: row.stockSource || 'invoice',
      count_line_id: row.stockSource === 'count'
        ? row.countLineId
        : null,
      invoice_item_id: row.invoiceItemId || null,
      invoice_id: row.invoiceId || null,
      ingredient_id: row.ingredientId || null,
      ingredient_name: row.name,
      delivery_date: row.deliveryDate == null
        ? null
        : String(row.deliveryDate).slice(0, 10),
      shelf_life: row.shelfLife,
      unit: row.unit || null,
      invoiced_qty: row.invoicedQty,
      remaining_qty: row.remainingQty,
      unit_cost: row.unitCost,
      is_protein: !!row.protein,
      computed_at: now,
    }));

  const issues = [...conversionIssues.values()];
  const incomplete = new Set(issues.map(issue => issue.ingredient_id));
  for (const row of risks) {
    if (incomplete.has(row.ingredientId)) row.inventoryIncomplete = true;
  }
  return { rows, risks, counts, conversionIssues: issues, restaurantName };
}

/**
 * Read a restaurant's inventory in the same shape computeWasteRisk returns,
 * with days left worked out for today. Works with the service client or the
 * signed-in user's client.
 */
export async function loadCurrentInventory(supabase, restaurantId) {
  const today = restaurantLocalDate(
    await loadRestaurantTimezone(supabase, restaurantId)
  );

  const data = [];
  const PAGE = 500;

  for (let from = 0; ; ) {
    const { data: page, error } = await supabase
      .from('current_inventory')
      .select('*')
      .eq('restaurant_id', restaurantId)
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1);

    if (error) throw error;
    if (!Array.isArray(page)) {
      throw new Error('Could not load current inventory. Please try again.');
    }
    if (page.length === 0) break;

    data.push(...page);
    from += page.length;
  }

  const rows = data.filter((r) =>
    (r.stock_source || 'invoice') === 'count' ||
    isDeliveredInvoice({ delivery_date: r.delivery_date }, today)
  ).map((r) => {
    const ageKnown =
      typeof r.delivery_date === 'string' &&
      r.shelf_life != null &&
      Number.isFinite(Number(r.shelf_life));

    const daysSinceDelivery = ageKnown
      ? daysBetween(r.delivery_date, today)
      : null;
    const daysLeft = ageKnown
      ? Number(r.shelf_life) - daysSinceDelivery
      : null;
    const remainingQty = Number(r.remaining_qty);
    const unitCost = r.unit_cost == null ? null : Number(r.unit_cost);

    if (
      !Number.isFinite(remainingQty) ||
      remainingQty < 0 ||
      (unitCost != null && (!Number.isFinite(unitCost) || unitCost < 0)) ||
      (ageKnown && !Number.isFinite(daysSinceDelivery))
    ) {
      throw new Error('Current inventory contains invalid quantities or dates.');
    }

    return {
      name: r.ingredient_name,
      ingredientId: r.ingredient_id,
      inventoryIncomplete: r.inventory_incomplete === true,
      stockSource: r.stock_source || 'invoice',
      countLineId: r.count_line_id || null,
      ageKnown,
      daysLeft,
      shelfLife: ageKnown ? Number(r.shelf_life) : null,
      daysSinceDelivery,
      deliveryDate: r.delivery_date,
      invoiceId: r.invoice_id,
      invoiceItemId: r.invoice_item_id,
      unit: r.unit,
      invoicedQty: r.invoiced_qty == null ? null : Number(r.invoiced_qty),
      remainingQty,
      unitCost,
      totalValue: unitCost == null ? null : remainingQty * unitCost,
      protein: !!r.is_protein,
      kept: false,
    };
  });

  // Unknown age stays unknown and sorts after dated stock.
  const urgency = (row) => row.daysLeft ?? Infinity;
  const byUrgency = (a, b) =>
    urgency(a) < urgency(b) ? -1 : urgency(a) > urgency(b) ? 1 : 0;

  const proteins = rows.filter((r) => r.protein).sort(byUrgency);
  const others = rows.filter((r) => !r.protein).sort(byUrgency);

  return [...proteins, ...others];
}