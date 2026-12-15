// One small restaurant for the morning job tests. Activated Mon Dec 7, 2026. Two entrées sold in
// one course with equal shares: salmon (6 oz of salmon) and a burger (8 oz of beef). Tue Dec 8
// had salmon as the pick: 10 salmon and 6 burgers sold.
// Usual 8 and 8, so the pick gained 2 plates and the burger gave up 2.
// Margins: salmon $30 - 6 oz x $1.00 = $24, burger $18 - 8 oz x $0.50 = $14.
// Profit lift = 2 x 24 - 2 x 14 = +$20.00.

export const R = '11111111-1111-4111-8111-111111111111';
const ing = (id, name) => ({ id, name, unit: 'oz', ingredient_unit_conversions: [], ingredient_conversion_default_links: [] });
const SALMON = ing('aaaaaaaa-0000-4000-8000-000000000001', 'Salmon');
const BEEF = ing('aaaaaaaa-0000-4000-8000-000000000002', 'Ground beef');

const menuItem = (id, name, price, part, quantity) => ({
  id, name, price, restaurant_id: R, archived_at: null,
  menu_item_components: [{ id: `${id}-c`, component_ingredients: [{ id: `${id}-ci`, quantity, unit: 'oz', ingredients: part }] }],
});

const invoice = { id: 'inv-1', date: '2026-12-07', delivery_date: '2026-12-07', restaurant_id: R };
const line = (id, ingredient, quantity, unit_cost) => ({
  id, invoice_id: invoice.id, ingredient_id: ingredient.id, quantity, unit: 'oz', unit_cost,
  invoices: invoice, ingredients: ingredient,
});

export const activation = { restaurant_id: R, effective_date: '2026-12-07', allowance_bps: 300,
  allowance_changes: [], time_zone: 'America/New_York', cutoff_minutes: 240 };

export function restaurantTables({ salmonDelivered = 200 } = {}) {
  return {
    restaurants: [{ id: R, name: 'Test Grill', operational_timezone: 'America/New_York',
      freezes_beef: false, freezes_poultry: false, freezes_pork: false, freezes_seafood: false, freezes_bakery: false }],
    invoices: [invoice],
    invoice_items: [line('line-salmon', SALMON, salmonDelivered, 1), line('line-beef', BEEF, 300, 0.5)],
    menu_items: [menuItem('m-salmon', 'Salmon', 30, SALMON, 6), menuItem('m-burger', 'Burger', 18, BEEF, 8)],
    pos_sales: [
      ['2026-12-07', 'Salmon', 8], ['2026-12-07', 'Burger', 8],
      ['2026-12-08', 'Salmon', 10], ['2026-12-08', 'Burger', 6],
      ['2026-12-09', 'Salmon', 7], ['2026-12-09', 'Burger', 7],
      ['2026-12-10', 'Salmon', 8], ['2026-12-10', 'Burger', 8],
    ].map(([sale_date, item_name, quantity_sold], i) => ({ id: `sale-${i}`, restaurant_id: R, sale_date, item_name,
      quantity_sold, refunds: 0, revenue: quantity_sold * (item_name === 'Salmon' ? 30 : 18), pos_system: 'csv',
      upload_session_id: 'upload-1', hour_of_day: 19 })),
    inventory_count_sessions: [],
    waste_confirmations: [],
    pos_usage_settings: [],
    projection_dishes: [{ id: 'd-salmon', menu_item_id: 'm-salmon', restaurant_id: R },
      { id: 'd-burger', menu_item_id: 'm-burger', restaurant_id: R }],
    ai_recommendations: [{ restaurant_id: R, generated_date: '2026-12-08', recommendations: [{ title: 'Salmon' }] }],
    projection_forecast_runs: [
      { id: 'run-dec8', restaurant_id: R, run_date: '2026-12-08', issued_at: '2026-12-08T11:00:00Z' },
      { id: 'run-dec11', restaurant_id: R, run_date: '2026-12-11', issued_at: '2026-12-11T11:00:00Z' },
    ],
    projection_forecast_nights: [
      { restaurant_id: R, run_id: 'run-dec8', target_date: '2026-12-08' },
      ...['2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18']
        .map(target_date => ({ restaurant_id: R, run_id: 'run-dec11', target_date })),
    ],
    value_nights: [],
    value_current: tables => {
      const latest = new Map();
      for (const row of tables.value_nights) {
        if (row.status === 'audit') continue;
        const seen = latest.get(row.business_date);
        if (!seen || seen.revision < row.revision) latest.set(row.business_date, row);
      }
      return [...latest.values()];
    },
    value_shortfalls: [],
    value_shortfall_answers: [],
    value_runs: [],
  };
}

export const rpcs = {
  restaurant_inventory_policy: () => activation,
  value_course_input: ({ p_run, p_date }) => ({
    night: { restaurant_id: R, run_id: p_run, target_date: p_date, availability: 'available', expected: 16,
      trace: { share_status: 'ok', categories: [{ active_dish_count: 2 }] } },
    dishes: [
      { dish_id: 'd-burger', share: 0.5, trace: { status: 'ok', active: true }, category: 'Entrées', course: null, price: 18 },
      { dish_id: 'd-salmon', share: 0.5, trace: { status: 'ok', active: true }, category: 'Entrées', course: null, price: 30 },
    ],
  }),
  value_service_sales: ({ p_date }) => (p_date === '2026-12-08'
    ? { status: 'ready', dishes: [{ dish_id: 'd-salmon', sold: 10, picked: true }, { dish_id: 'd-burger', sold: 6, picked: false }] }
    : { status: 'pending', reason: 'sales_not_complete' }),
  value_service_menu: () => null,
  value_service_prices: () => ({ source: 'csv', dishes: [{ dish_id: 'd-salmon', price: 30 }, { dish_id: 'd-burger', price: 18 }] }),
};