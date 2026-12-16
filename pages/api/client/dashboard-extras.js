// pages/api/client/dashboard-extras.js
// What the redesigned dashboard needs beyond the old one, read with the
// service key because these tables have no client read policies:
//   value      scored nights for "What the picks earned" (value_current)
//   shortfalls ingredients used more than on record, still unanswered
//   taps       today's tag taps per tag
//   forecast   tonight's forecast plates per menu item, for the tickets
// GET ?today=YYYY-MM-DD&from=YYYY-MM-DD (the restaurant's own dates).
import { createClient } from '@supabase/supabase-js';
import { menuItemForecasts } from '../../../lib/dashboardForecast';

const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

async function restaurantFor(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  const { data: { user } = {}, error } = await db.auth.getUser(auth.slice(7));
  if (error || !user) return null;
  const { data: profile } = await db.from('profiles').select('restaurant_id').eq('id', user.id).single();
  return profile?.restaurant_id || null;
}

function must({ data, error }, what) {
  if (error) throw new Error(`${what}: ${error.message}`);
  return data || [];
}

async function names(table, ids) {
  const list = [...new Set(ids.filter(Boolean))];
  if (!list.length) return new Map();
  const rows = must(await db.from(table).select('id,name').in('id', list), table);
  return new Map(rows.map((r) => [r.id, r.name]));
}

async function readValue(restaurantId, from, today) {
  const policies = must(await db.from('value_policies').select('effective_date')
    .eq('restaurant_id', restaurantId).order('recorded_at', { ascending: false }).limit(1), 'value policy');
  const effectiveDate = policies[0]?.effective_date || null;
  if (!effectiveDate) return { active: false, effectiveDate: null, nights: [] };

  const current = must(await db.from('value_current')
    .select('business_date,status,reason,profit_lift,waste_recovered,snapshot,recorded_at')
    .eq('restaurant_id', restaurantId).gte('business_date', from).lt('business_date', today)
    .order('business_date'), 'value nights');
  // The first estimate shown for each night, to say how far it moved when it settled.
  const firsts = must(await db.from('value_nights')
    .select('business_date,revision,status,profit_lift,waste_recovered')
    .eq('restaurant_id', restaurantId).gte('business_date', from).lt('business_date', today)
    .in('status', ['open', 'settled']).order('business_date').order('revision'), 'value history');
  const first = new Map();
  for (const r of firsts) if (!first.has(r.business_date)) first.set(r.business_date, Number(r.profit_lift || 0) + Number(r.waste_recovered || 0));

  const dishIds = current.flatMap((n) => n.snapshot?.lift?.dishes || []).map((d) => d.dish_id);
  const dishRows = dishIds.length
    ? must(await db.from('projection_dishes').select('id,menu_item_id').in('id', [...new Set(dishIds)]), 'dishes') : [];
  const dishMenu = new Map(dishRows.map((d) => [d.id, d.menu_item_id]));
  const menuNames = await names('menu_items', [...dishMenu.values()]);
  const ingredientNames = await names('ingredients', current.flatMap((n) => n.snapshot?.waste?.lots || []).map((l) => l.ingredient_id));

  const nights = current.filter((n) => n.status !== 'closed').map((n) => {
    const dishes = n.snapshot?.lift?.dishes || [];
    const picks = dishes.filter((d) => d.picked).map((d) => ({
      name: menuNames.get(dishMenu.get(d.dish_id)) || 'A pick',
      lift: Number(d.profit_lift) || 0,
    })).sort((a, b) => b.lift - a.lift);
    const othersLift = dishes.filter((d) => !d.picked).reduce((s, d) => s + (Number(d.profit_lift) || 0), 0);

    const byIngredient = new Map();
    for (const lot of n.snapshot?.waste?.lots || []) {
      const g = byIngredient.get(lot.ingredient_id) || { value: 0, saved: 0, settled: true };
      g.value += Number(lot.value) || 0;
      g.saved += (Number(lot.waste_without) || 0) - (Number(lot.waste_actual) || 0);
      g.settled = g.settled && !!lot.settled;
      byIngredient.set(lot.ingredient_id, g);
    }
    const groups = [...byIngredient].map(([id, g]) => ({ name: ingredientNames.get(id) || 'An ingredient', ...g }));
    const top = groups.filter((g) => Math.round(g.value) > 0).sort((a, b) => b.value - a.value).slice(0, 3);
    const rest = groups.filter((g) => !top.includes(g)).reduce((s, g) => s + g.value, 0);
    const settledRow = n.status === 'settled';

    return {
      date: n.business_date,
      status: n.status,
      reason: n.reason,
      profitLift: n.profit_lift == null ? null : Number(n.profit_lift),
      wasteRecovered: n.waste_recovered == null ? null : Number(n.waste_recovered),
      firstTotal: first.has(n.business_date) ? first.get(n.business_date) : null,
      settledOn: settledRow ? String(n.recorded_at).slice(0, 10) : null,
      settlesOn: n.snapshot?.waste?.settles_on || null,
      picks,
      othersLift,
      wasteRows: top.map((g) => ({ name: g.name, value: g.value })),
      wasteOthers: Math.round(rest) ? rest : 0,
      lotsTotal: groups.length,
      lotsDone: groups.filter((g) => g.settled).length,
    };
  });
  return { active: true, effectiveDate, nights };
}

