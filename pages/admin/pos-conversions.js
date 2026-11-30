import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import AdminShell, { PageHead } from '../../components/admin/AdminShell';
import InventoryConversionEdit from '../../components/admin/InventoryConversionEdit';
import { useAdminFetch } from '../../lib/admin/useAdminFetch';
import useIsPhone from '../../lib/admin/useIsPhone';

const SOURCES = {
  missing: ['Missing', 'var(--accent-tint)', 'var(--accent-deep)'],
  ai: ['AI estimate', 'var(--amber-tint)', 'var(--amber)'],
  shared: ['Curated shared default', 'var(--green-tint)', 'var(--green)'],
  saved_estimate: ['Saved estimate', 'var(--amber-tint)', 'var(--amber)'],
  density: ['Typical density', 'var(--amber-tint)', 'var(--amber)'],
  package_label: ['Package label', 'var(--green-tint)', 'var(--green)'],
  reviewed_estimate: ['Reviewed estimate', 'var(--green-tint)', 'var(--green)'],
  confirmed: ['You confirmed', 'var(--green-tint)', 'var(--green)'],
};

const GROUPS = [
  {
    key: 'missing',
    title: 'Needs a number',
    note: 'These dishes wait in Needs review until you fill it in.',
    dot: 'var(--accent)',
    sources: ['missing'],
  },
  {
    key: 'estimate',
    title: 'Estimates',
    note: 'Review the evidence before confirming an AI estimate for inventory.',
    dot: 'var(--amber)',
    sources: ['ai', 'saved_estimate', 'density'],
  },
  {
    key: 'confirmed',
    title: 'Confirmed and shared defaults',
    note: 'Curated defaults, package labels, measurements, and estimates reviewed by an admin.',
    dot: 'var(--green)',
    sources: ['package_label', 'confirmed', 'reviewed_estimate', 'shared'],
  },
];

const ESTIMATES = ['ai', 'saved_estimate', 'density'];
const formatPrice = value => new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', maximumFractionDigits: 4,
}).format(value);
const hasInventoryIssue = row => row.inventory_issue_counts?.dishes > 0 || row.inventory_issue_counts?.invoiceLines > 0;

