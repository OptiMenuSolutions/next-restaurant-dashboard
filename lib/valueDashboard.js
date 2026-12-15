// lib/valueDashboard.js
// Turns scored nights (from /api/client/dashboard-extras) into what the
// "What the picks earned" card shows: a five-week calendar, the ticket for
// the picked night and its two breakdowns. Pure functions, no I/O.
import { shiftProjectionDate } from './projections/businessTime';

export const GREEN = '#3f7a52';
export const RED = '#a94d41';
export const GREY = '#a9b2b4';
const MUTED = '#5d6769';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOWS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const parts = (iso) => iso.split('-').map(Number);
const dow = (iso) => { const [y, m, d] = parts(iso); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); };
export const shortDay = (iso) => { const [, m, d] = parts(iso); return `${DOWS[dow(iso)]}, ${MONTHS[m - 1]} ${d}`; };
const monthDay = (iso) => { const [, m, d] = parts(iso); return `${MONTHS[m - 1]} ${d}`; };
const daysBetween = (a, b) => {
  const [ay, am, ad] = parts(a); const [by, bm, bd] = parts(b);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86400000);
};

// Whole dollars with a sign: +$54, −$67 (a real minus), $0.
export function signedMoney(n) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  const r = Math.round(Number(n));
  if (r === 0) return '$0';
  return (r > 0 ? '+$' : '−$') + Math.abs(r).toLocaleString('en-US');
}
export function moneyColor(n) {
  const rounded = Math.round(Number(n) || 0);
  if (rounded > 0) return `var(--rd-green-ink, ${GREEN})`;
  if (rounded < 0) return `var(--rd-red, ${RED})`;
  return `var(--rd-muted, ${MUTED})`;
}

// The five Monday-to-Sunday weeks ending with the week `page` steps back
// from the one holding today (page 0 = this week at the bottom).
export function calendarWindow(today, page = 0) {
  const toSunday = (7 - dow(today)) % 7;
  const end = shiftProjectionDate(today, toSunday - 35 * page);
  const start = shiftProjectionDate(end, -34);
  return { start, end };
}

function mix(a, b, t) {
  const h = (s) => [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16));
  const [x, y] = [h(a), h(b)];
  return '#' + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('');
}

const scored = (n) => n && (n.status === 'open' || n.status === 'settled');
const totalOf = (n) => (Number(n.profitLift) || 0) + (Number(n.wasteRecovered) || 0);

// Deeper green the more a night earned (deeper red the more it lost), scaled
// to the biggest night in view so one great night does not wash out the rest.
export function nightColor(total, biggest) {
  const t = biggest > 0 ? Math.min(1, Math.abs(total) / biggest) : 0;
  let shade;
  if (Math.round(total) > 0) shade = mix('#9cc9a8', '#2f6b42', t);
  else if (Math.round(total) < 0) shade = mix('#e3a59b', RED, t);
  else return `var(--rd-muted, ${MUTED})`;
  return `color-mix(in srgb, ${shade}, white var(--rd-ink-lift, 0%))`;
}

export function buildCalendar(nights, today, page = 0) {
  const byDate = new Map((nights || []).map((n) => [n.date, n]));
  const { start, end } = calendarWindow(today, page);
  const inView = [];
  for (let i = 0; i < 35; i += 1) inView.push(shiftProjectionDate(start, i));
  const biggest = Math.max(0, ...inView.map((d) => byDate.get(d)).filter(scored).map((n) => Math.abs(totalOf(n))));
  const cells = inView.map((date, i) => {
    const n = byDate.get(date);
    const [, , day] = parts(date);
    const label = day === 1 || i === 0 && page > 0 ? monthDay(date) : String(day);
    const weekend = i % 7 >= 5;
    if (date === today) return { date, label, weekend, kind: 'today', pickable: false };
    if (date > today) return { date, label, weekend, kind: 'future', pickable: false };
    if (scored(n)) {
      const total = totalOf(n);
      return { date, label, weekend, kind: 'past', pickable: true, color: nightColor(total, biggest), weight: 800, est: n.status === 'open' };
    }
    if (n && n.status === 'pending') return { date, label, weekend, kind: 'past', pickable: true, color: GREY, weight: 700, est: true };
    return { date, label, weekend, kind: 'past', pickable: false, color: GREY, weight: 600, est: false };
  });
  return { start, end, range: `${monthDay(start)} – ${monthDay(end)}`, cells };
}

