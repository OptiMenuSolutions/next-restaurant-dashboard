// Waste recovered acceptance fixtures for spec v2.2 (chronological attribution).
// Every expected number below was worked out by hand, with the arithmetic shown, and checked
// against a separate brute-force walk before any engine code was written.
//
// Conventions in every case:
// - Usage is raw (plates x recipe). The engine adds the allowance in force on each date.
// - A lot can be used from its delivery date through its use-by date, and is thrown out at close
//   of its use-by date.
// - Path W runs night N without its picks; path A runs it as it happened. Both start from the stock
//   actually on hand when service started on N. Later completed nights use their own without-picks
//   usage in both paths; nights not yet happened use the projection in both paths.
// - Night value = sum over lots on hand at the start of N of (waste in W - waste in A) x lot cost.

const mon = '2026-12-07';
const tue = '2026-12-08';
const wed = '2026-12-09';
const thu = '2026-12-10';
const fri = '2026-12-11';

const days = (start, values) => values.map((v, i) => {
  const d = new Date(`${start}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + i);
  return [d.toISOString().slice(0, 10), v];
});

export const fixtures = [
  {
    name: 'one lot, three pick nights, no allowance',
    // Romaine, 10 lb at $2, delivered Mon, good through Wed.
    // Actual 3, 3, 2. Without picks 2, 2, 2.
    // Mon: W = 2+2+2 = 6 used, 4 thrown out. A = 3+2+2 = 7, 3 out. (4-3) x 2 = +2.00
    // Tue: W = 3+2+2 = 7, 3 out. A = 3+3+2 = 8, 2 out. (3-2) x 2 = +2.00
    // Wed: W = 3+3+2 = 8, 2 out. A = 3+3+2 = 8, 2 out. 0.00
    // Total +4.00 = (all without: 4 out) - (as it happened: 2 out), x $2
    policy: { effectiveDate: '2026-12-01', bps: 0 },
    through: wed,
    nights: [mon, tue, wed],
    ingredients: [{
      ingredient_id: 'romaine',
      batches: [{ id: 'rom-1', received: mon, use_by: wed, quantity: 10, unit_cost: 2 }],
      usage: [[mon, 3, 2], [tue, 3, 2], [wed, 2, 2]],
    }],
    expected: { [mon]: [2, 'settled'], [tue]: [2, 'settled'], [wed]: [0, 'settled'] },
  },
  {
    name: 'two lots, earliest use-by first, 3% allowance',
    // Tomatoes. Lot A 10 lb at $1.50 delivered Mon, good through Fri.
    // Lot B 6 lb at $2.00 delivered Tue, good through Wed (shorter life, so it is used first).
    // Usage x 1.03: Mon 1 -> 1.03. Tue actual 4 -> 4.12, without 2 -> 2.06. Wed 4 -> 4.12.
    // Thu 3 -> 3.09. Fri 2 -> 2.06. Only Tue had picks.
    // Start of Tue: A 10 - 1.03 = 8.97, B 6.
    // W: Tue 2.06 from B -> 3.94. Wed 4.12: B to 0, A 8.79. B out with 0. Thu A 5.70. Fri A 3.64, out.
    // A: Tue 4.12 from B -> 1.88. Wed 4.12: B to 0, A 6.73. Thu A 3.64. Fri A 1.58, out.
    // (3.64 - 1.58) x 1.50 = +3.09. Lot B adds 0.
    policy: { effectiveDate: mon, bps: 300 },
    through: fri,
    nights: [tue],
    ingredients: [{
      ingredient_id: 'tomato',
      batches: [
        { id: 'tom-A', received: mon, use_by: fri, quantity: 10, unit_cost: 1.5 },
        { id: 'tom-B', received: tue, use_by: wed, quantity: 6, unit_cost: 2 },
      ],
      usage: [[mon, 1], [tue, 4, 2], [wed, 4], [thu, 3], [fri, 2]],
    }],
    expected: { [tue]: [3.09, 'settled'] },
  },
  {
    name: 'walk crosses the activation date: delivery order and 0% before, earliest use-by and 3% after',
    // Same tomatoes, activation Wed. Only Wed had picks: actual 4, without 3.
    // Mon (delivery order, 0%): A 9. Tue: 4 from A (delivery order) -> A 5, B 6.
    // Wed on: earliest use-by first, x 1.03.
    // W: Wed 3.09 from B -> 2.91, B out with 2.91. Thu 3.09 -> A 1.91. Fri 2.06 -> A 0, ran out.
    // A: Wed 4.12 from B -> 1.88, B out with 1.88. Thu A 1.91. Fri A 0.
    // (2.91 - 1.88) x 2.00 = +2.06. If Tue had used earliest use-by first, this would be +1.545.
    policy: { effectiveDate: wed, bps: 300 },
    through: fri,
    nights: [wed],
    ingredients: [{
      ingredient_id: 'tomato',
      batches: [
        { id: 'tom-A', received: mon, use_by: fri, quantity: 10, unit_cost: 1.5 },
        { id: 'tom-B', received: tue, use_by: wed, quantity: 6, unit_cost: 2 },
      ],
      usage: [[mon, 1], [tue, 4], [wed, 4, 3], [thu, 3], [fri, 2]],
    }],
    expected: { [wed]: [2.06, 'settled'] },
  },
  {
    name: 'chronological attribution: later nights run without their own picks',
    // Chicken, one lot of 20 lb at $4, good through Thu. Picks Mon and Wed.
    // Actual 6, 4, 2, 3. Without 4, 4, 9, 3 (Wed's picks pulled chicken dishes down).
    // Mon: W = 4+4+9+3 = 20, nothing out. A = 6+4+9 = 19, Thu wants 3, has 1, ran out, nothing out. 0.00
    //   (Under the boards' original method, later nights used actual sales: +8.00.)
    // Wed: start 20 - 6 - 4 = 10. W = 9 then 1 of Thu's 3, nothing out. A = 2+3, 5 out. (0 - 5) x 4 = -20.00
    // Total -20.00 = (all without: 0 out) - (as it happened: 5 out), x $4
    policy: { effectiveDate: '2026-12-01', bps: 0 },
    through: thu,
    nights: [mon, wed],
    ingredients: [{
      ingredient_id: 'chicken',
      batches: [{ id: 'chk-1', received: mon, use_by: thu, quantity: 20, unit_cost: 4 }],
      usage: [[mon, 6, 4], [tue, 4], [wed, 2, 9], [thu, 3]],
    }],
    expected: { [mon]: [0, 'settled'], [wed]: [-20, 'settled'] },
  },
  {
    name: 'projected on the first morning, weekday repeat past the forecast, settled later',
    // Salmon, 27 lb at $10, delivered Mon 12/7, good through Thu 12/17. Pick night Mon: actual 6, without 4.
    // Tue 5 actual, no picks. Morning Wed 12/9: forecast covers Wed 12/9 to Tue 12/15:
    //   2, 2, 3, 3, 1, 1, 1. Wed 12/16 and Thu 12/17 repeat Wed 12/9 and Thu 12/10: 2, 2. Total ahead 17.
    // W: 27 - 4 - 5 = 18, minus 17 = 1 out. A: 27 - 6 - 5 = 16, runs out. (1 - 0) x 10 = +10.00 projected.
    //   (Stopping the forecast at 12/15 would give +20.00.)
    // Morning Fri 12/18, everything has happened, no more picks: Wed to Thu actual 2, 2, 3, 3, 1, 1, 1, 1, 1 = 15.
    // W: 18 - 15 = 3 out. A: 16 - 15 = 1 out. (3 - 1) x 10 = +20.00 settled.
    policy: { effectiveDate: '2026-12-01', bps: 0 },
    through: tue,
    nights: [mon],
    ingredients: [{
      ingredient_id: 'salmon',
      batches: [{ id: 'sal-1', received: mon, use_by: '2026-12-17', quantity: 27, unit_cost: 10 }],
      usage: [[mon, 6, 4], [tue, 5]],
      projected: days(wed, [2, 2, 3, 3, 1, 1, 1]),
    }],
    expected: { [mon]: [10, 'projected'] },
    later: {
      through: '2026-12-17',
      usage: [[mon, 6, 4], [tue, 5], ...days(wed, [2, 2, 3, 3, 1, 1, 1, 1, 1])],
      expected: { [mon]: [20, 'settled'] },
    },
  },
  {
    name: 'a physical count is the same correction in both paths',
    // Romaine, 10 lb at $2, good through Thu. Pick night Mon: actual 3, without 1.
    // Tue 2. Closing count Tue: 3 lb counted against 10 - 3 - 2 = 5 on record, so the correction is -2.
    // Wed 1, Thu 1.
    // W: 10 - 1 - 2 - 2 - 1 - 1 = 3 out. A: 10 - 3 - 2 - 2 - 1 - 1 = 1 out. (3 - 1) x 2 = +4.00
    // (Setting both paths to the counted 3 lb would wrongly give 0.00.)
    policy: { effectiveDate: '2026-12-01', bps: 0 },
    through: thu,
    nights: [mon],
    ingredients: [{
      ingredient_id: 'romaine',
      batches: [{ id: 'rom-1', received: mon, use_by: thu, quantity: 10, unit_cost: 2 }],
      counts: [{ id: 'count-1', day: tue, timing: 'closing', quantity: 3 }],
      usage: [[mon, 3, 1], [tue, 2], [wed, 1], [thu, 1]],
    }],
    expected: { [mon]: [4, 'settled'] },
  },
  {
    name: 'only lots on hand at the start of the night count',
    // Lettuce lot 1: 6 lb at $1, Mon, good through Tue. Lot 2: 10 lb at $1.20, arrives Tue, good through Fri.
    // Pick night Mon: actual 5, without 2. Then 4, 3, 2, 1.
    // W: lot 1 -> 4, Tue takes all 4 of lot 1, lot 1 out with 0. Lot 2: 10 - 6 = 4 out.
    // A: lot 1 -> 1, Tue takes 1 from lot 1 and 3 from lot 2. Lot 2: 10 - 9 = 1 out.
    // Lot 1: 0 - 0 = 0.00. Lot 2 would be (4 - 1) x 1.20 = +3.60, but it was not on hand Mon. Night 0.00.
    policy: { effectiveDate: '2026-12-01', bps: 0 },
    through: fri,
    nights: [mon],
    ingredients: [{
      ingredient_id: 'lettuce',
      batches: [
        { id: 'let-1', received: mon, use_by: tue, quantity: 6, unit_cost: 1 },
        { id: 'let-2', received: tue, use_by: fri, quantity: 10, unit_cost: 1.2 },
      ],
      usage: [[mon, 5, 2], [tue, 4], [wed, 3], [thu, 2], [fri, 1]],
    }],
    expected: { [mon]: [0, 'settled'] },
  },
];