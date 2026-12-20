// lib/pos/providers/shift4.js
//
// Shift4 / SkyTab POS adapter using the OAuth Token Flow to connect.
// Same interface as Square adapter — emits pos_sales-shaped records.
//
// Connect: merchant signs in to Shift4 (OAuth), picks a location, and we install
//   OptiMenu on it with their Bearer token (/marketplace/v2/lighthouse-token/...).
//   The access and refresh tokens are kept, and the refresh-shift4-tokens job
//   renews them before the roughly 24-hour access token expires (OA-009).
// Sales: GET /pos/v2/{locationId}/tickets, signed with OptiMenu's own HMAC
//   credentials, so a sign-in problem never stops the sales sync.

import { buildHmacHeaders } from '../hmac-auth.js';

const API_BASE = process.env.SHIFT4_API_HOST || 'https://conecto-api.shift4payments.com';
const CLIENT_ID = process.env.SHIFT4_CLIENT_ID;
const CLIENT_SECRET = process.env.SHIFT4_CLIENT_SECRET;
// Host for /oauth2/authorize and /oauth2/token. Different from API_BASE, and
// different again between sandbox and production.
const OAUTH_HOST = process.env.SHIFT4_OAUTH_HOST;
// The OAuth flow has its own client credentials, separate from the HMAC pair above.
const OAUTH_CLIENT_ID = process.env.SHIFT4_OAUTH_CLIENT_ID;
const OAUTH_CLIENT_SECRET = process.env.SHIFT4_OAUTH_CLIENT_SECRET;

function requireOauthHost() {
  if (!OAUTH_HOST) throw new Error('Missing SHIFT4_OAUTH_HOST in env');
  if (!OAUTH_CLIENT_ID || !OAUTH_CLIENT_SECRET) throw new Error('Missing SHIFT4_OAUTH_CLIENT_ID or SHIFT4_OAUTH_CLIENT_SECRET in env');
  return OAUTH_HOST.replace(/\/$/, '');
}

