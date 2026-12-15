// lib/rdDashboardAdapters.js
// Maps the dashboard's existing data (recommendations, menu items, waste,
// notifications) and /api/client/dashboard-extras onto the redesigned
// dashboard's cards. Pure functions so they can be tested without a page.
import { dashboardDishFinancials } from './dashboardFinancials';
import { projectedWasteForSavedTicket } from './ai/recommendationWaste';

export const TAGS = [
  { label: 'Push tonight', color: '#2f8793', line: '#bfe3e8', pill: '#f1f9fa' },
  { label: 'Recommend', color: '#4d7f5c', line: '#cfe3d4', pill: '#f2f8f3' },
  { label: 'Mention', color: '#94712f', line: '#efdfbd', pill: '#fbf7ee' },
];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function weekdayOf(iso) {
  if (!iso) return null;
  const [y, m, d] = iso.split('-').map(Number);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

export const money0 = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('en-US');
export const money2 = (n) => '$' + (Number(n) || 0).toFixed(2);

function qtyText(q, unit) {
  if (q == null || q === '') return '';
  const n = Number(q);
  const shown = Number.isFinite(n) ? (n === 0.5 ? '½' : n === 0.25 ? '¼' : n === 0.75 ? '¾' : String(Math.round(n * 100) / 100)) : String(q);
  return [shown, unit].filter(Boolean).join(' ');
}

const norm = (u) => String(u || '').trim().toLowerCase().replace(/\.$/, '');
const TO_OZ = { oz: 1, lb: 16, lbs: 16, g: 1 / 28.3495, kg: 35.274 };
const TO_FLOZ = { 'fl oz': 1, cup: 8, qt: 32, gal: 128, ml: 1 / 29.5735, l: 33.814 };
// Converts a between weight units or between volume units; null across kinds.
export function convert(qty, from, to) {
  const f = norm(from); const t = norm(to);
  if (f === t) return qty;
  if (TO_OZ[f] && TO_OZ[t]) return (qty * TO_OZ[f]) / TO_OZ[t];
  if (TO_FLOZ[f] && TO_FLOZ[t]) return (qty * TO_FLOZ[f]) / TO_FLOZ[t];
  return null;
}

export function daysLeftLabel(dl) {
  if (dl <= 0) return 'Use today';
  if (dl === 1) return '1 day left';
  return `${dl} days left`;
}
function daysLeftSub(dl, today) {
  if (dl <= 0) return 'Has to be used tonight';
  if (!today) return '';
  const [y, m, d] = today.split('-').map(Number);
  const day = WEEKDAYS[new Date(Date.UTC(y, m - 1, d + dl)).getUTCDay()];
  return `Use by ${day}`;
}

function findItem(menuItems, title) {
  const key = (title || '').replace(/\s*\([^)]*\)\s*$/, '').toLowerCase().trim();
  if (!key) return null;
  return (menuItems || []).find((m) => (m.name || '').toLowerCase().trim() === key)
    || (menuItems || []).find((m) => (m.name || '').toLowerCase().includes(key)) || null;
}