// The night the card opens on: the newest scored or waiting night in view.
export function defaultNight(cells) {
  const pick = [...cells].reverse().find((c) => c.pickable);
  return pick ? pick.date : null;
}

export function relLabel(date, today) {
  const ago = daysBetween(date, today);
  if (ago === 1) return 'Last night';
  if (ago > 1 && ago < 7) return `${ago} nights ago`;
  return '';
}

const REASONS = {
  sales_not_complete: 'Waiting for that night’s sales to come in.',
  forecast_unavailable: 'There was no forecast for that night.',
  forecast_said_closed: 'The forecast had you closed, but sales came in. We’re checking it.',
  margin_unavailable: 'A dish sold that night has no recipe cost yet.',
  missing_invoice: 'Waiting on an answer about an ingredient used more than on record.',
};
export const waitingText = (reason) => REASONS[reason] || 'Still being worked out. Check back tomorrow.';

export function nightTicket(n, today) {
  if (!n) return null;
  const day = shortDay(n.date);
  const rel = relLabel(n.date, today);
  if (!scored(n)) {
    return { date: n.date, day, rel, waiting: true, waitingText: waitingText(n.reason), lift: signedMoney(n.profitLift), liftc: moneyColor(n.profitLift) };
  }
  const est = n.status === 'open';
  const total = totalOf(n);
  const finalBy = n.settlesOn ? shortDay(n.settlesOn) : '';
  const lotsTotal = Number(n.lotsTotal) || 0;
  const lotsDone = Math.min(lotsTotal, Number(n.lotsDone) || 0);
  const noun = lotsTotal === 1 ? 'ingredient' : 'ingredients';
  let prog;
  if (!lotsTotal) prog = 'nothing perishable on hand that night';
  else if (!est) prog = `all ${lotsTotal} ${noun} used up or expired`;
  else prog = `${lotsDone} of ${lotsTotal} ${noun} used up`;
  const row = (name, value, strong) => ({ name, money: signedMoney(value), mc: moneyColor(value), strong });
  const liftRows = [
    ...(n.picks || []).map((p, i) => ({ ...row(p.name, p.lift, true), dot: PICK_DOTS[i % PICK_DOTS.length] })),
  ];
  if ((n.picks || []).length || n.othersLift) liftRows.push({ ...row('Everything else', n.othersLift || 0, false), dot: null });
  const wasteRows = (n.wasteRows || []).map((w) => ({ ...row(w.name, w.value, true), sub: w.sub || '' }));
  if (n.wasteOthers) wasteRows.push({ ...row('Everything else', n.wasteOthers, false), sub: 'every other ingredient on hand, ups and downs netted' });
  return {
    date: n.date, day, rel, waiting: false, est,
    total: signedMoney(total), totalc: moneyColor(total),
    lift: signedMoney(n.profitLift), liftc: moneyColor(n.profitLift),
    waste: signedMoney(n.wasteRecovered), wastec: moneyColor(n.wasteRecovered),
    chip: est ? `Estimate · final by ${finalBy.split(',')[0]}` : 'Final',
    wSub: est ? `estimate · final by ${finalBy.split(',')[0]}` : 'final',
    finalShort: est ? `final by ${finalBy.split(',')[0]}` : 'final',
    estLine: est
      ? `The waste half settles once everything on hand that night is used up or expired, by ${finalBy}.`
      : (n.settledOn ? `Settled ${shortDay(n.settledOn)}.` + (n.firstTotal != null && Math.round(n.firstTotal) !== Math.round(total) ? ` It was first estimated at ${signedMoney(n.firstTotal)}.` : '') : ''),
    prog, progw: lotsTotal ? Math.round((est ? lotsDone / lotsTotal : 1) * 100) : 100,
    liftRows, wasteRows,
  };
}

// Same order and colors as the ticket tags: Push, Recommend, Mention.
export const PICK_DOTS = ['#2f8793', '#4d7f5c', '#94712f'];

// Nights that settled in the last three days, newest first, for the banner.
export function newlySettled(nights, today) {
  return (nights || [])
    .filter((n) => n.status === 'settled' && n.settledOn && daysBetween(n.settledOn, today) <= 2 && daysBetween(n.settledOn, today) >= 0)
    .sort((a, b) => b.settledOn.localeCompare(a.settledOn) || b.date.localeCompare(a.date))
    .map((n) => ({ date: n.date, day: shortDay(n.date), final: signedMoney(totalOf(n)), was: n.firstTotal != null ? signedMoney(n.firstTotal) : null }));
}