function bearer(token) {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

// Shift4 errors come back as { "error": { "status", "message" } }.
function getRetryAfterMs(res) {
  const raw = res.headers?.get?.('retry-after')?.trim();

  if (!raw) return null;

  if (/^\d+$/.test(raw)) {
    const ms = Number(raw) * 1000;
    return Number.isSafeInteger(ms) ? ms : null;
  }

  const timestamp = Date.parse(raw);

  return Number.isFinite(timestamp)
    ? Math.max(0, timestamp - Date.now())
    : null;
}

function shift4Error(label, res, data) {
  const err = new Error(`${label}: ${data?.error?.message || data?.message || res.status}`);
  err.status = res.status;

  if (res.status === 429) {
    err.retryAfterMs = getRetryAfterMs(res);
  }

  return err;
}

// ─── Connect (OAuth Token Flow) ───────────────────────────────────────────────
// Step 1: where the Connect Shift4 button sends the browser.
function getAuthUrl({ state, redirectUri }) {
  const params = new URLSearchParams({
    client_id: OAUTH_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    state,
  });
  return `${requireOauthHost()}/oauth2/authorize/?${params.toString()}`;
}

// Step 2: swap the ?code from the callback for the merchant access token.
// pendingLocation tells oauth-callback to send the merchant to the location
// picker instead of marking the connection live right away.
async function exchangeCode({ code, redirectUri }) {
  const res = await fetch(`${requireOauthHost()}/oauth2/token/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: OAUTH_CLIENT_ID,
      client_secret: OAUTH_CLIENT_SECRET,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw shift4Error('Shift4 token exchange failed', res, data);

  // Which fields Shift4 sent back, never the token values (OA-006).
  console.log('[shift4] token response fields:', Object.keys(data).sort().join(', '), '· expiration:', JSON.stringify(data.expiration ?? data.expires_in ?? 'none'));

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    expiresAt: expiryFrom(data),
    merchantId: null,
    locations: null,
    pendingLocation: true,
  };
}

// Step 3: the merchant's locations, with whether each can be installed.
async function listLocations(accessToken) {
  const res = await fetch(`${API_BASE}/marketplace/v2/lighthouse-token/locations`, {
    headers: bearer(accessToken),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw shift4Error('Shift4 locations fetch failed', res, data);

  return (data.results || []).map((l) => ({
    id: Number(l.id ?? l.location?.id),
    name: l.name || l.location?.name || `Location ${l.id ?? l.location?.id}`,
    isAvailable: !!l.isAvailable,
    reason: l.reason || null,
  }));
}

// Step 4: install OptiMenu on the chosen location. Shift4 returns 204.
async function installLocation(accessToken, locationId) {
  const res = await fetch(`${API_BASE}/marketplace/v2/lighthouse-token/installations`, {
    method: 'POST',
    headers: bearer(accessToken),
    body: JSON.stringify({ locationId }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw shift4Error('Shift4 installation failed', res, data);
  }
}

// When a Shift4 access token expires. Shift4 returns expiration information
// with each token (about 24 hours); if it is missing, assume 23 hours so the
// refresh job renews it in time.
function expiryFrom(data) {
  const secs = Number(data.expires_in);
  if (secs > 0) return new Date(Date.now() + secs * 1000).toISOString();
  const at = data.expiration ?? data.expires_at ?? data.expiresAt;
  // A small number is seconds from now; a bigger one is a Unix time.
  if (typeof at === 'number' && at > 0 && at < 1e7) return new Date(Date.now() + at * 1000).toISOString();
  if (typeof at === 'string' && /^\d+$/.test(at)) return expiryFrom({ expiration: Number(at) });
  if (at != null) {
    const t = typeof at === 'number' ? new Date(at < 1e12 ? at * 1000 : at) : new Date(at);
    if (!Number.isNaN(t.getTime())) return t.toISOString();
  }
  return new Date(Date.now() + 23 * 3600 * 1000).toISOString();
}

// OA-009: renew the merchant's access token with grant_type=refresh_token.
// If Shift4 hands back a new refresh token too, that one replaces the old.
// err.reauth is true when only the merchant signing in again can fix it.
async function refresh(conn) {
  if (!conn.refresh_token) {
    throw Object.assign(new Error('No refresh token is saved for this connection'), { reauth: true });
  }
  const res = await withRetry(() => fetch(`${requireOauthHost()}/oauth2/token/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: conn.refresh_token,
      client_id: OAUTH_CLIENT_ID,
      client_secret: OAUTH_CLIENT_SECRET,
    }),
  }));
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    const why = data?.error_description || (typeof data?.error === 'string' ? data.error : data?.error?.message) || data?.message || res.status;
    const err = new Error(`Shift4 token refresh failed (HTTP ${res.status}): ${why}`);
    err.status = res.status;
    // A refused refresh token (revoked, expired or invalid) only comes back
    // when the merchant signs in again. Rate limits and outages are retried.
    err.reauth = (res.status >= 400 && res.status < 500 && res.status !== 429) || /invalid|revoked|expired/i.test(String(why));
    throw err;
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || conn.refresh_token,
    expiresAt: expiryFrom(data),
  };
}

// Every location currently installed for OptiMenu, with its time zone. Used by
// the daily reconciliation cron (one call per day for all restaurants).
async function listInstalledLocations({ signal } = {}) {
  const path = '/marketplace/v2/locations';
  const res = await withRetry(() => fetch(`${API_BASE}${path}`, {
    signal,
    headers: buildHmacHeaders({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, method: 'GET', path }),
  }));
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw shift4Error('Shift4 installed locations fetch failed', res, data);
  return (data.results || []).map((l) => ({
    id: Number(l.id),
    name: l.name || null,
    timeZone: l.timeZone || null,
  }));
}

