import {
  shiftProjectionDate,
} from '../projections/businessTime.js';


export function selectProjectedDemand(rows) {
  const values = new Map();
  const duplicates = new Set();

  for (const row of rows || []) {
    const id = row.projection_dishes?.menu_item_id;

    if (
      !id ||
      row.status !== 'ok' ||
      row.baseline_method !== 'CLEAN ONLY'
    ) {
      continue;
    }

    const raw = row.expected;

    const expected =
      typeof raw === 'string' && raw.trim()
        ? Number(raw)
        : raw;

    if (
      !Number.isFinite(expected) ||
      expected < 0
    ) {
      continue;
    }

    if (values.has(id)) {
      duplicates.add(id);
    } else {
      values.set(id, expected);
    }
  }

  // Ambiguous mappings must not produce demand scores.
  for (const id of duplicates) {
    values.delete(id);
  }

  return values;
}


export async function readRecommendationDemand(
  db,
  restaurantId,
  serviceDate,
  observedAt
) {
  const fallback = reason => ({
    input: {
      mode: 'legacy',
      reason,
    },
    byMenuItem: new Map(),
  });

  try {
    const config = await db
      .from('projection_restaurant_config')
      .select('enabled')
      .eq('restaurant_id', restaurantId)
      .maybeSingle();

    if (config.error) throw config.error;

    if (config.data?.enabled !== true) {
      return fallback('projections_disabled');
    }

    const priorDay = shiftProjectionDate(
      serviceDate,
      -1
    );

    const oldestSourceDate = shiftProjectionDate(
      serviceDate,
      -2
    );

    const runResult = await db
      .from('projection_forecast_runs')
      .select(`
        id,
        run_date,
        issued_at,
        source_through,
        projection_forecast_nights!inner(
          target_date,
          availability
        )
      `)
      .eq('restaurant_id', restaurantId)
      .eq(
        'projection_forecast_nights.target_date',
        serviceDate
      )
      .gte('run_date', priorDay)
      .lte('run_date', serviceDate)
      .lte('issued_at', observedAt)
      .order('run_date', { ascending: false })
      .order('issued_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (runResult.error) throw runResult.error;

    const run = runResult.data;

    if (!run) {
      return fallback('no_recent_projection');
    }

    if (
      !run.source_through ||
      run.source_through < oldestSourceDate
    ) {
      return fallback('projection_source_stale');
    }

    if (
      run.projection_forecast_nights?.[0]
        ?.availability !== 'available'
    ) {
      return fallback('forecast_unavailable');
    }

    // Retrieve the entire forecast instead of relying
    // on the database's default response row limit.
    const rows = [];
    const pageSize = 500;

    for (let offset = 0; ; offset += pageSize) {
      const result = await db
        .from('projection_forecast_dishes')
        .select(`
          dish_id,
          expected,
          status:trace->>status,
          baseline_method:trace->>baseline_method,
          projection_dishes!inner(menu_item_id)
        `)
        .eq('restaurant_id', restaurantId)
        .eq('run_id', run.id)
        .eq('target_date', serviceDate)
        .order('dish_id')
        .range(
          offset,
          offset + pageSize - 1
        );

      if (result.error) throw result.error;

      if (!Array.isArray(result.data)) {
        throw new Error(
          'Invalid projection forecast response'
        );
      }

      rows.push(...result.data);

      if (result.data.length < pageSize) {
        break;
      }
    }

    const byMenuItem =
      selectProjectedDemand(rows);

    if (byMenuItem.size === 0) {
      return fallback('no_verified_dish_forecasts');
    }

    return {
      input: {
        mode: 'projection',
        run_id: run.id,
        run_date: run.run_date,
        source_through: run.source_through,
        service_date: serviceDate,
        matched_dishes: byMenuItem.size,
      },
      byMenuItem,
    };

  } catch (error) {
    console.warn(
      '[recommendation-demand] Projection read failed:',
      restaurantId,
      error.code || 'READ_FAILED'
    );

    return fallback('projection_read_failed');
  }
}


export function applyRecommendationDemand(
  items,
  demand
) {
  const projectedMode =
    demand.input.mode === 'projection';

  return items.map(item => ({
    ...item,

    demandSource: projectedMode
      ? 'projection'
      : 'recent_sales',

    projectedUnits: projectedMode
      ? demand.byMenuItem.get(item.id) ?? null
      : null,
  }));
}


export function getRecommendationDemandUnits(item) {
  const value = item.demandSource === 'projection'
    ? item.projectedUnits
    : item.qty7d;

  return Number.isFinite(value) && value >= 0
    ? value
    : null;
}


export function hasPositiveRecommendationDemand(item) {
  const value = getRecommendationDemandUnits(item);

  return value !== null && value > 0;
}