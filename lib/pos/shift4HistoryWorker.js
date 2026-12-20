import shift4, {
  createShift4ProjectionReader,
} from './providers/shift4.js';

import {
  createShift4ProjectionRateGate,
} from './shift4ProjectionRateGate.js';

import {
  projectionBusinessDate,
  projectionNightWindow,
  projectionInstant,
  shiftProjectionDate,
} from '../projections/businessTime.js';

import {
  shift4ProjectionSnapshot,
} from '../projections/shift4Source.js';

import {
  canonicalProjectionTimezone,
} from '../projections/nightlySource.js';


export function getHistoryTarget(
  requestedAt,
  timezone,
  cutoffMinutes,
  requestedDays = 112
) {
  if (
    !Number.isInteger(requestedDays) ||
    requestedDays < 1 ||
    requestedDays > 112
  ) {
    throw new Error('Invalid historical import duration');
  }

  const currentBusinessDate = projectionBusinessDate(
    requestedAt,
    timezone,
    cutoffMinutes
  );

  return {
    target_from: shiftProjectionDate(
      currentBusinessDate,
      -requestedDays
    ),
    target_until: shiftProjectionDate(
      currentBusinessDate,
      -1
    ),
    next_business_date: shiftProjectionDate(
      currentBusinessDate,
      -1
    ),
  };
}


async function rpc(db, name, args = {}) {
  const { data, error } = await db.rpc(name, args);

  if (error) {
    throw new Error(`${name}: ${error.message}`);
  }

  if (!data || typeof data !== 'object') {
    throw new Error(`Invalid ${name} response`);
  }

  return data;
}


async function updateClaimedJob(db, job, patch) {
  const { data, error } = await db
    .from('shift4_history_imports')
    .update({
      ...patch,
      updated_at: new Date().toISOString(),
    })
    .eq('id', job.id)
    .eq('lease_token', job.lease_token)
    .eq('status', 'running')
    .gt('lease_expires_at', new Date().toISOString())
    .select('*')
    .single();

  if (error || !data) {
    throw new Error(
      'SHIFT4_HISTORY_LEASE_CONFLICT'
    );
  }

  return data;
}


export async function readHistorySnapshot({
  job,
  connection,
  createReader = createShift4ProjectionReader,
  rateGate,
  now = () => new Date().toISOString(),
  signal,
}) {
  const day = job.next_business_date;

  const window = projectionNightWindow(
    day,
    job.operational_timezone,
    job.cutoff_minutes
  );

  const pages = [];

  const reader = createReader({
    rateGate,
    onPagination: page => pages.push(page),
  });

  const records = await reader(
    connection,
    {
      from: day,
      to: shiftProjectionDate(day, 1),
    },
    { signal }
  );

  const total = pages.at(-1)?.total;

  // Historical imports require a verified provider total.
  // A successful HTTP response alone is not sufficient.
  if (
    !Number.isSafeInteger(total) ||
    total < 0 ||
    total !== records.tickets.length ||
    pages.length === 0
  ) {
    throw Object.assign(
      new Error('Historical ticket total is unverified'),
      {
        code: 'SHIFT4_HISTORY_TOTAL_UNVERIFIED',
        needsReview: true,
      }
    );
  }

  const observedAt = now();

  const snapshot = shift4ProjectionSnapshot({
    restaurantId: job.restaurant_id,
    connectionId: job.connection_id,
    records,
    coverageFrom: window.from,
    coverageTo: window.to,
    observedAt,
    complete: true,
  });

  const from = projectionInstant(window.from);
  const to = projectionInstant(window.to);

  // The provider query includes neighboring calendar
  // dates. Retain only lines within this business night.
  for (const source of snapshot.sources) {
    source.tickets = source.tickets
      .map(ticket => ({
        ...ticket,
        lines: ticket.lines.filter(line => {
          const at = projectionInstant(line.at);

          return at >= from && at < to;
        }),
      }))
      .filter(ticket => ticket.lines.length > 0);
  }

  return {
    snapshot,
    observedAt,
    ticketTotal: total,
    pagesRetrieved: pages.length,
  };
}


