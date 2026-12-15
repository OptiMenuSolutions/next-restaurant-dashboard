import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCalendar, calendarWindow, defaultNight, nightTicket, newlySettled, signedMoney, GREY } from '../lib/valueDashboard.js';
import { toRdTickets, toRunningOut, toRecentUpdates, convert, scoreBar, pickShortfall } from '../lib/rdDashboardAdapters.js';
import { menuItemForecasts } from '../lib/dashboardForecast.js';

test('the calendar shows five Monday-to-Sunday weeks ending with this week', () => {
  // Thursday, Dec 3, 2026 sits in the week ending Sunday, Dec 6.
  assert.deepEqual(calendarWindow('2026-12-03'), { start: '2026-11-02', end: '2026-12-06' });
  assert.deepEqual(calendarWindow('2026-12-03', 1), { start: '2026-09-28', end: '2026-11-01' });
  assert.deepEqual(calendarWindow('2026-12-06'), { start: '2026-11-02', end: '2026-12-06' });
  assert.deepEqual(calendarWindow('2026-12-07'), { start: '2026-11-09', end: '2026-12-13' });
});

const nights = [
  { date: '2026-11-26', status: 'settled', profitLift: 6, wasteRecovered: 2, firstTotal: 9, settledOn: '2026-12-01', settlesOn: '2026-11-30', picks: [{ name: 'Salmon', lift: 10 }], othersLift: -4, wasteRows: [{ name: 'Salmon fillet', value: 2 }], wasteOthers: 0, lotsTotal: 3, lotsDone: 3 },
  { date: '2026-11-28', status: 'settled', profitLift: 70, wasteRecovered: 14, firstTotal: 81, settledOn: '2026-12-03', settlesOn: '2026-12-02', picks: [], othersLift: 0, wasteRows: [], wasteOthers: 0, lotsTotal: 2, lotsDone: 2 },
  { date: '2026-12-02', status: 'open', profitLift: 63, wasteRecovered: 14, firstTotal: 77, settledOn: null, settlesOn: '2026-12-06', picks: [{ name: 'Short rib', lift: 54 }, { name: 'Risotto', lift: 40 }], othersLift: -31, wasteRows: [{ name: 'Beef short rib', value: 6 }], wasteOthers: -3, lotsTotal: 12, lotsDone: 5 },
  { date: '2026-11-30', status: 'pending', reason: 'sales_not_complete', profitLift: null, wasteRecovered: null },
];

test('cells mark today, the future, estimates, waiting nights and nights with no picks', () => {
  const cal = buildCalendar(nights, '2026-12-03');
  const at = (d) => cal.cells.find((c) => c.date === d);
  assert.equal(cal.range, 'Nov 2 – Dec 6');
  assert.equal(at('2026-12-03').kind, 'today');
  assert.equal(at('2026-12-04').kind, 'future');
  assert.equal(at('2026-12-02').est, true);
  assert.equal(at('2026-11-28').est, false);
  assert.equal(at('2026-11-30').pickable, true);
  assert.equal(at('2026-11-30').color, GREY);
  assert.equal(at('2026-11-29').pickable, false);
  assert.equal(at('2026-12-01').label, 'Dec 1');
  assert.equal(defaultNight(cal.cells), '2026-12-02');
});

test('the ticket for an estimate says when it settles and how far along it is', () => {
  const t = nightTicket(nights[2], '2026-12-03');
  assert.equal(t.day, 'Wed, Dec 2');
  assert.equal(t.rel, 'Last night');
  assert.equal(t.total, '+$77');
  assert.equal(t.chip, 'Estimate · final by Sun');
  assert.equal(t.prog, '5 of 12 ingredients used up');
  assert.equal(t.progw, 42);
  assert.deepEqual(t.liftRows.map((r) => [r.name, r.money]), [['Short rib', '+$54'], ['Risotto', '+$40'], ['Everything else', '−$31']]);
  assert.deepEqual(t.wasteRows.map((r) => [r.name, r.money]), [['Beef short rib', '+$6'], ['Everything else', '−$3']]);
});

