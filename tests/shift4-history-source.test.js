import test from 'node:test';
import assert from 'node:assert/strict';

import {
  readArchivedShift4Snapshot,
} from '../lib/projections/shift4HistorySource.js';

const context = {
  restaurant_id: 'restaurant-1',
  business_date: '2026-12-01',
  timezone: 'America/Detroit',
  window_from: '2026-12-01T09:00:00Z',
  window_to: '2026-12-02T09:00:00Z',
  settings: {
    business_day_cutoff_minutes: 240,
  },
  connections: [{
    id: 'connection-1',
    provider: 'shift4',
  }],
};

const connection = {
  id: 'connection-1',
  shift4_location_id: 1,
};

const snapshot = {
  restaurant_id: 'restaurant-1',
  observed_at: '2026-12-20T20:00:00Z',
  sources: [{
    connection_id: 'connection-1',
    provider: 'shift4',
    complete: true,
    coverage_from: context.window_from,
    coverage_to: context.window_to,
    tickets: [],
  }],
};

function fixture() {
  const records = {
    shift4_history_imports: {
      id: 'import-1',
      restaurant_id: 'restaurant-1',
      connection_id: 'connection-1',
      shift4_location_id: 1,
      confirmed_available_from: '2026-08-30',
      operational_timezone: 'America/Detroit',
      cutoff_minutes: 240,
    },
    shift4_history_receipts: {
      business_date: '2026-12-01',
      observed_at: snapshot.observed_at,
      provider_ticket_total: 0,
      pages_retrieved: 1,
      snapshot: structuredClone(snapshot),
    },
  };

  const calls = [];

  const db = {
    from(table) {
      calls.push(table);

      const query = {
        select: () => query,
        eq: () => query,
        lte: () => query,
        gte: () => query,
        order: () => query,
        limit: () => query,
        maybeSingle: async () => ({
          data: records[table],
        }),
      };

      return query;
    },
  };

  return {
    db,
    records,
    calls,
  };
}

const opts = {
  now: () => Date.parse('2026-12-21T20:00:00Z'),
};

test('verified archive can provide a first observation', async () => {
  const f = fixture();

  assert.deepEqual(
    await readArchivedShift4Snapshot(
      f.db,
      context,
      connection,
      opts
    ),
    snapshot
  );
});


test('archive cannot provide a second observation', async () => {
  const f = fixture();

  const result = await readArchivedShift4Snapshot(
    f.db,
    {
      ...context,
      state: {
        transaction_digest: 'existing-digest',
      },
    },
    connection,
    opts
  );

  assert.equal(result, null);
  assert.equal(f.calls.length, 0);
});


test('unconfirmed historical availability cannot initialize projections', async () => {
  const f = fixture();

  f.records.shift4_history_imports
    .confirmed_available_from = null;

  assert.equal(
    await readArchivedShift4Snapshot(
      f.db,
      context,
      connection,
      opts
    ),
    null
  );
});


test('historical snapshots with different business windows are rejected', async () => {
  const f = fixture();

  f.records.shift4_history_receipts
    .snapshot.sources[0].coverage_from =
      '2026-12-01T10:00:00Z';

  assert.equal(
    await readArchivedShift4Snapshot(
      f.db,
      context,
      connection,
      opts
    ),
    null
  );
});


test('a single historical archive cannot replace multiple POS sources', async () => {
  const f = fixture();

  const result = await readArchivedShift4Snapshot(
    f.db,
    {
      ...context,
      connections: [
        ...context.connections,
        {
          id: 'connection-2',
          provider: 'shift4',
        },
      ],
    },
    connection,
    opts
  );

  assert.equal(result, null);
  assert.equal(f.calls.length, 0);
});