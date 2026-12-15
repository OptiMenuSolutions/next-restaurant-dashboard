// Which forecast dishes could actually be ordered on a service date, and their prices that night.
// serviceMenu is the value_service_menu result: the service window, every menu and POS catalog
// state in force at opening or changed during service, and each projection dish's menu item.

const number = value => value === null || value === undefined || value === '' ? null : Number(value);

function availableAt(menuItemId, state) {
  if (!menuItemId) return { available: true, menu: null, pos: [] };
  const menu = state.menu_items.get(menuItemId) ?? null;
  const linked = [...state.pos_menu_items.values()].filter(row => row?.menu_item_id === menuItemId);
  const active = linked.filter(row => row.is_active !== false && row.removed_at == null);
  const onMenu = menu !== null && menu.archived_at == null;
  // A menu item with no POS catalog rows is judged by the menu alone.
  return { available: onMenu && (linked.length === 0 || active.length > 0), menu, pos: active };
}

function catalogPrice(rows) {
  const prices = [...new Set(rows.map(row => number(row.price)).filter(Number.isFinite))];
  return prices.length === 1 ? prices[0] : null;
}

// sold maps dish ID to plates sold that night. A dish that sold is always kept, whatever the catalog said.
export function serviceMenuFacts(serviceMenu, sold = new Map()) {
  if (!serviceMenu) return { status: 'pending', reason: 'service_menu_unavailable' };
  const { opens, history, dishes } = serviceMenu;
  if (!opens || !Array.isArray(history) || !Array.isArray(dishes)) {
    throw new TypeError('A service window, menu history and dish links are required.');
  }

  const state = { menu_items: new Map(), pos_menu_items: new Map() };
  const facts = new Map(dishes.map(d => [d.dish_id, {
    menu_item_id: d.menu_item_id ?? null, available: false, catalog_price: null, menu_price: null,
  }]));
  const apply = event => {
    if (!state[event.source]) throw new Error('Unknown menu history source.');
    state[event.source].set(event.source_id, event.state);
  };
  const evaluate = () => {
    for (const fact of facts.values()) {
      if (fact.available) continue;
      const now = availableAt(fact.menu_item_id, state);
      if (!now.available) continue;
      // Prices are the ones in force when the dish first became orderable that night.
      fact.available = true;
      fact.menu_price = number(now.menu?.price);
      fact.catalog_price = catalogPrice(now.pos);
    }
  };

  const opening = Date.parse(opens);
  const events = [...history].sort((a, b) =>
    Date.parse(a.observed_at) - Date.parse(b.observed_at) || Number(a.revision) - Number(b.revision));
  let index = 0;
  while (index < events.length && Date.parse(events[index].observed_at) <= opening) apply(events[index++]);
  evaluate();
  for (; index < events.length; index++) {
    apply(events[index]);
    evaluate();
  }

  const unavailable = new Set();
  for (const [dishId, fact] of facts) {
    const plates = sold.get(dishId) ?? 0;
    if (!fact.available && plates === 0) unavailable.add(dishId);
  }
  return { status: 'ready', dishes: facts, unavailable };
}

export async function readServiceMenuFacts(db, restaurantId, businessDate, sold = new Map()) {
  const { data, error } = await db.rpc('value_service_menu', {
    p_restaurant: restaurantId, p_date: businessDate,
  });
  if (error) throw error;
  if (data && (data.restaurant_id !== restaurantId || data.business_date !== businessDate)) {
    throw new Error('Service menu does not match the requested night.');
  }
  return serviceMenuFacts(data, sold);
}