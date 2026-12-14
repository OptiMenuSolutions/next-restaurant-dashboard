// Browser-safe: no credentials, Claude client, or Node imports.

import { projectionBoundary, projectionInstant, shiftProjectionDate } from '../projections/businessTime.js';

export function missingPosCloseTimestamp() {
  return Object.assign(
    new Error('POS ticket close timestamps are required for as-of inventory.'),
    { code: 'POS_CLOSE_TIMESTAMP_REQUIRED' }
  );
}

export function posUsageNotApplied() {
  return Object.assign(
    new Error('POS usage has not been applied to the current sales revision.'),
    { code: 'POS_USAGE_NOT_APPLIED' }
  );
}

export function posCloseInstant(value) {
  try {
    return projectionInstant(value);
  } catch {
    throw missingPosCloseTimestamp();
  }
}

export async function inventoryPosInputs(
  db,
  restaurantId,
  throughDate,
  posSales,
  menuItems,
  boundary = null,
  scope = null
) {
  // Keep the existing sales order and replay rules. For an as-of build,
  // the reader replaces aggregate quantities with timestamp-bounded quantities.
  const baseSales = boundary
    ? await boundary.readSales(posSales)
    : posSales;

  const setting = await db
    .from('pos_usage_settings')
    .select('*')
    .eq('restaurant_id', restaurantId)
    .maybeSingle();

  if (setting.error) throw setting.error;

  if (
    !setting.data?.enabled ||
    throughDate < setting.data.start_date
  ) {
    return { posSales: await serviceSales(db, restaurantId, boundary, scope, baseSales), menuItems };
  }

  const source = await db.rpc(
    'pos_usage_source',
    { p_restaurant_id: restaurantId }
  );

  if (source.error) throw source.error;

  const saved = await db
    .from('pos_usage_results')
    .select('*')
    .eq('restaurant_id', restaurantId)
    .maybeSingle();

  if (saved.error) throw saved.error;

  if (
    !saved.data?.usable ||
    saved.data.source_revision !== source.data?.revision ||
    (boundary && (
      !boundary.appliedUsagePublicationId ||
      saved.data.publication_id !== boundary.appliedUsagePublicationId
    ))
  ) {
    if (boundary) throw posUsageNotApplied();

    throw new Error(
      'Inventory preserved while the background worker prepares updated POS data.'
    );
  }

  // Only successfully prepared servings appear in sales/recipes.
  // Blocked servings remain explicitly listed in the review report.
  // Replace the covered aggregate sales; never add both together.

  // Replace covered Shift4 API sales rather than adding another
  // deduction alongside their existing aggregated sales.
  const keep = baseSales.filter((sale) => !(
    sale.pos_system === 'shift4' &&
    sale.upload_session_id == null &&
    sale.sale_date >= setting.data.start_date
  ));

  const preparedSales = saved.data.sales.filter((sale) => {
    if (sale.sale_date > throughDate) return false;
    return !boundary || posCloseInstant(sale.closed_at) < boundary.instant;
  });

  return {
    posSales: await serviceSales(db, restaurantId, boundary, scope, keep, preparedSales),
    menuItems: [...menuItems, ...saved.data.recipes],
  };
}

async function serviceSales(db, restaurantId, boundary, scope, stored, prepared = []) {
  if (!scope) return [...stored, ...prepared];
  const { activation, throughDate, readAllInventoryRows } = scope;
  const versions = [activation, ...activation.allowance_changes].reverse();
  const days = new Map();
  function clock(date) {
    if (!days.has(date)) {
      const rule = versions.find(v => v.effective_date <= date);
      const zone = rule.time_zone;
      days.set(date, {
        cutoff: projectionInstant(projectionBoundary(date, zone, rule.cutoff_minutes)),
        previous: shiftProjectionDate(date, -1),
        hour: new Intl.DateTimeFormat('en-US', {
          timeZone: zone, hour: 'numeric', hourCycle: 'h23',
        }),
      });
    }
    return days.get(date);
  }

  const active = row => row.sale_date >= activation.effective_date;
  const result = prepared.map(row => {
    if (!active(row)) return row;
    const day = clock(row.sale_date);
    return posCloseInstant(row.closed_at) < day.cutoff
      ? { ...row, sale_date: day.previous } : row;
  });
  const groups = new Map();
  for (const row of stored) {
    if (!active(row) || row.pos_system !== 'shift4' || row.upload_session_id != null ||
        versions.find(v => v.effective_date <= row.sale_date).cutoff_minutes === 0) {
      result.push(row);
      continue;
    }
    if (!groups.has(row.sale_date)) groups.set(row.sale_date, []);
    groups.get(row.sale_date).push(row);
  }

  const key = (date, hour, name) => JSON.stringify([date, hour, name.trim().toLowerCase()]);
  const dates = [...groups.keys()];
  for (let i = 0; i < dates.length; i += 14) {
    const batch = dates.slice(i, i + 14);
    const tickets = await readAllInventoryRows(() => db.from('pos_tickets')
      .select('id,business_date,ticket_type,opened_at,closed_at,items:raw->ticketItems')
      .eq('restaurant_id', restaurantId).eq('pos_system', 'shift4')
      .in('business_date', batch).order('id', { ascending: true }), 'Shift4 inventory tickets');
    const totals = new Map();
    for (const ticket of tickets) {
      if (ticket.ticket_type === 'open') continue;
      const at = posCloseInstant(ticket.closed_at);
      if (boundary && at >= boundary.instant) continue;
      const date = ticket.business_date;
      const day = clock(date);
      const hour = Number(day.hour.format(ticket.opened_at ? projectionInstant(ticket.opened_at) : at));
      const items = ticket.items ?? ticket.raw?.ticketItems;
      if (!Array.isArray(items)) throw new Error('Missing Shift4 items.');
      for (const item of items) {
        if (item.isNonSalesRevenue || !item.name?.trim()) continue;
        const k = key(date, hour, item.name);
        const pair = totals.get(k) ?? [[0, 0], [0, 0]];
        const part = pair[at < day.cutoff ? 0 : 1];
        const qty = Number(item.quantity ?? 0);
        if (item.type !== 'void') part[0] += qty;
        if (item.type === 'refund') part[1] += Math.round(Math.abs(qty));
        totals.set(k, pair);
      }
    }
    const hundredths = n => Math.round(n * 100);
    for (const date of batch) for (const row of groups.get(date)) {
      const k = key(date, row.hour_of_day, row.item_name);
      const pair = totals.get(k);
      if (!pair || hundredths(pair[0][0] + pair[1][0]) !== hundredths(row.quantity_sold) ||
          pair[0][1] + pair[1][1] !== Number(row.refunds ?? 0)) {
        throw new Error('Shift4 inventory coverage mismatch.');
      }
      totals.delete(k);
      const early = hundredths(pair[0][0]);
      for (const [sale_date, qty, refunds] of [
        [clock(date).previous, early, pair[0][1]],
        [date, hundredths(row.quantity_sold) - early, pair[1][1]],
      ]) {
        if (qty || refunds) result.push({ ...row, sale_date, quantity_sold: qty / 100, refunds });
      }
    }
    if (totals.size) throw new Error('Unmatched Shift4 inventory tickets.');
  }
  return result.filter(row => row.sale_date <= throughDate);
}