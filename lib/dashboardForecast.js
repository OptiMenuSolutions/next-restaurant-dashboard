export function menuItemForecasts(rows) {
  const forecast = {};
  for (const row of rows) {
    const id = row.projection_dishes?.menu_item_id;
    if (!id || row.status !== 'ok' || row.baseline_method !== 'CLEAN ONLY') continue;

    const raw = row.expected;
    const value = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
    if (Number.isFinite(value) && value >= 0) forecast[id] = value;
  }
  return forecast;
}