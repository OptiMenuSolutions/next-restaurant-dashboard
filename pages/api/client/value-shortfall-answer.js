// pages/api/client/value-shortfall-answer.js
// Saves the owner's answer to "Used more than on record". Once answered,
// the morning job stops holding the nights that ingredient could affect.
// POST { key, date, answer } with answer one of the four the table allows.
import { createClient } from '@supabase/supabase-js';

const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const ANSWERS = new Set(['invoice_uploaded', 'bought_elsewhere', 'count_off', 'recipes_differ']);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' });
  const { data: { user } = {}, error: authError } = await db.auth.getUser(auth.slice(7));
  if (authError || !user) return res.status(401).json({ error: 'Unauthorized' });
  const { data: profile } = await db.from('profiles').select('restaurant_id,role').eq('id', user.id).single();
  const restaurantId = profile?.restaurant_id;
  if (!restaurantId) return res.status(403).json({ error: 'Forbidden' });

  const { key, date, answer } = req.body || {};
  if (typeof key !== 'string' || !key.trim() || !DATE.test(String(date || '')) || !ANSWERS.has(answer)) {
    return res.status(400).json({ error: 'key, date and a known answer are required' });
  }
  // Only a shortfall this restaurant actually has can be answered.
  const { data: shortfall, error: findError } = await db.from('value_shortfalls').select('ingredient_key')
    .eq('restaurant_id', restaurantId).eq('ingredient_key', key).eq('business_date', date).maybeSingle();
  if (findError) return res.status(500).json({ error: 'Could not check that ingredient' });
  if (!shortfall) return res.status(404).json({ error: 'Not found' });

  const { error } = await db.from('value_shortfall_answers').upsert({
    restaurant_id: restaurantId, ingredient_key: key, business_date: date, answer,
    answered_by: user.id, answered_at: new Date().toISOString(),
  }, { onConflict: 'restaurant_id,ingredient_key,business_date' });
  if (error) return res.status(500).json({ error: 'Could not save the answer' });
  return res.status(200).json({ ok: true });
}