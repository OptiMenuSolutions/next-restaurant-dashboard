import {
  projectionBusinessDate,
  shiftProjectionDate,
} from './projections/businessTime.js';

export function inventoryStartDate(activatedAt, timeZone, cutoffMinutes) {
  const day = projectionBusinessDate(activatedAt, timeZone, cutoffMinutes);
  return shiftProjectionDate(day, 1);
}

export function inventoryStartFor(restaurantId, activation = null) {
  if (!restaurantId || (activation !== null && activation.restaurant_id !== restaurantId)) {
    throw new Error('Inventory policy restaurant mismatch.');
  }
  return activation === null ? null : shiftProjectionDate(activation.effective_date, 0);
}

// Input is in delivery order. Each replay only appends new batches.
export function batchOrder(batches, effectiveDate, useBy) {
  let sorted;
  return day => {
    if (effectiveDate == null || day < effectiveDate) return batches;
    if (!sorted || sorted.length !== batches.length) {
      sorted = batches
        .map(batch => ({
          batch,
          end: useBy(batch),
          received: batch.deliveryDate ?? batch.received_date ?? '',
          id: String(batch.invoiceItemId ?? batch.id ?? ''),
        }))
        .sort((a, b) =>
          Number(a.end == null) - Number(b.end == null) ||
          (a.end ?? '').localeCompare(b.end ?? '') ||
          a.received.localeCompare(b.received) ||
          a.id.localeCompare(b.id)
        )
        .map(row => row.batch);
    }
    return sorted;
  };
}

export function inventoryExpiry(batch) {
  if (batch.deliveryDate == null || batch.shelfLife == null) return null;
  return shiftProjectionDate(batch.deliveryDate, batch.shelfLife);
}


const INITIAL_ALLOWANCE_BPS = 300;

function checkedRate(bps) {
  if (!Number.isSafeInteger(bps) || bps < 0) {
    throw new Error('Invalid inventory allowance.');
  }
  return bps;
}

export function inventoryPolicyFor(restaurantId, activation = null) {
  const effectiveDate = inventoryStartFor(restaurantId, activation);
  if (effectiveDate === null) return { effectiveDate, allowanceOn: () => 0 };

  const { allowance_bps = INITIAL_ALLOWANCE_BPS, allowance_changes = [] } = activation;
  if (!Array.isArray(allowance_changes)) throw new Error('Invalid allowance history.');

  const rates = [{ date: effectiveDate, bps: checkedRate(allowance_bps) }];
  for (const change of allowance_changes) {
    const date = inventoryStartFor(restaurantId, change);
    if (!date || date <= rates.at(-1).date) {
      throw new Error('Allowance changes must have increasing effective dates.');
    }
    rates.push({ date, bps: checkedRate(change.allowance_bps) });
  }

  function allowanceOn(day) {
    if (day < effectiveDate) return 0;
    for (let i = rates.length - 1; i >= 0; i--) {
      if (day >= rates[i].date) return rates[i].bps;
    }
    throw new Error('Invalid inventory service date.');
  }

  return { effectiveDate, allowanceOn };
}

export function inventoryUsage(raw, bps = 0) {
  if (bps === 0) return raw;
  const usage = raw * (1 + checkedRate(bps) / 10000);
  if (!Number.isFinite(usage) || usage < 0) {
    throw new Error('Invalid inventory usage.');
  }
  return usage;
}


export async function loadInventoryActivation(db, restaurantId) {
  if (!restaurantId) throw new Error('Restaurant ID is required.');
  const { data, error } = await db.rpc('restaurant_inventory_policy', {
    p_restaurant_id: restaurantId,
  });
  if (error) throw Object.assign(new Error(error.message), { code: error.code });
  if (data === null) return null;
  inventoryStartFor(restaurantId, data);
  if (!Number.isSafeInteger(data?.allowance_bps) || !Array.isArray(data.allowance_changes)) {
    throw new Error('Invalid inventory policy response.');
  }
  return data;
}