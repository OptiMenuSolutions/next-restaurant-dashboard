// pages/api/pos-requests.js
// Saves a "Request your POS" form from the POS Integrations page.
//
// Public route: anyone on the marketing site can send one, so every field is
// checked and capped here and the row is written with the service role into
// public.pos_requests, which nobody else can read or write. The browser sends
// a random id with each submission, so a double click or a retry saves the
// request once.
import { createClient } from '@supabase/supabase-js';

const admin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } }
);

const LIMITS = { name: 120, email: 254, restaurant: 160, pos: 160, notes: 1500 };
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LOCATIONS = /^[1-9]\d{0,4}$/;

export const config = { api: { bodyParser: { sizeLimit: '8kb' } } };

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ saved: false });
  }
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
    return res.status(415).json({ saved: false });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : null;
  if (!body || typeof body.id !== 'string' || !ID.test(body.id)) return res.status(400).json({ saved: false });

  const row = { id: body.id.toLowerCase() };
  for (const [key, max] of Object.entries(LIMITS)) {
    const value = typeof body[key] === 'string' ? body[key].trim() : (key === 'notes' && body[key] == null ? '' : null);
    if (value === null || value.length > max || (!value && key !== 'notes')) return res.status(400).json({ saved: false });
    row[key] = value;
  }
  const locations = String(body.locations ?? '').trim();
  if (!EMAIL.test(row.email) || !LOCATIONS.test(locations)) return res.status(400).json({ saved: false });
  row.locations = Number(locations);

  const { error } = await admin
    .from('pos_requests')
    .upsert(row, { onConflict: 'id', ignoreDuplicates: true });
  if (error) {
    console.error('pos-requests insert failed', error.message);
    return res.status(500).json({ saved: false });
  }
  return res.status(201).json({ saved: true });
}
