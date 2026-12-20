export function createShift4ProjectionRateGate(
  db,
  { now = Date.now } = {}
) {
  async function callGate(retryAfterMs = null) {
    const { data, error } = await db.rpc(
      'shift4_projection_rate_gate',
      {
        p_retry_after_ms: retryAfterMs,
      }
    );

    if (error) {
      throw new Error(
        `Shift4 request governor failed: ${error.message}`
      );
    }

    if (!data || typeof data.allowed !== 'boolean') {
      throw new Error(
        'Invalid Shift4 request governor response'
      );
    }

    return data;
  }

  return {
    async reserve() {
      const result = await callGate();

      if (result.allowed) {
        return result;
      }

      const retryAt = Date.parse(result.retry_at);

      if (!Number.isFinite(retryAt)) {
        throw new Error(
          'Invalid Shift4 governor retry time'
        );
      }

      throw Object.assign(
        new Error('Shift4 shared request budget unavailable'),
        {
          status: 429,
          retryAfterMs: Math.max(
            0,
            retryAt - now()
          ),
          reason: result.reason,
        }
      );
    },

    async block(retryAfterMs) {
      const delay =
        Number.isSafeInteger(retryAfterMs) &&
        retryAfterMs >= 0
          ? retryAfterMs
          : 600000;

      const result = await callGate(delay);

      if (
        result.allowed !== false ||
        !Number.isFinite(Date.parse(result.retry_at))
      ) {
        throw new Error(
          'Shift4 governor did not confirm the cooldown'
        );
      }

      return result;
    },
  };
}