test('a settled ticket says when it settled and what it was first estimated at', () => {
  const t = nightTicket(nights[0], '2026-12-03');
  assert.equal(t.chip, 'Final');
  assert.equal(t.prog, 'all 3 ingredients used up or expired');
  assert.equal(t.estLine, 'Settled Tue, Dec 1. It was first estimated at +$9.');
});

test('a waiting night explains what it is waiting on', () => {
  const t = nightTicket(nights[3], '2026-12-03');
  assert.equal(t.waiting, true);
  assert.match(t.waitingText, /sales/);
});

test('newly settled lists nights settled in the last three days, newest first', () => {
  const list = newlySettled(nights, '2026-12-03');
  assert.deepEqual(list.map((a) => a.date), ['2026-11-28', '2026-11-26']);
  assert.equal(list[0].final, '+$84');
  assert.equal(list[0].was, '+$81');
  assert.deepEqual(newlySettled(nights, '2026-12-06').map((a) => a.date), []);
});

test('money keeps a real minus sign and drops cents', () => {
  assert.equal(signedMoney(54.4), '+$54');
  assert.equal(signedMoney(-67.2), '−$67');
  assert.equal(signedMoney(0.3), '$0');
  assert.equal(signedMoney(null), '—');
});

const menuItems = [{
  id: 'm1', name: 'Pan-seared salmon', price: 31,
  menu_item_components: [{ component_ingredients: [
    { quantity: 6, unit: 'oz', ingredients: { id: 'i1', name: 'Salmon fillet', last_price: 1, price_approved_at: '2026-01-01' } },
    { quantity: 1, unit: 'oz', ingredients: { id: 'i2', name: 'Butter', last_price: 0.2, price_approved_at: '2026-01-01' } },
  ] }],
}];

test('a ticket adds the plates it takes to use up what is running out', () => {
  const wasteRisk = [{ name: 'Salmon fillet', ingredientId: 'i1', daysLeft: 0, remainingQty: 2, unit: 'lb' }];
  const [t] = toRdTickets({ recs: [{ title: 'Pan-seared salmon' }], wasteRisk, menuItems, forecast: { m1: 11.2 }, today: '2026-12-03' });
  assert.equal(t.label, 'Push tonight');
  assert.equal(t.usual, 11);
  assert.equal(t.weekday, 'Thursday');
  assert.equal(t.extra, 6); // 32 oz over 6 oz a plate
  assert.equal(t.plates, 17);
  assert.deepEqual(t.risk, { name: 'Salmon fillet', label: 'Use today', sub: 'Has to be used tonight', urgent: true });
  assert.equal(t.price, '$31');
  assert.deepEqual(t.recipe.map((r) => [r.name, r.qty, r.risk]), [['Salmon fillet', '6 oz', true], ['Butter', '1 oz', false]]);
});

test('without a forecast or a running-out ingredient the ticket shows no target', () => {
  const [t] = toRdTickets({ recs: [{ title: 'Pan-seared salmon' }], wasteRisk: [], menuItems, forecast: {}, today: '2026-12-03' });
  assert.equal(t.plates, null);
  assert.equal(t.extra, null);
  assert.equal(t.risk, null);
  const [u] = toRdTickets({ recs: [{ title: 'Pan-seared salmon' }], wasteRisk: [], menuItems, forecast: { m1: 9 }, today: '2026-12-03' });
  assert.equal(u.plates, 9);
  assert.equal(u.extra, null);
});

test('the extra plates never more than double a usual night', () => {
  const wasteRisk = [{ name: 'Salmon fillet', ingredientId: 'i1', daysLeft: 1, remainingQty: 30, unit: 'lb' }];
  const [t] = toRdTickets({ recs: [{ title: 'Pan-seared salmon' }], wasteRisk, menuItems, forecast: { m1: 4 }, today: '2026-12-03' });
  assert.equal(t.extra, 4);
  assert.equal(t.risk.sub, 'Use by Friday');
});