// Partner-initiated uninstall (Disconnect button). A 404 means it is already gone.
async function removeInstallation(locationId) {
  const path = `/marketplace/v2/locations/${locationId}`;
  const headers = buildHmacHeaders({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, method: 'DELETE', path });
  const res = await fetch(`${API_BASE}${path}`, { method: 'DELETE', headers });
  if (!res.ok && res.status !== 404) {
    const data = await res.json().catch(() => ({}));
    throw shift4Error('Shift4 uninstall failed', res, data);
  }
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// Used until the daily reconciliation has stored the location's own time zone.
const DEFAULT_TIME_ZONE = 'America/New_York';

// YYYY-MM-DD of a timestamp in the given time zone (en-CA formats as YYYY-MM-DD).
function localDate(isoTimestamp, timeZone) {
  const d = new Date(isoTimestamp);
  if (Number.isNaN(d.getTime())) return null;
  const fmt = (tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  try {
    return fmt(timeZone || DEFAULT_TIME_ZONE);
  } catch {
    return fmt(DEFAULT_TIME_ZONE); // unknown zone name
  }
}

function shiftDate(ymd, days) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Retry short transient failures locally. Longer provider-mandated
// waits must be handled by the background job scheduler.
// Each attempt builds a fresh HMAC-signed request.
async function withRetry(makeRequest, attempts = 3) {
  const maxInlineWaitMs = 10000;

  for (let i = 0; ; i++) {
    const res = await makeRequest();

    if (res.status !== 429 && res.status < 500) return res;
    if (i >= attempts - 1) return res;

    const retryAfterMs = getRetryAfterMs(res);

    // Do not guess when a rate-limited request may resume.
    if (res.status === 429 && retryAfterMs === null) {
      return res;
    }

    const waitMs = retryAfterMs ?? 1000 * 2 ** i;

    // Never retry earlier than the provider permits.
    if (waitMs > maxInlineWaitMs) {
      console.warn(
        `[shift4] ${res.status} from Shift4, deferring retry for ${waitMs}ms`
      );

      return res;
    }

    console.warn(
      `[shift4] ${res.status} from Shift4, retrying in ${waitMs}ms`
    );

    await new Promise(r => setTimeout(r, waitMs));
  }
}

// Local hour (0 to 23) of a timestamp in the given time zone.
function localHour(isoTimestamp, timeZone) {
  const d = new Date(isoTimestamp);
  if (Number.isNaN(d.getTime())) return null;
  const fmt = (tz) => Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(d));
  try {
    return fmt(timeZone || DEFAULT_TIME_ZONE);
  } catch {
    return fmt(DEFAULT_TIME_ZONE);
  }
}

// Retrieve tickets by date, then request typed instructions for closed tickets.
// Preserve the original financial data and match details by POS identifiers.
async function pullTickets(connection, { from, to }, {
  request = fetch,
  clientId = CLIENT_ID,
  clientSecret = CLIENT_SECRET,
  apiBase = API_BASE,
  specialRequestsEnabled = process.env.SHIFT4_SPECIAL_REQUESTS_ENABLED === 'true',
  projectionRaw = false,
  onPagination,
  rateGate,
} = {}) {
  const locationId = connection.shift4_location_id;
  if (!locationId) throw new Error('Shift4 connection missing shift4_location_id');
  if (!clientId || !clientSecret) throw new Error('Missing SHIFT4_CLIENT_ID or SHIFT4_CLIENT_SECRET in env');

  // Include the full final local day, including evening sales dated
  // the following day in UTC. The local-date filter below trims extras.
  const qs = `filter[dateTimeFrom]=${shiftDate(from, -1)}&filter[dateTimeTo]=${shiftDate(to, 2)}`;
  const path = `/pos/v2/${locationId}/tickets`;
  async function requestTicketPage(url) {
    // Reserve capacity before signing and sending the request.
    await rateGate?.reserve();

    const response = await request(url, {
      headers: buildHmacHeaders({
        clientId,
        clientSecret,
        method: 'GET',
        path,
      }),
    });

    if (response.status === 429 && rateGate) {
      const retryAfterMs = getRetryAfterMs(response);

      try {
        await rateGate.block(retryAfterMs);
      } catch (error) {
        console.error(
          '[shift4] Failed to record shared rate-limit cooldown:',
          error.message
        );
      }

      // Defer immediately instead of retrying inline while
      // the shared governor is blocked.
      throw Object.assign(
        new Error('Shift4 ticket request rate limited'),
        {
          status: 429,
          retryAfterMs,
        }
      );
    }

    return response;
  }

  const res = await withRetry(
    () => requestTicketPage(`${apiBase}${path}?${qs}`)
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw shift4Error('Shift4 tickets fetch failed', res, data);
  if (!Array.isArray(data.results)) {
    throw new Error('Shift4 tickets response is missing its results array');
  }

  const rows = [...data.results];
  const seen = new Set();
  let page = data, pages = 0, declared = null;

  function describePaginationMeta(meta, depth = 0) {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta) || depth >= 3) {
      return undefined;
    }

    return Object.fromEntries(Object.entries(meta).slice(0, 30).map(([key, item]) => {
      if (typeof item === 'boolean' || item === null) return [key, item];

      if (
        /^(total|totalCount|count|page|pageNumber|pageCount|pageSize|limit|offset|returned)$/i.test(key) &&
        (typeof item === 'number' || (typeof item === 'string' && /^\d+$/.test(item)))
      ) {
        return [key, Number(item)];
      }

      if (Array.isArray(item)) return [key, 'array'];
      if (typeof item === 'object') {
        return [key, describePaginationMeta(item, depth + 1) ?? 'object'];
      }

      return [key, typeof item];
    }));
  }

  const inspect = (value, response) => {
    pages++;

    const totals = [
      value.meta?.count,
      value.totalCount,
      value.total,
      value.pagination?.totalCount,
      value.pagination?.total,
      response.headers?.get?.('x-total-count'),
    ].filter(v => v !== undefined && v !== null);

    for (const total of totals) {
      const n = Number(total);
      if (!Number.isSafeInteger(n) || n < 0 || (declared !== null && declared !== n)) {
        throw new Error('Invalid or changing Shift4 total count');
      }
      declared = n;
    }

    onPagination?.({
      page: pages,
      received: value.results.length,
      accumulated: rows.length,
      total: declared,
      has_next: Boolean(value.links?.next ?? value.pagination?.next ?? value.next),
      fields: Object.keys(value).sort(),
      meta: describePaginationMeta(value.meta),
    });
  };

  inspect(page, res);

  for (;;) {
    const next = page.links?.next ?? page.pagination?.next ?? page.next;

    if (!next) {
      if (page.hasMore === true || page.pagination?.hasMore === true || page.nextCursor || page.nextPage) {
        throw new Error('Shift4 pagination requires a complete next-page link');
      }

      if (!projectionRaw && declared === null) {
        throw new Error('Shift4 sales sync could not verify the provider ticket total');
      }

      if (declared !== null && rows.length !== declared) {
        throw new Error('Shift4 ticket pages do not reconcile to the total count');
      }

      const size = Number(page.pagination?.pageSize ?? page.pageSize);
      if (declared === null && Number.isSafeInteger(size) && size > 0 && page.results.length >= size) {
        throw new Error('A full Shift4 page has no total or next-page link');
      }

      break;
    }

    const href = typeof next === 'string' ? next : next.href;
    const url = new URL(href, `${apiBase}${path}`), base = new URL(apiBase);

    if (url.origin !== base.origin || url.pathname !== path || seen.has(url.href)) {
      throw new Error('Invalid Shift4 pagination link');
    }

    seen.add(url.href);

    const response = await withRetry(
      () => requestTicketPage(url.href)
    );

    page = await response.json().catch(() => ({}));

    if (!response.ok) throw shift4Error('Shift4 next ticket page failed', response, page);
    if (!Array.isArray(page.results)) {
      throw new Error('Shift4 returned an invalid next ticket page');
    }
    rows.push(...page.results);
    inspect(page, response);

    if (page.results.length === 0 && rows.length !== declared) {
      throw new Error('Shift4 returned an empty page before the ticket total was verified');
    }
  }

  if (pages > 1) {
    const ticketRefs = new Set();

    for (const ticket of rows) {
      const ref = ticket.posRef ?? (
        ticket.orderNumber != null && ticket.openedAt
          ? `${ticket.orderNumber}:${ticket.openedAt}`
          : null
      );

      if (ref == null || ticketRefs.has(String(ref))) {
        throw new Error('Shift4 ticket pages contain a missing or duplicate ticket reference');
      }

      ticketRefs.add(String(ref));
    }
  }

  if (projectionRaw) return rows;

  const timeZone = connection.shift4_timezone || DEFAULT_TIME_ZONE;
  const tickets = rows.filter((ticket) => {
    const ts = ticket.closedAt || ticket.openedAt;
    const date = ts ? localDate(ts, timeZone) : null;
    return date && date >= from && date <= to;
  });
  console.log(`[shift4] GET ${path}: ${rows.length} ticket(s) returned, ${tickets.length} dated ${from} to ${to} (${timeZone})`);

  // Keep regular sales syncing while access to the additional lookup
  // endpoint is unresolved. Enable only after Shift4 confirms access.
  if (!specialRequestsEnabled) {
    console.warn(
      '[shift4] Special-request lookup is disabled. Standard tickets and sales will sync; typed requests have not been retrieved.'
    );
    return tickets;
  }

  // Lookup supports historical tickets. Keep open checks unchanged.
  const closedTickets = tickets.filter(
    (ticket) => ticket.type !== 'open' && ticket.closedAt
  );
  const lookupLocationId = Number(locationId);
  if (!Number.isSafeInteger(lookupLocationId) || lookupLocationId <= 0) {
    throw new Error('Shift4 location ID is invalid');
  }

  const lookupPath = '/pos/v2/lookup/tickets';

  function readRequests(value, label) {
    if (value == null) return [];
    if (!Array.isArray(value) || value.some((text) => typeof text !== 'string')) {
      throw new Error(`Shift4 returned invalid special requests for ${label}`);
    }
    return value;
  }

  function indexByRef(rows, label) {
    if (!Array.isArray(rows)) {
      throw new Error(`Shift4 lookup is missing ${label}`);
    }
    const indexed = new Map();
    for (const row of rows) {
      if (!row?.posRef) {
        throw new Error(`Shift4 lookup returned ${label} without a POS reference`);
      }
      const key = String(row.posRef);
      if (indexed.has(key)) {
        throw new Error(`Shift4 lookup returned a duplicate reference in ${label}`);
      }
      indexed.set(key, row);
    }
    return indexed;
  }

  for (let offset = 0; offset < closedTickets.length; offset += 25) {
    const batch = closedTickets.slice(offset, offset + 25);
    if (batch.some((ticket) => !ticket.posRef)) {
      throw new Error('Cannot retrieve special requests for a ticket without a POS reference');
    }

    const body = JSON.stringify({
      filter: {
        refs: batch.map((ticket) => ({
          locationId: lookupLocationId,
          posRef: String(ticket.posRef),
        })),
      },
      properties: [
        { name: 'posRef' },
        {
          name: 'ticketItems',
          properties: [
            { name: 'posRef' },
            { name: 'specialRequests' },
            {
              name: 'ticketItemModifiers',
              properties: [
                { name: 'posRef' },
                { name: 'specialRequests' },
              ],
            },
          ],
        },
      ],
    });

    const lookupRes = await withRetry(() =>
      request(`${apiBase}${lookupPath}`, {
        method: 'POST',
        headers: buildHmacHeaders({
          clientId,
          clientSecret,
          method: 'POST',
          path: lookupPath,
          body,
        }),
        body,
      })
    );
    const lookupData = await lookupRes.json().catch(() => ({}));
    if (!lookupRes.ok) {
      throw shift4Error('Shift4 special requests lookup failed', lookupRes, lookupData);
    }

    const detailsByRef = indexByRef(lookupData.results, 'tickets');

    for (const ticket of batch) {
      const detail = detailsByRef.get(String(ticket.posRef));
      if (!detail) {
        throw new Error(`Shift4 lookup did not return ticket ${ticket.posRef}`);
      }

      const itemsByRef = indexByRef(detail.ticketItems, 'ticket items');
      ticket.ticketItems = (ticket.ticketItems || []).map((item) => {
        const itemDetail = itemsByRef.get(String(item.posRef));
        if (!itemDetail) {
          throw new Error(`Shift4 lookup did not return item ${item.posRef}`);
        }

        const modifiers = item.ticketItemModifiers || [];
        const modifiersByRef = indexByRef(
          itemDetail.ticketItemModifiers || [],
          'ticket modifiers'
        );

        return {
          ...item,
          specialRequests: readRequests(
            itemDetail.specialRequests,
            `item ${item.posRef}`
          ),
          ticketItemModifiers: modifiers.map((modifier) => {
            const modifierDetail = modifiersByRef.get(String(modifier.posRef));
            if (!modifierDetail) {
              throw new Error(`Shift4 lookup did not return modifier ${modifier.posRef}`);
            }
            return {
              ...modifier,
              specialRequests: readRequests(
                modifierDetail.specialRequests,
                `modifier ${modifier.posRef}`
              ),
            };
          }),
        };
      });
    }
  }

  const typedRequests = closedTickets.reduce((sum, ticket) => sum + (ticket.ticketItems || []).reduce((n, item) => n + (item.specialRequests || []).length + (item.ticketItemModifiers || []).reduce((m, mod) => m + (mod.specialRequests || []).length, 0), 0), 0);
  console.log(`[shift4] POST ${lookupPath}: ${closedTickets.length} closed ticket(s) looked up in ${Math.ceil(closedTickets.length / 25)} call(s), ${typedRequests} typed special request(s)`);

  return tickets;
}