export default function PosConversions() {
  const { adminFetch } = useAdminFetch();
  const router = useRouter();
  const isPhone = useIsPhone();

  const restaurantId = typeof router.query.restaurant === 'string'
    ? router.query.restaurant
    : '';
  const focus = typeof router.query.ingredient === 'string'
    ? router.query.ingredient
    : '';

  const [restaurants, setRestaurants] = useState([]);
  const [rows, setRows] = useState(null);
  const [unlinked, setUnlinked] = useState(null);
  const [ingredients, setIngredients] = useState([]);
  const [edit, setEdit] = useState(null);
  const [values, setValues] = useState({});
  const [sources, setSources] = useState({});
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');

  async function request(url, body) {
    const response = await adminFetch(
      url,
      body ? { method: 'POST', body: JSON.stringify(body) } : {}
    );
    const json = await response.json();

    if (!response.ok) throw new Error(json.error || 'Request failed');

    return json;
  }

  useEffect(() => {
    let live = true;

    request('/api/admin/pos-conversions')
      .then((json) => { if (live) setRestaurants(json.restaurants); })
      .catch((error) => { if (live) setMessage(error.message); });

    return () => { live = false; };
  }, [adminFetch]);

  useEffect(() => {
    let live = true;

    setRows(null);
    setIngredients([]);
    setEdit(null);
    setValues({});
    setSources({});
    setMessage('');

    if (restaurantId) {
      request(`/api/admin/pos-conversions?restaurantId=${restaurantId}`)
        .then((json) => {
          if (live) {
            setRows(json.rows);
            setIngredients(json.ingredients);
          }
        })
        .catch((error) => { if (live) setMessage(error.message); });
    }

    return () => { live = false; };
  }, [restaurantId, adminFetch]);

  useEffect(() => {
    let live = true;
    setUnlinked(null);
    if (restaurantId) {
      request(`/api/admin/pos-conversions?restaurantId=${restaurantId}&view=unlinked`)
        .then(({ lines }) => { if (live) setUnlinked({ restaurantId, lines }); })
        .catch((error) => { if (live) setUnlinked({ restaurantId, error: error.message }); });
    }
    return () => { live = false; };
  }, [restaurantId, adminFetch]);

  useEffect(() => {
    if (!rows || !focus) return;

    const element = document.getElementById(`conv-${focus}`);

    if (element) {
      element.scrollIntoView({ block: 'center' });
      element.querySelector('input')?.focus();
    }
  }, [rows, focus]);

  const keyOf = (row) => `${row.ingredient_id}:${row.from}`;

  async function save(row, { basis, evidence }) {
    const key = keyOf(row);
    const factor = Number(values[key] ?? row.factor);

    setBusy(key);
    setMessage('');

    try {
      await request('/api/admin/pos-conversions', {
        restaurantId,
        ingredientId: row.ingredient_id,
        fromUnit: row.from,
        toUnit: row.to,
        factor,
        basis,
        evidence,
      });
      const json = await request(
        `/api/admin/pos-conversions?restaurantId=${restaurantId}`
      );

      setRows(json.rows);
      setValues((old) => {
        const next = { ...old };
        delete next[key];
        return next;
      });
      setSources(old => {
        const next = { ...old };
        delete next[key];
        return next;
      });
      setMessage(`Saved ${row.name}. Use Rebuild now to check which issues clear.`);
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy('');
    }
  }

  async function rebuildNow() {
    setBusy('rebuild');
    setMessage('');
    try {
      const result = await request('/api/admin/pos-conversions', { action: 'rebuild', restaurantId });
      const { rows: refreshed } = await request(`/api/admin/pos-conversions?restaurantId=${restaurantId}`);
      setRows(refreshed);
      const remaining = refreshed.filter(hasInventoryIssue).length;
      setMessage(result.rebuilt
        ? `Inventory rebuilt. ${remaining} conversion groups remain open.`
        : result.reason);
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy('');
    }
  }

  function renderRow(row) {
    const key = keyOf(row);
    const value = values[key] ?? (row.factor ?? '');
    const edited = values[key] !== undefined &&
      String(values[key]) !== String(row.factor ?? '');
    const [label, bg, fg] = SOURCES[row.source];
    const estimate = ESTIMATES.includes(row.source);
    const showButton = hasInventoryIssue(row) || row.source === 'missing' || estimate || edited;
    const reviewableEstimate = row.source === 'ai' || row.source === 'saved_estimate';
    const { basis = reviewableEstimate ? 'reviewed_estimate' : '', evidence = '' } = sources[key] ?? {};
    const saveLabel = basis === 'reviewed_estimate'
      ? (edited ? 'Edit and confirm' : 'Confirm')
      : 'Save confirmed factor';
    const changeSource = patch => setSources(old => ({ ...old, [key]: { ...old[key], ...patch } }));
    const { dishes = 0, invoiceLines = 0 } = row.inventory_issue_counts ?? {};
    const used = [
      row.waiting ? `${row.waiting} waiting` : '',
      row.dishes.join(', ') +
        (row.dish_count > row.dishes.length
          ? ` +${row.dish_count - row.dishes.length} more`
          : ''),
    ].filter(Boolean).join(' · ');

    return (
      <div
        key={key}
        id={`conv-${row.ingredient_id}`}
        className="pc-row"
        data-focus={focus === row.ingredient_id ? '' : undefined}
      >
        <div className="pc-name">
          <strong>{row.name}</strong>
          <button className="om-btn" type="button" disabled={Boolean(busy) || Boolean(edit)}
            onClick={() => setEdit({ ingredientId: row.ingredient_id, name: row.name })}>
            Change tracking unit
          </button>
          {used && <span>{used}</span>}
          {row.note && <span className="pc-note">{row.note}</span>}
          {hasInventoryIssue(row) && <span>Open · {dishes} dishes · {invoiceLines} invoice lines</span>}
          {(row.invoice_lines ?? []).map(line => {
            const purchase = line.purchase_quantity != null && line.purchase_unit;
            const quantity = purchase ? line.purchase_quantity : line.quantity;
            const unit = purchase ? line.purchase_unit : line.unit;
            const purchasePrice = purchase && line.purchase_unit_price != null;
            const price = purchasePrice ? line.purchase_unit_price : line.unit_cost;
            const priceUnit = purchasePrice ? line.purchase_unit : line.unit;
            return (
              <span className="pc-note" key={line.id}>
                {line.item_name} · {quantity ?? 'Quantity unavailable'} {unit || ''}
                {price != null && ` · ${formatPrice(price)} per ${priceUnit || 'unit'}`}
                {line.package_description && ` · ${line.package_description}`}
                {!line.package_description && line.package_quantity != null &&
                  ` · Package ${line.package_quantity} ${line.package_unit || ''}`}
                {line.package_validation_status && ` · ${line.package_validation_status.replaceAll('_', ' ')}`}
                {' '}
                <button className="om-btn" type="button" disabled={Boolean(busy) || Boolean(edit)}
                  onClick={() => setEdit({ ingredientId: row.ingredient_id, invoiceLine: line.id, name: line.item_name })}>
                  Re-link
                </button>
              </span>
            );
          })}
          {row.suggestion && (
            <details open>
              <summary>AI estimate · 1 {row.suggestion.from} = {row.suggestion.factor} {row.suggestion.to}</summary>
              <p>{row.suggestion.definition}</p>
              <p>{row.suggestion.assumptions}</p>
              {row.suggestion.evidence && (
                <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                  {JSON.stringify(row.suggestion.evidence, null, 2)}
                </pre>
              )}
            </details>
          )}
        </div>
        <span className="pc-qty">1 <em>{row.from}</em></span>
        <span className="pc-eq" aria-hidden="true">=</span>
        <span className="pc-inv">
          <input
            className="om-field"
            type="number"
            min="0"
            step="any"
            inputMode="decimal"
            placeholder="?"
            aria-label={`${row.name}: ${row.to} in one ${row.from}`}
            value={value}
            disabled={Boolean(busy)}
            data-missing={row.source === 'missing' ? '' : undefined}
            onChange={(event) => setValues({ ...values, [key]: event.target.value })}
          />
          <span>{row.to}</span>
        </span>
        <span>
          <span className="pc-chip" style={{ background: bg, color: fg }}>{label}</span>
        </span>
        <span>
          {showButton && (
            <button
              type="button"
              className="om-pri pc-btn"
              disabled={Boolean(busy) || !(Number(value) > 0) || !basis || !evidence.trim()}
              onClick={() => save(row, { basis, evidence })}
            >
              {busy === key ? 'Saving…' : saveLabel}
            </button>
          )}
        </span>
        {showButton && (
          <div className="pc-evidence">
            <select aria-label={`Basis for ${row.name}`} className="om-field" value={basis}
              disabled={Boolean(busy)} onChange={event => changeSource({ basis: event.target.value })}>
              <option value="">Choose basis</option>
              {reviewableEstimate && <option value="reviewed_estimate">Reviewed estimate</option>}
              <option value="package_label">Package label</option>
              <option value="measured">Measurement</option>
            </select>
            <input aria-label={`Evidence for ${row.name}`} className="om-field"
              placeholder={basis === 'reviewed_estimate'
                ? 'Describe the evidence you checked for the estimate'
                : 'Enter the label, invoice, or measurement you checked'}
              value={evidence} disabled={Boolean(busy)}
              onChange={event => changeSource({ evidence: event.target.value })} />
          </div>
        )}
      </div>
    );
  }

  const shown = (rows || []).filter((row) =>
    row.name.toLowerCase().includes(search.trim().toLowerCase())
  );

  return (
    <AdminShell section="Platform" sub="Conversions" title="Conversions">
      <style jsx global>{`
        .om-app .pc-section { background: var(--shell); border: 1px solid var(--line); border-radius: 16px; overflow: hidden; }
        .om-app .pc-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 16px 20px; background: var(--panel); }
        .om-app .pc-head h2 { margin: 0; font-size: 15px; font-weight: 800; }
        .om-app .pc-head span:last-child { font-size: 12.5px; color: var(--muted); }
        .om-app .pc-dot { width: 10px; height: 10px; border-radius: 50%; }
        .om-app .pc-row, .om-app .pc-cols { display: grid; grid-template-columns: minmax(0, 1.5fr) 140px 24px 200px 140px 150px; gap: 16px; align-items: center; padding: 14px 20px; border-top: 1px solid var(--line-soft); }
        .om-app .pc-cols { padding-top: 9px; padding-bottom: 9px; font-family: 'IBM Plex Mono', monospace; font-size: 10.5px; letter-spacing: 0.1em; color: var(--muted); }
        .om-app .pc-row[data-focus] { background: var(--accent-tint); }
        .om-app .pc-name { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
        .om-app .pc-name strong { font-size: 14.5px; }
        .om-app .pc-name span { font-size: 12.5px; color: var(--muted); overflow-wrap: anywhere; }
        .om-app .pc-note { font-style: italic; }
        .om-app .pc-evidence { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 8px; }
        .om-app .pc-evidence input { flex: 1; min-width: min(100%, 220px); }
        .om-app .pc-qty { display: flex; align-items: center; gap: 8px; min-height: 40px; padding: 0 12px; border-radius: 10px; background: var(--panel); font: 600 14px 'IBM Plex Mono', monospace; }
        .om-app .pc-qty em { font-style: normal; font-weight: 500; color: var(--muted); }
        .om-app .pc-eq { font: 700 16px 'IBM Plex Mono', monospace; color: var(--muted); text-align: center; }
        .om-app .pc-inv { display: flex; align-items: center; gap: 8px; }
        .om-app .pc-inv input { width: 84px; min-height: 40px; border-radius: 10px; padding: 0 10px; text-align: right; font-family: 'IBM Plex Mono', monospace; }
        .om-app .pc-inv input[data-missing] { border: 2px solid var(--accent); }
        .om-app .pc-inv > span { font: 600 14px 'IBM Plex Mono', monospace; }
        .om-app .pc-chip { display: inline-block; font-size: 11.5px; font-weight: 800; padding: 4px 10px; border-radius: 10px; white-space: nowrap; }
        .om-app .pc-btn { width: 100%; min-height: 40px; justify-content: center; border-radius: 20px; }
        .om-app .om-btn.pc-btn { border-color: var(--accent); color: var(--accent-deep); }
        @media (max-width: 820px) {
          .om-app .pc-cols { display: none; }
          .om-app .pc-row { grid-template-columns: auto 16px minmax(0, 1fr); gap: 10px 12px; }
          .om-app .pc-name { grid-column: 1 / -1; }
          .om-app .pc-row > span:nth-last-child(2), .om-app .pc-row > span:last-child { grid-column: 1 / -1; }
        }
      `}</style>

      <div style={{ display: 'flex', flexDirection: 'column', gap: isPhone ? 14 : 20 }}>
        <PageHead
          kicker="PLATFORM"
          title="Conversions"
          sub={isPhone ? undefined : 'Where a recipe unit does not match how you buy and count it. Confirm a factor and rebuild inventory.'}
        >
          <select
            aria-label="Restaurant"
            className="om-field"
            value={restaurantId}
            disabled={Boolean(busy) || Boolean(edit)}
            style={{ width: isPhone ? '100%' : 240, minHeight: 38, borderRadius: 20 }}
            onChange={(event) => router.replace(
              { pathname: router.pathname, query: event.target.value ? { restaurant: event.target.value } : {} },
              undefined,
              { shallow: true }
            )}
          >
            <option value="">Choose restaurant</option>
            {restaurants.map((restaurant) => (
              <option key={restaurant.id} value={restaurant.id}>
                {restaurant.name || 'Unnamed restaurant'}
              </option>
            ))}
          </select>
          <input
            className="om-field"
            placeholder="Search ingredients"
            aria-label="Search ingredients"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            style={{ width: isPhone ? '100%' : 220, borderRadius: 20 }}
          />
          {restaurantId && (
            <button type="button" className="om-btn" disabled={Boolean(busy) || Boolean(edit)} onClick={rebuildNow}>
              {busy === 'rebuild' ? 'Rebuilding…' : 'Rebuild now'}
            </button>
          )}
        </PageHead>

        {edit && (
          <InventoryConversionEdit
            edit={edit} restaurantId={restaurantId} ingredients={ingredients} request={request}
            onClose={() => setEdit(null)}
            onSaved={async ({ warnings }) => {
              setEdit(null);
              setMessage(['Inventory edit saved.', ...warnings].join(' '));
              try {
                const json = await request(`/api/admin/pos-conversions?restaurantId=${restaurantId}`);
                setRows(json.rows);
                setIngredients(json.ingredients);
              } catch (error) {
                setMessage(`Inventory edit saved. Refresh failed: ${error.message}`);
              }
            }}
          />
        )}

        {restaurantId && (
          <section className="om-card" aria-label="Unlinked invoice lines" style={{ padding: 16, marginBottom: 16 }}>
            <strong>Unlinked invoice lines{unlinked?.restaurantId === restaurantId &&
              unlinked.lines && ` · ${unlinked.lines.length}`}</strong>
            {unlinked?.restaurantId !== restaurantId ? <p>Loading…</p> : unlinked.error ? (
              <p role="alert">{unlinked.error}</p>
            ) : unlinked.lines.length ? (
              <ul>
                {unlinked.lines.map(line => (
                  <li key={line.id}>
                    <Link href={{
                      pathname: '/admin/invoice-review',
                      query: { restaurantId, invoiceId: line.invoice_id },
                    }}>
                      {line.item_name}
                    </Link>
                    {' · '}{[line.quantity, line.unit].filter(value => value != null).join(' ')}
                    {' · '}{[line.invoices.date, line.invoices.supplier, line.invoices.number].filter(Boolean).join(' · ')}
                  </li>
                ))}
              </ul>
            ) : <p>None for this restaurant.</p>}
          </section>
        )}

        {message && <p role="status" style={{ margin: 0, fontSize: 13 }}>{message}</p>}

        {!restaurantId && (
          <p style={{ margin: 0, color: 'var(--muted)', fontSize: 13.5 }}>
            Choose a restaurant to see its conversions.
          </p>
        )}

        {restaurantId && !rows && !message && (
          <p style={{ margin: 0, color: 'var(--muted)', fontSize: 13.5 }}>Loading…</p>
        )}

        {rows && !rows.length && (
          <p style={{ margin: 0, color: 'var(--muted)', fontSize: 13.5 }}>
            Every recipe unit already matches its inventory unit.
          </p>
        )}

        {rows && [{ key: 'open', title: 'Open inventory issues', dot: 'var(--accent)' }, ...GROUPS].map((group) => {
          const list = shown.filter(row => group.key === 'open'
            ? hasInventoryIssue(row)
            : !hasInventoryIssue(row) && group.sources.includes(row.source));

          if (!list.length) return null;

          return (
            <section key={group.key} className="pc-section">
              <div className="pc-head">
                <span className="pc-dot" style={{ background: group.dot }} />
                <h2>{group.title}</h2>
                <span>{group.note}</span>
              </div>
              <div className="pc-cols" aria-hidden="true">
                <span>INGREDIENT</span>
                <span>ON RECIPE</span>
                <span />
                <span>IN INVENTORY</span>
                <span>SOURCE</span>
                <span />
              </div>
              {list.map(renderRow)}
            </section>
          );
        })}
      </div>
    </AdminShell>
  );
}