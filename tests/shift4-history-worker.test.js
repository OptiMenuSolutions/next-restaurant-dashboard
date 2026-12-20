import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getHistoryTarget,
  readHistorySnapshot,
  processShift4HistoryDay,
  runShift4HistoryBatch,
} from '../lib/pos/shift4HistoryWorker.js';

test('initial history targets exactly 112 completed business dates', () => {
  assert.deepEqual(
    getHistoryTarget(
      '2026-12-20T20:00:00Z',
      'America/Detroit',
      240
    ),
    {
      target_from: '2026-08-30',
      target_until: '2026-12-19',
      next_business_date: '2026-12-19',
    }
  );
});


test('history respects the restaurant business-day cutoff', () => {
  const result = getHistoryTarget(
    '2026-12-20T07:00:00Z',
    'America/Detroit',
    240
  );

  assert.equal(result.target_until, '2026-12-18');
  assert.equal(result.target_from, '2026-08-29');
});


const job = {
  restaurant_id: 'restaurant-1',
  connection_id: 'connection-1',
  operational_timezone: 'America/Detroit',
  cutoff_minutes: 240,
  next_business_date: '2026-12-19',
};


test('verified history retains only the target business night and excludes private fields', async () => {
  const result = await readHistorySnapshot({
    job,
    connection: {},
    now: () => '2026-12-20T20:00:00Z',
    createReader: ({ onPagination }) => async () => {
      onPagination({
        total: 1,
        received: 1,
        accumulated: 1,
      });

      return {
        tickets: [{
          external_ticket_id: 'ticket-1',
          ticket_type: 'sale',
          opened_at: '2026-12-19T20:00:00Z',
          closed_at: '2026-12-19T22:00:00Z',
          raw: {
            posRef: 'ticket-1',
            customerName: 'Private customer',
            ticketItems: [
              {
                posRef: 'line-1',
                itemRef: 'dish-1',
                addedAt: '2026-12-19T21:00:00Z',
                quantity: 2,
                type: 'sale',
              },
              {
                posRef: 'line-2',
                itemRef: 'dish-2',
                addedAt: '2026-12-20T19:00:00Z',
                quantity: 1,
                type: 'sale',
              },
            ],
          },
        }],
      };
    },
  });

  assert.equal(result.ticketTotal, 1);
  assert.equal(result.pagesRetrieved, 1);

  const lines =
    result.snapshot.sources[0].tickets[0].lines;

  assert.equal(lines.length, 1);
  assert.equal(lines[0].item_id, 'dish-1');

  assert.equal(
    JSON.stringify(result.snapshot)
      .includes('Private customer'),
    false
  );
});


test('unverified provider totals cannot become historical receipts', async () => {
  await assert.rejects(
    () => readHistorySnapshot({
      job,
      connection: {},
      createReader: ({ onPagination }) => async () => {
        onPagination({
          total: null,
          received: 0,
        });

        return { tickets: [] };
      },
    }),
    {
      code: 'SHIFT4_HISTORY_TOTAL_UNVERIFIED',
      needsReview: true,
    }
  );
});


test('no pending history import causes no provider activity', async () => {
  const result = await processShift4HistoryDay({
    rpc: async () => ({
      data: { claimed: false },
    }),
  }, {
    provider: {
      listInstalledLocations: async () => {
        throw new Error('Unexpected provider request');
      },
    },
  });

  assert.equal(result.status, 'idle');
});

test('history batch stops when no jobs remain', async () => {
  let calls = 0;

  const result = await runShift4HistoryBatch({}, {
    processDay: async () => {
      calls++;

      return calls === 1
        ? { status: 'pending' }
        : { status: 'idle' };
    },
  });

  assert.equal(calls, 2);
  assert.equal(result.processed, 1);
  assert.equal(result.saved, 1);
});


test('history batch stops after a provider wait', async () => {
  let calls = 0;

  const result = await runShift4HistoryBatch({}, {
    processDay: async () => {
      calls++;

      return { status: 'waiting' };
    },
  });

  assert.equal(calls, 1);
  assert.equal(result.waiting, 1);
  assert.equal(result.saved, 0);
});


test('history batch respects its maximum number of dates', async () => {
  let calls = 0;

  const result = await runShift4HistoryBatch({}, {
    maxDays: 3,
    processDay: async () => {
      calls++;

      return { status: 'pending' };
    },
  });

  assert.equal(calls, 3);
  assert.equal(result.saved, 3);
});


test('history batch stops before exceeding its time budget', async () => {
  let elapsed = 0;
  let calls = 0;

  const result = await runShift4HistoryBatch({}, {
    budgetMs: 10000,
    monotonic: () => elapsed,

    processDay: async () => {
      calls++;
      elapsed = 6000;

      return { status: 'pending' };
    },
  });

  assert.equal(calls, 1);
  assert.equal(result.saved, 1);
});


test('history batch reuses the installed-location lookup', async () => {
  let locationCalls = 0;

  const result = await runShift4HistoryBatch({}, {
    maxDays: 3,

    provider: {
      listInstalledLocations: async () => {
        locationCalls++;

        return [{
          id: 1,
          timeZone: 'America/Detroit',
        }];
      },
    },

    processDay: async (db, { provider }) => {
      const locations =
        await provider.listInstalledLocations();

      assert.equal(locations.length, 1);

      return { status: 'pending' };
    },
  });

  assert.equal(result.saved, 3);
  assert.equal(locationCalls, 1);
});