// Turns one pull into pos_sales rows and raw ticket records.
function buildRecords(tickets, { from, to }, timeZone) {
  const tally = new Map(); // key: `${date}||${hour}||${lowername}`
  const ticketRecords = [];

  for (const ticket of tickets) {
    // Date the sale in the restaurant's own time zone, not UTC: a 9 PM
    // Eastern check closes after midnight UTC and would land on the next day.
    const ts = ticket.closedAt || ticket.openedAt;
    const saleDate = ts ? localDate(ts, timeZone) : null;
    if (!saleDate || saleDate < from || saleDate > to) continue;

    // Hour of the order (when it was opened), in local time.
    const orderTs = ticket.openedAt || ticket.closedAt;
    const hour = orderTs ? localHour(orderTs, timeZone) : null;
    const items = ticket.ticketItems || [];

    // Shift4 tickets have no id field; posRef is the POS ticket reference.
    // Fallback: order number + open time (order numbers can repeat across days).
    const externalId =
      ticket.posRef != null ? String(ticket.posRef)
      : ticket.orderNumber != null && ticket.openedAt ? `${ticket.orderNumber}:${ticket.openedAt}`
      : null;

    if (externalId) {
      const asText = (v) => (v == null || v === '' ? null : typeof v === 'string' ? v : JSON.stringify(v));
      const cents = (v) => (v != null ? Number(v) / 100 : null);
      // Customer details stay out of storage.
      const { customerName, customerRef, ...raw } = ticket;

      ticketRecords.push({
        external_ticket_id: externalId,
        ticket_type: ticket.type || null,
        opened_at: ticket.openedAt || null,
        closed_at: ticket.closedAt || null,
        business_date: saleDate,
        order_number: asText(ticket.orderNumber),
        order_type: asText(ticket.orderTypeName),
        revenue_center: asText(ticket.revenueCenterName),
        table_name: asText(ticket.tableName),
        guest_count: ticket.guestCount != null ? Number(ticket.guestCount) : null,
        opened_by_ref: asText(ticket.openedByEmployeeRef),
        closed_by_ref: asText(ticket.closedByEmployeeRef),
        void_reason: asText(ticket.voidReason),
        total_items: cents(ticket.totalItems),
        total_discounts: cents(ticket.totalDiscounts),
        total_tax: cents(ticket.totalTax),
        total_tips: cents(ticket.totalTips),
        total_grand: cents(ticket.totalGrand),
        raw,
        lines: items.map((li, idx) => ({
          external_line_id:
            li.posRef != null ? String(li.posRef)
            : li.id != null ? String(li.id)
            : `${externalId}:${idx}`,
          item_name: (li.name || '').trim() || null,
          category: li.departmentName || null,
          line_type: li.type || null,
          quantity: Number(li.quantity) || 0,
          unit_price: li.unitPrice != null ? Number(li.unitPrice) / 100 : null,
          item_amount: (Number(li.itemAmount) || 0) / 100,
          discount_amount: (Number(li.discountAmount) || 0) / 100,
          is_non_sales_revenue: !!li.isNonSalesRevenue,
          added_at: li.addedAt || null,
          item_ref: asText(li.itemRef),
          void_reason: asText(li.voidReason),
          modifier_amount: li.modifierAmount != null ? Number(li.modifierAmount) / 100 : null,
          // Typed kitchen requests on the item itself, from the ticket lookup (TKT2-002).
          special_requests: Array.isArray(li.specialRequests) ? li.specialRequests : [],
          // Each modifier under this item (TKT2-004), and each discount on it,
          // including its share of a check discount, which Shift4 spreads across items (TKT2-007).
          modifiers: (li.ticketItemModifiers || []).map((m) => ({
            pos_ref: asText(m.posRef),
            modifier_ref: asText(m.modifierRef),
            name: (m.name || '').trim() || null,
            type: m.type || null,
            quantity: Number(m.quantity) || 0,
            unit_price: m.unitPrice != null ? Number(m.unitPrice) / 100 : null,
            price: m.price != null ? Number(m.price) / 100 : null,
            void_reason: asText(m.voidReason),
            special_requests: Array.isArray(m.specialRequests) ? m.specialRequests : [],
          })),
          discounts: (li.ticketItemDiscounts || []).map((d) => ({
            pos_ref: asText(d.posRef),
            name: (d.name || '').trim() || null,
            amount: (Number(d.amount) || 0) / 100,
          })),
        })),
      });
    } else {
      console.warn('[shift4] ticket without posRef or orderNumber, not saved to pos_tickets');
    }

    // Open checks (walkouts, unpaid tabs) are kept as tickets above but are not sales.
    if (ticket.type === 'open') continue;

    for (const li of items) {
      if (li.isNonSalesRevenue) continue;
      const name = (li.name || '').trim();
      if (!name) continue;

      const qty = Number(li.quantity) || 0;
      const key = `${saleDate}||${hour}||${name.toLowerCase()}`;
      const prev = tally.get(key) || {
        sale_date: saleDate,
        hour_of_day: hour,
        item_name: name,
        category: li.departmentName || null,
        quantity_sold: 0,
        revenue: 0,
        unit_price: li.unitPrice != null ? Number(li.unitPrice) / 100 : null,
        voids: 0,
        comps: 0,
        refunds: 0,
      };

      if (li.type === 'void') {
        prev.voids += Math.round(qty);
      } else {
        // Refund lines arrive with negative quantity and amounts, so adding them
        // nets the dish out of revenue and popularity. refunds keeps the count so
        // ingredients used can add it back (the food was still made).
        prev.quantity_sold += qty;
        prev.revenue += (Number(li.itemAmount) || 0) / 100;
        prev.comps += (Number(li.discountAmount) || 0) / 100;
        if (li.type === 'refund') prev.refunds += Math.round(Math.abs(qty));
      }
      if (prev.category == null && li.departmentName) prev.category = li.departmentName;
      tally.set(key, prev);
    }
  }

  const sales = [...tally.values()].map((r) => ({
    sale_date: r.sale_date,
    item_name: r.item_name,
    category: r.category,
    quantity_sold: Math.round(r.quantity_sold * 100) / 100,
    revenue: Math.round(r.revenue * 100) / 100,
    unit_price: r.unit_price,
    hour_of_day: r.hour_of_day,
    day_of_week: DAY_NAMES[new Date(r.sale_date + 'T12:00:00').getDay()],
    voids: r.voids,
    comps: Math.round(r.comps * 100) / 100,
    refunds: r.refunds,
  }));

  return { sales, tickets: ticketRecords };
}