// Tonight's three tickets. `forecast` maps menu item id to tonight's
// expected plates. The target adds the plates it takes to use up the
// ingredient that is running out, when its units allow working that out.
export function toRdTickets({ recs, wasteRisk, menuItems, trust = false, wasteAssessment, forecast = {}, today }) {
  const incomplete = new Set((wasteRisk || []).filter((r) => r.inventoryIncomplete).map((r) => r.ingredientId));
  const legacyRisk = new Map((wasteRisk || [])
    .filter((w) => !w.inventoryIncomplete && Number.isFinite(w.daysLeft) && w.daysLeft <= 7 && Number(w.remainingQty) > 0)
    .sort((a, b) => a.daysLeft - b.daysLeft)
    .reverse()
    .map((w) => [String(w.name || '').toLowerCase().trim(), w]));
  const weekday = weekdayOf(today);

  return (recs || []).slice(0, 3).map((r, i) => {
    const tag = TAGS[i];
    const relaxed = !!r.relaxationStep;
    const projected = relaxed ? [] : projectedWasteForSavedTicket(wasteAssessment, r.wasteInput);
    const byIngredient = new Map();
    for (const b of projected || []) if (!incomplete.has(b.ingredientId) && !byIngredient.has(b.ingredientId)) byIngredient.set(b.ingredientId, b);

    const item = findItem(menuItems, r.title);
    const lines = (item?.menu_item_components || []).flatMap((c) => (c.component_ingredients || []).map((ci) => {
      const name = (ci.ingredients?.name || '').trim();
      const w = projected === null ? legacyRisk.get(name.toLowerCase()) : byIngredient.get(ci.ingredients?.id);
      return { name, qty: Number(ci.quantity), unit: ci.unit || '', qtyText: qtyText(ci.quantity, ci.unit), w };
    })).filter((l) => l.name);
    const risky = lines.filter((l) => l.w).sort((a, b) => a.w.daysLeft - b.w.daysLeft);
    const top = risky[0] || null;

    let risk = null;
    let clear = null;
    if (top) {
      const dl = Math.max(0, Math.round(top.w.daysLeft));
      risk = { name: top.name, label: daysLeftLabel(dl), sub: daysLeftSub(dl, today), urgent: dl <= 0 };
      const excess = projected === null ? Number(top.w.remainingQty) : Number(top.w.quantity);
      const excessUnit = top.w.unit;
      const per = top.qty > 0 ? convert(top.qty, top.unit, excessUnit) : null;
      if (per && excess > 0) clear = Math.ceil(excess / per);
    }

    const usualRaw = item ? forecast[item.id] : undefined;
    const usual = Number.isFinite(usualRaw) && usualRaw >= 0 ? Math.round(usualRaw) : null;
    const extra = clear != null && usual != null ? Math.min(clear, Math.max(1, usual)) : null;

    const fin = item && !relaxed ? dashboardDishFinancials(item, { sample: trust }) : null;
    const aiMargin = r.margin != null && !isNaN(parseFloat(r.margin)) ? parseFloat(r.margin) : null;
    const marginPct = fin?.marginPct ?? (trust ? aiMargin : null);

    return {
      ...tag,
      color: `color-mix(in srgb, ${tag.color}, white var(--rd-ink-lift, 0%))`,
      pill: `var(--rd-panel, ${tag.pill})`,
      title: r.title,
      supportingText: r.description?.trim() || r.talkingPoint?.trim() || '',
      forecastLabel: usual === 0 && usualRaw > 0 ? '<1' : usual,
      usual,
      weekday,
      plates: usual != null ? usual + (extra || 0) : null,
      extra,
      risk,
      riskNames: new Set(risky.map((l) => l.name)),
      margin: marginPct != null ? Math.round(marginPct) + '%' : null,
      perPlate: fin?.contribution != null ? money2(fin.contribution) : null,
      estimated: fin?.estimated === true,
      price: item?.price != null ? money0(item.price) : null,
      recipe: lines.map((l) => ({ name: l.name, qty: l.qtyText, risk: !!l.w })),
      menuItemId: item?.id || null,
    };
  });
}

const DAY_STYLE = [
  { when: 'Today', bar: '#e39a8f', text: '#b5574b' },
  { when: 'Tomorrow', bar: '#e6a88f', text: '#a8603f' },
  { when: 'In 2 days', bar: '#d9b46e', text: '#94712f' },
  { when: 'In 3 days', bar: '#86b394', text: '#4d7f5c' },
];

// Money at risk over the next three days, one row per ingredient, from the
// waste projection when there is one, else from the older estimate.
export function toRunningOut({ projectedWaste, wasteRisk }) {
  const rows = projectedWaste
    ? (projectedWaste.upcoming || []).map(b => [b.name, b.daysLeft, b.riskValue])
    : (wasteRisk || []).filter(w => !w.inventoryIncomplete && Number(w.remainingQty) > 0)
        .map(w => [w.name, w.daysLeft, Number(w.totalValue) > 0 ? w.totalValue : null]);

  const byName = new Map();
  for (const [name, rawDays, rawValue] of rows) {
    const days = Number(rawDays);
    if (rawDays == null || String(rawDays).trim() === '' || !Number.isInteger(days) || days < 0 || days > 3) continue;

    const group = byName.get(name) || { name, days, value: 0, unpriced: false };
    group.days = Math.min(group.days, days);

    const value = Number(rawValue);
    if (rawValue != null && String(rawValue).trim() !== '' && Number.isFinite(value) && value >= 0) {
      group.value += value;
    } else {
      group.unpriced = true;
    }
    byName.set(name, group);
  }

  const list = [...byName.values()].sort((a, b) => a.days - b.days || b.value - a.value)
    .map(g => ({
      ...g,
      ...DAY_STYLE[g.days],
      text: `color-mix(in srgb, ${DAY_STYLE[g.days].text}, white var(--rd-ink-lift, 0%))`,
      money: g.unpriced ? (g.value > 0 ? `≥${money0(Math.floor(g.value))}` : 'Unpriced') : money0(g.value),
    }));
  const partial = list.some(g => g.unpriced);
  const total = list.reduce((sum, g) => sum + g.value, 0);
  const totalText = partial ? `${list.length} ingredient${list.length === 1 ? '' : 's'}` : money0(total);
  return { total, totalText, partial, rows: list };
}