test('dashboard picks distinguish a missing baseline from a zero forecast', () => {
  const dish = { projection_dishes: { menu_item_id: 'm1' }, status: 'ok', baseline_method: 'CLEAN ONLY' };
  for (const override of [
    { expected: null }, { expected: '' }, { expected: -1 },
    { expected: 0, status: 'inactive' }, { expected: 0, status: 'closed' },
    { expected: 5, status: 'needs_baseline' },
    { expected: 5, baseline_method: 'OWNER PRIOR' },
    { expected: 5, baseline_method: 'CLEAN PRIOR' },
  ]) {
    assert.deepEqual(menuItemForecasts([{ ...dish, ...override }]), {});
  }

  const input = {
    recs: [{ title: 'Pan-seared salmon', talkingPoint: 'Finished with butter.' }],
    menuItems, wasteRisk: [], today: '2026-12-03',
  };
  const [missing] = toRdTickets(input);
  assert.equal(missing.plates, null);
  assert.equal(missing.extra, null);
  assert.equal(missing.supportingText, 'Finished with butter.');
  assert.equal(missing.recipe[0].name, 'Salmon fillet');

  for (const [expected, label] of [[0, 0], ['0.2', '<1'], [9, 9]]) {
    const forecast = menuItemForecasts([{ ...dish, expected }]);
    const [ticket] = toRdTickets({ ...input, forecast });
    assert.equal(ticket.forecastLabel, label);
    assert.equal(ticket.plates, Math.round(Number(expected)));
  }
});

test('units convert within weight and within volume only', () => {
  assert.equal(convert(1, 'lb', 'oz'), 16);
  assert.equal(convert(16, 'fl oz', 'cup'), 2);
  assert.equal(convert(1, 'lb', 'cup'), null);
});

test('running out groups by ingredient over the next three days', () => {
  const out = toRunningOut({ projectedWaste: null, wasteRisk: [
    { name: 'Salmon fillet', daysLeft: 0, remainingQty: 2, totalValue: 40 },
    { name: 'Salmon fillet', daysLeft: 2, remainingQty: 2, totalValue: 41 },
    { name: 'Asparagus', daysLeft: 3, remainingQty: 1, totalValue: 8 },
    { name: 'Rice', daysLeft: 9, remainingQty: 5, totalValue: 30 },
  ] });
  assert.equal(out.totalText, '$89');
  assert.deepEqual(out.rows.map((r) => [r.name, r.when, r.money]), [['Salmon fillet', 'Today', '$81'], ['Asparagus', 'In 3 days', '$8']]);
  const projected = toRunningOut({ projectedWaste: { upcoming: [{ name: 'Beef short rib', daysLeft: 1, riskValue: 114 }] }, wasteRisk: [] });
  assert.deepEqual(projected.rows.map((r) => [r.when, r.money]), [['Tomorrow', '$114']]);
});

test('recent updates label each kind and count the unread', () => {
  const now = Date.parse('2026-12-03T16:00:00Z');
  const u = toRecentUpdates([
    { id: 1, kind: 'ingredient_price', title: 'Ingredient price changed', created_at: '2026-12-03T14:00:00Z', read_at: null },
    { id: 2, kind: 'mystery', title: 'Something', created_at: '2026-12-02T10:00:00Z', read_at: '2026-12-02T11:00:00Z' },
  ], now);
  assert.equal(u.unread, 1);
  assert.deepEqual(u.list.map((x) => [x.label, x.ago]), [['Price change', '2h ago'], ['Update', 'Yesterday']]);
});

test('the score bar splits the score by bucket and greys out the rest', () => {
  const segs = scoreBar({ buckets: [{ name: 'Margin', score: 40, max: 50 }, { name: 'Adoption', score: 22, max: 30 }, { name: 'Waste', score: 0, max: 0 }] });
  assert.deepEqual(segs.map((s) => s.flex), [40, 22, 38]);
});

test('the pop-up asks about the biggest shortfall from the newest night', () => {
  const pick = pickShortfall([
    { key: 'a', date: '2026-12-01', missing: 50 },
    { key: 'b', date: '2026-12-02', missing: 3 },
    { key: 'c', date: '2026-12-02', missing: 30 },
  ]);
  assert.equal(pick.main.key, 'c');
  assert.deepEqual(pick.others.map((o) => o.key), ['b']);
  assert.equal(pickShortfall([]), null);
});