export async function processShift4HistoryDay(
  db,
  {
    provider = shift4,
    createReader = createShift4ProjectionReader,
    rateGate = createShift4ProjectionRateGate(db),
    now = () => new Date().toISOString(),
    signal,
  } = {}
) {
  const claim = await rpc(
    db,
    'shift4_history_claim'
  );

  if (claim.claimed === false) {
    return { status: 'idle' };
  }

  let job = claim.job;

  if (!job?.id || !job.lease_token) {
    throw new Error('Invalid historical import claim');
  }

  try {
    // Never use a connection from a different tenant
    // or a different installed Shift4 location.
    const reply = await db
      .from('pos_connections')
      .select(`
        id,
        restaurant_id,
        provider,
        status,
        shift4_location_id,
        shift4_timezone
      `)
      .eq('id', job.connection_id)
      .eq('restaurant_id', job.restaurant_id)
      .single();

    const connection = reply.data;

    if (
      reply.error ||
      !connection ||
      connection.status !== 'connected' ||
      connection.provider !== 'shift4' ||
      String(connection.shift4_location_id) !==
        String(job.shift4_location_id)
    ) {
      throw new Error(
        'SHIFT4_HISTORY_CONNECTION_CHANGED'
      );
    }

    const locations = await provider
      .listInstalledLocations({ signal });

    const location = locations.find(
      item => String(item.id) ===
        String(job.shift4_location_id)
    );

    if (!location?.timeZone) {
      throw new Error(
        'SHIFT4_HISTORY_LOCATION_UNVERIFIED'
      );
    }

    const context = await rpc(
      db,
      'projection_ingestion_context',
      {
        p_restaurant_id: job.restaurant_id,
        p_business_date: (
          job.next_business_date ??
          now().slice(0, 10)
        ),
      }
    );

    if (context.restaurant_id !== job.restaurant_id) {
      throw new Error(
        'SHIFT4_HISTORY_TENANT_MISMATCH'
      );
    }

    const timezone = canonicalProjectionTimezone(
      context.timezone
    );

    const locationZone = canonicalProjectionTimezone(
      location.timeZone
    );

    if (timezone !== locationZone) {
      throw Object.assign(
        new Error('Historical import timezone mismatch'),
        {
          code: 'SHIFT4_HISTORY_TIMEZONE_MISMATCH',
          needsReview: true,
        }
      );
    }

    const cutoff =
      context.settings?.business_day_cutoff_minutes;

    if (
      !Number.isInteger(cutoff) ||
      cutoff < 0 ||
      cutoff >= 1440
    ) {
      throw new Error(
        'SHIFT4_HISTORY_CUTOFF_REQUIRED'
      );
    }

    // Establish the 112-day window once. Do not move
    // the target each time an interrupted job resumes.
    if (!job.target_from) {
      job = await updateClaimedJob(db, job, {
        ...getHistoryTarget(
          job.requested_at,
          timezone,
          cutoff,
          job.requested_days
        ),
        operational_timezone: timezone,
        cutoff_minutes: cutoff,
      });
    } else if (
      job.operational_timezone !== timezone ||
      job.cutoff_minutes !== cutoff
    ) {
      throw Object.assign(
        new Error('Historical import settings changed'),
        {
          code: 'SHIFT4_HISTORY_SETTINGS_CHANGED',
          needsReview: true,
        }
      );
    }

    const result = await readHistorySnapshot({
      job,
      connection,
      createReader,
      rateGate,
      now,
      signal,
    });

    const saved = await rpc(
      db,
      'shift4_history_save_day',
      {
        p_import_id: job.id,
        p_lease_token: job.lease_token,
        p_business_date: job.next_business_date,
        p_observed_at: result.observedAt,
        p_ticket_total: result.ticketTotal,
        p_pages_retrieved: result.pagesRetrieved,
        p_snapshot: result.snapshot,
      }
    );

    return {
      status: saved.status,
      import_id: job.id,
      business_date: job.next_business_date,
      verified_nights: saved.verified_nights,
      requested_days: job.requested_days,
    };

  } catch (error) {
    const retryDelay =
      Number.isSafeInteger(error.retryAfterMs) &&
      error.retryAfterMs >= 0
        ? Math.max(error.retryAfterMs, 600000)
        : 600000;

    const status = error.needsReview
      ? 'needs_review'
      : 'waiting';

    const code =
      error.code ||
      (
        error.status === 429
          ? 'SHIFT4_HISTORY_RATE_LIMIT'
          : 'SHIFT4_HISTORY_READ_FAILED'
      );

    await updateClaimedJob(db, job, {
      status,
      last_error: code,
      next_attempt_at: new Date(
        Date.parse(now()) + retryDelay
      ).toISOString(),
      lease_token: null,
      lease_expires_at: null,
    });

    return {
      status,
      import_id: job.id,
      error: code,
    };
  }
}

export async function runShift4HistoryBatch(
  db,
  {
    provider = shift4,
    processDay = processShift4HistoryDay,
    rateGate = createShift4ProjectionRateGate(db),
    monotonic = () => performance.now(),
    budgetMs = 210000,
    maxDays = 8,
  } = {}
) {
  const started = monotonic();
  const results = [];

  let locationRead;

  // Reuse one installed-location lookup throughout
  // this invocation rather than requesting it per day.
  const cachedProvider = {
    async listInstalledLocations(options) {
      locationRead ??=
        provider.listInstalledLocations(options);

      return locationRead;
    },
  };

  for (let i = 0; i < maxDays; i++) {
    const remaining =
      budgetMs - (monotonic() - started);

    if (remaining < 5000) break;

    const result = await processDay(db, {
      provider: cachedProvider,
      rateGate,
      signal: AbortSignal.timeout(
        Math.min(90000, Math.floor(remaining))
      ),
    });

    if (result.status === 'idle') {
      break;
    }

    results.push(result);

    // Do not keep claiming jobs while the provider
    // may be rate-limited or temporarily unavailable.
    if (result.status === 'waiting') {
      break;
    }
  }

  return {
    processed: results.length,

    saved: results.filter(
      r => ['pending', 'complete'].includes(r.status)
    ).length,

    completed: results.filter(
      r => r.status === 'complete'
    ).length,

    waiting: results.filter(
      r => r.status === 'waiting'
    ).length,

    needs_review: results.filter(
      r => r.status === 'needs_review'
    ).length,

    results,
  };
}