const KIND = {
  ingredient_price: { label: 'Price change', color: '#cf6f62', bg: '#fbe9e6', link: 'View the ingredient →' },
  low_margin: { label: 'Below target', color: '#cf6f62', bg: '#fbe9e6', link: 'View dish costs →' },
  invoice_ready: { label: 'Invoice to review', color: '#2f8793', bg: '#e8f5f7', link: 'Review the invoice →' },
  invoice_review: { label: 'Invoice to review', color: '#2f8793', bg: '#e8f5f7', link: 'Review the invoice →' },
  slow_seller: { label: 'Slow seller', color: '#94712f', bg: '#faf2e2', link: 'View sales trend →' },
  needs_matching: { label: 'Needs matching', color: '#4a5557', bg: '#eef1f1', link: 'Match items →' },
  billing_attention: { label: 'Billing', color: '#cf6f62', bg: '#fbe9e6', link: 'Open billing →' },
  billing_recovered: { label: 'Billing', color: '#3f7a52', bg: '#eaf3ec', link: 'Open billing →' },
};
const GENERIC = { label: 'Update', color: '#4a5557', bg: '#eef1f1', link: 'Open →' };

export function agoText(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const mins = Math.max(0, Math.round((now - t) / 60000));
  if (mins < 60) return mins <= 1 ? 'Just now' : `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  if (days === 1) return 'Yesterday';
  if (days < 7) return new Date(t).toLocaleDateString('en-US', { weekday: 'short' });
  return new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function toRecentUpdates(items, now = Date.now()) {
  const list = (items || []).map((n) => {
    const k = KIND[n.kind] || GENERIC;
    return {
      id: n.id,
      label: k.label,
      color: `color-mix(in srgb, ${k.color}, white var(--rd-ink-lift, 0%))`,
      bg: `var(--rd-panel, ${k.bg})`,
      link: k.link,
      title: n.title,
      body: n.body || '',
      href: n.href || '/client/notifications',
      ago: agoText(n.created_at, now),
      unread: !n.read_at,
    };
  });
  return { list, unread: list.filter((u) => u.unread).length };
}

export function tapTime(iso, tz) {
  if (!iso) return '—';
  try { return 'last tap ' + new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz || undefined }); } catch { return '—'; }
}

// OptiScore bar: each bucket's share of the score, then what is left out of 100.
export function scoreBar(optiScore) {
  const buckets = (optiScore?.buckets || []).filter((b) => b.max > 0);
  const colors = ['#2f8793', '#5ab3bf', '#9fd3db'];
  const segs = buckets.map((b, i) => ({ name: b.name, flex: Math.max(0, Math.round(b.score)), color: colors[i % 3] }));
  const used = segs.reduce((s, x) => s + x.flex, 0);
  segs.push({ name: 'rest', flex: Math.max(0, 100 - used), color: '#e1e7e8' });
  return segs.filter((s) => s.flex > 0);
}

// The shortfall the pop-up asks about: the biggest one from the newest night.
export function pickShortfall(shortfalls) {
  if (!shortfalls?.length) return null;
  const newest = shortfalls.map((s) => s.date).sort().at(-1);
  const night = shortfalls.filter((s) => s.date === newest).sort((a, b) => b.missing - a.missing);
  return { main: night[0], others: night.slice(1) };
}