async function readShortfalls(restaurantId) {
  const rows = must(await db.from('value_shortfalls')
    .select('ingredient_key,business_date,ingredient_id,ingredient_name,unit,used,on_record,missing')
    .eq('restaurant_id', restaurantId).order('business_date', { ascending: false }).limit(50), 'shortfalls');
  if (!rows.length) return [];
  const answered = must(await db.from('value_shortfall_answers').select('ingredient_key,business_date')
    .eq('restaurant_id', restaurantId), 'shortfall answers');
  const done = new Set(answered.map((a) => `${a.ingredient_key}|${a.business_date}`));
  return rows.filter((r) => !done.has(`${r.ingredient_key}|${r.business_date}`)).map((r) => ({
    key: r.ingredient_key, date: r.business_date, ingredientId: r.ingredient_id, name: r.ingredient_name,
    unit: r.unit, used: Number(r.used), onRecord: Number(r.on_record), missing: Number(r.missing),
  }));
}

async function readTaps(restaurantId, today, tz) {
  const tags = must(await db.from('nfc_tags').select('id,label,spot,status,last_tap_at')
    .eq('restaurant_id', restaurantId).order('created_at'), 'tags');
  const live = tags.filter((t) => t.status === 'active');
  if (!live.length) return [];
  // Taps from the last two days, then kept only if they fall on today in the restaurant's time zone.
  const since = new Date(Date.now() - 2 * 86400000).toISOString();
  const taps = must(await db.from('nfc_tag_taps').select('tag_id,tapped_at')
    .eq('restaurant_id', restaurantId).gte('tapped_at', since), 'taps');
  const localDay = (ts) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts));
  const count = new Map();
  const last = new Map();
  for (const t of taps) {
    if (localDay(t.tapped_at) !== today) continue;
    count.set(t.tag_id, (count.get(t.tag_id) || 0) + 1);
    if (!last.has(t.tag_id) || t.tapped_at > last.get(t.tag_id)) last.set(t.tag_id, t.tapped_at);
  }
  return live.map((t) => ({ id: t.id, label: t.spot || t.label || 'Tag', today: count.get(t.id) || 0, lastTapAt: last.get(t.id) || null }));
}

async function readForecast(restaurantId, today) {
  const runs = must(await db.from('projection_forecast_runs')
    .select('id,projection_forecast_nights!inner(target_date,availability)')
    .eq('restaurant_id', restaurantId)
    .eq('projection_forecast_nights.target_date', today)
    .lte('run_date', today)
    .order('run_date', { ascending: false })
    .order('issued_at', { ascending: false })
    .limit(1), 'forecast run');

  const run = runs[0];
  if (run?.projection_forecast_nights?.[0]?.availability !== 'available') return {};

  const rows = must(await db.from('projection_forecast_dishes')
    .select('expected,status:trace->>status,baseline_method:trace->>baseline_method,projection_dishes!inner(menu_item_id)')
    .eq('restaurant_id', restaurantId)
    .eq('run_id', run.id)
    .eq('target_date', today), 'forecast dishes');

  return menuItemForecasts(rows);
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const restaurantId = await restaurantFor(req);
  if (!restaurantId) return res.status(401).json({ error: 'Unauthorized' });
  const { today, from } = req.query;
  if (!DATE.test(String(today || '')) || !DATE.test(String(from || '')) || from > today) {
    return res.status(400).json({ error: 'today and from are required as YYYY-MM-DD' });
  }
  try {
    if (req.query.section === 'calendar') {
      const span = (Date.parse(today) - Date.parse(from)) / 86400000;
      if (!Number.isFinite(span) || span > 31) {
        return res.status(400).json({ error: 'Request one calendar month at a time' });
      }
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).json(await readValue(restaurantId, from, today));
    }
    const { data: rest } = await db.from('restaurants').select('operational_timezone').eq('id', restaurantId).single();
    const tz = rest?.operational_timezone || 'America/New_York';
    const part = async (fn) => { try { return { ok: true, data: await fn() }; } catch (e) { console.error('[dashboard-extras]', e.message); return { ok: false }; } };
    const [value, shortfalls, taps, forecast] = await Promise.all([
      part(() => readValue(restaurantId, from, today)),
      part(() => readShortfalls(restaurantId)),
      part(() => readTaps(restaurantId, today, tz)),
      part(() => readForecast(restaurantId, today)),
    ]);
    return res.status(200).json({
      value: value.ok ? value.data : null,
      shortfalls: shortfalls.ok ? shortfalls.data : [],
      taps: taps.ok ? taps.data : null,
      forecast: forecast.ok ? forecast.data : {},
    });
  } catch (e) {
    console.error('[dashboard-extras]', e);
    return res.status(500).json({ error: 'Could not load the dashboard extras' });
  }
}