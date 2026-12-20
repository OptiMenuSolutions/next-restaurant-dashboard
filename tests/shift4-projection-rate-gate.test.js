import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createShift4ProjectionRateGate,
} from '../lib/pos/shift4ProjectionRateGate.js';

import {
  createShift4ProjectionReader,
} from '../lib/pos/providers/shift4.js';

const connection = {
  shift4_location_id: 1,
};

const range = {
  from: '2026-11-22',
  to: '2026-11-23',
};

test('shared governor denies requests until capacity returns', async () => {
  const gate = createShift4ProjectionRateGate(
    {
      rpc: async () => ({
        data: {
          allowed: false,
          reason: 'hourly_budget',
          retry_at: '2026-11-22T11:00:00Z',
        },
      }),
    },
    {
      now: () => Date.parse('2026-11-22T10:00:00Z'),
    }
  );

  await assert.rejects(
    () => gate.reserve(),
    {
      status: 429,
      retryAfterMs: 3600000,
    }
  );
});

test('every projection ticket page reserves shared capacity', async () => {
  let reservations = 0;
  let requests = 0;

  const pages = [
    {
      results: [{ posRef: 'a' }],
      totalCount: 2,
      next: '?page=2',
    },
    {
      results: [{ posRef: 'b' }],
      totalCount: 2,
    },
  ];

  const reader = createShift4ProjectionReader({
    clientId: 'test',
    clientSecret: 'test',
    apiBase: 'https://example.test',
    rateGate: {
      reserve: async () => {
        reservations++;
      },
    },
    request: async () => {
      const page = pages[requests++];

      return {
        ok: true,
        status: 200,
        json: async () => page,
      };
    },
  });

  const result = await reader(connection, range);

  assert.equal(reservations, 2);
  assert.equal(requests, 2);
  assert.equal(result.tickets.length, 2);
});

test('a denied second page cannot become a complete ticket pull', async () => {
  let reservations = 0;
  let requests = 0;

  const reader = createShift4ProjectionReader({
    clientId: 'test',
    clientSecret: 'test',
    apiBase: 'https://example.test',
    rateGate: {
      reserve: async () => {
        reservations++;

        if (reservations === 2) {
          throw Object.assign(
            new Error('Request budget exhausted'),
            {
              status: 429,
              retryAfterMs: 3600000,
            }
          );
        }
      },
    },
    request: async () => {
      requests++;

      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: [{ posRef: 'a' }],
          totalCount: 2,
          next: '?page=2',
        }),
      };
    },
  });

  await assert.rejects(
    () => reader(connection, range),
    {
      status: 429,
      retryAfterMs: 3600000,
    }
  );

  assert.equal(requests, 1);
  assert.equal(reservations, 2);
});

test('provider rate limits trigger the shared cooldown', async () => {
  let requests = 0;
  const cooldowns = [];

  const reader = createShift4ProjectionReader({
    clientId: 'test',
    clientSecret: 'test',
    apiBase: 'https://example.test',
    rateGate: {
      reserve: async () => {},
      block: async delay => {
        cooldowns.push(delay);
      },
    },
    request: async () => {
      requests++;

      return {
        ok: false,
        status: 429,
        headers: {
          get: name =>
            name.toLowerCase() === 'retry-after'
              ? '3600'
              : null,
        },
        json: async () => ({
          message: 'Too Many Requests',
        }),
      };
    },
  });

  await assert.rejects(
    () => reader(connection, range),
    {
      status: 429,
      retryAfterMs: 3600000,
    }
  );

  assert.equal(requests, 1);
  assert.deepEqual(cooldowns, [3600000]);
});