// pages/api/admin/value-preview.js
// Admins only. Runs the profit lift and waste recovered morning job for one restaurant as if it
// had been switched on at `effective`, through the date `through`, and returns every night's
// result without saving anything. For checking the numbers before a restaurant goes live.
//
// GET /api/admin/value-preview?restaurant_id=...&effective=YYYY-MM-DD&through=YYYY-MM-DD

import { adminDb, requireAdmin } from '../../../lib/admin/requireAdmin';
import { scoreValueNights } from '../../../lib/valueMorningJob';

export const config = { maxDuration: 300 };

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  const { restaurant_id: restaurantId, effective, through } = req.query;
  if (!restaurantId || !DATE.test(effective || '') || !DATE.test(through || '') || effective > through) {
    return res.status(400).json({ error: 'restaurant_id, effective and through (YYYY-MM-DD, effective first) are required.' });
  }

  try {
    const result = await scoreValueNights(adminDb, restaurantId, { preview: { effectiveDate: effective, through } });
    return res.status(200).json(result);
  } catch (err) {
    return res.status(500).json({ error: String(err?.message ?? err), stack: String(err?.stack ?? '').slice(0, 2000) });
  }
}