// Use the same sales and refund aggregation for both live sync and
// timestamp-bounded inventory replay.
export function aggregateShift4TicketSales(tickets, range, timeZone) {
  return buildRecords(tickets, range, timeZone).sales;
}

/**
 * Fetch sales for a Shift4 location (pos_sales-shaped records only).
 * @param {object} connection - { shift4_location_id, shift4_timezone, ... }
 * @param {object} range - { from: 'YYYY-MM-DD', to: 'YYYY-MM-DD' }
 */
async function fetchSales(connection, range) {
  const timeZone = connection.shift4_timezone || DEFAULT_TIME_ZONE;
  const tickets = await pullTickets(connection, range);
  return buildRecords(tickets, range, timeZone).sales;
}

// Same single pull, returning both pos_sales rows and raw tickets for saveTickets.
export function createShift4TicketReader(dependencies = {}) {
  return async function read(connection, range) {
    const timeZone = connection.shift4_timezone || DEFAULT_TIME_ZONE;
    const tickets = await pullTickets(connection, range, dependencies);
    return buildRecords(tickets, range, timeZone);
  };
}

const fetchSalesAndTickets = createShift4TicketReader();

export function createShift4ProjectionReader(dependencies = {}) {
  return async (connection, range, { signal } = {}) => {
    const request = dependencies.request ?? fetch;
    const boundedRequest = (url, init) => request(url, {
      ...init,
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(20000)])
        : AbortSignal.timeout(20000),
    });
    const rows = await pullTickets(connection, range, {
      ...dependencies,
      request: boundedRequest,
      projectionRaw: true,
    });
    return { sales: [], tickets: rows.map(raw => {
      const external = raw.posRef ?? (raw.orderNumber != null && raw.openedAt ? `${raw.orderNumber}:${raw.openedAt}` : null);
      if (external == null) throw new Error('Shift4 projection ticket has no stable reference');
      return { external_ticket_id: String(external), ticket_type: raw.type || null,
        opened_at: raw.openedAt || null, closed_at: raw.closedAt || null, raw };
    }) };
  };
}

const shift4 = {
  id: 'shift4',
  label: 'Shift4 / SkyTab',
  authType: 'oauth2', // OAuth to connect; sales syncs use HMAC
  getAuthUrl,
  exchangeCode,
  refresh,
  listLocations,
  installLocation,
  removeInstallation,
  listInstalledLocations,
  fetchSales,
  fetchSalesAndTickets,
};

export default shift4;