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