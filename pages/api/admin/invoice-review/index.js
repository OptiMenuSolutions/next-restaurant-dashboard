// pages/api/admin/invoice-review/index.js
// GET: returns all unreviewed invoices with line items + ingredient candidates.
// Grouped by restaurant. Scoped ingredient library per restaurant.

import { withAdminAuth } from '../../../../lib/admin/withAdminAuth';
import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

export default withAdminAuth(async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).end();

  const { restaurantId, invoiceId } = req.query ?? {};
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  const focused = restaurantId !== undefined || invoiceId !== undefined;
  if (focused && (
    typeof restaurantId !== 'string' || !uuid.test(restaurantId) ||
    typeof invoiceId !== 'string' || !uuid.test(invoiceId)
  )) {
    return res.status(400).json({ error: 'Select a restaurant and invoice.' });
  }

  try {
    let invoiceQuery = supabase
      .from('invoices')
      .select('id, restaurant_id, supplier, number, date, amount, file_url, created_at, reviewed');
    invoiceQuery = focused
      ? invoiceQuery.eq('restaurant_id', restaurantId).eq('id', invoiceId)
      : invoiceQuery.eq('reviewed', false).eq('is_sample', false);
    const { data: invoices, error: invErr } = await invoiceQuery.order('date', { ascending: false });

    if (invErr) throw invErr;
    if (focused && !invoices?.length) return res.status(404).json({ error: 'Invoice not found for this restaurant.' });
    if (!invoices?.length) return res.status(200).json({ groups: [] });

    const invoiceIds     = invoices.map(i => i.id);
    const restaurantIds  = [...new Set(invoices.map(i => i.restaurant_id))];

    // ── 2. Fetch all line items for those invoices ────────────────────────────
    const { data: lineItems, error: liErr } = await supabase
      .from('invoice_items')
      .select(
        'id, invoice_id, item_name, quantity, unit, unit_cost, amount, ' +
        'ingredient_id, reviewed, original_quantity, original_price, ' +
        'purchase_quantity, purchase_unit, purchase_unit_price, ' +
        'package_quantity, package_unit, package_description, ' +
        'package_validation_status'
      )
      .in('invoice_id', invoiceIds)
      .order('item_name');

    if (liErr) throw liErr;

    // ── 2b. Fetch all file URLs for those invoices ────────────────────────────
    const { data: invoiceFiles } = await supabase
      .from('invoice_files')
      .select('invoice_id, file_url, page_number')
      .in('invoice_id', invoiceIds)
      .order('page_number');

    // Invoice files are in a private bucket: sign every stored path in one
    // batch (links valid one hour). Full URLs are passed through unchanged.
    const isUrl = (v) => /^https?:\/\//.test(v || '');
    const pathsToSign = [...new Set([
      ...(invoiceFiles || []).map(f => f.file_url),
      ...invoices.map(i => i.file_url),
    ].filter(p => p && !isUrl(p)))];
    const signedByPath = {};
    if (pathsToSign.length) {
      const { data: signed, error: signErr } = await supabase.storage
        .from('invoices')
        .createSignedUrls(pathsToSign, 3600);
      if (signErr) console.error('[invoice-review GET] signing failed:', signErr.message);
      for (const s of (signed || [])) {
        if (s.signedUrl) signedByPath[s.path] = s.signedUrl;
      }
    }
    const fileLink = (v) => (!v ? null : isUrl(v) ? v : signedByPath[v] || null);

    // Map: invoiceId → file[]
    const filesByInvoice = {};
    for (const f of (invoiceFiles || [])) {
      if (!filesByInvoice[f.invoice_id]) filesByInvoice[f.invoice_id] = [];
      filesByInvoice[f.invoice_id].push({ file_url: fileLink(f.file_url), page_number: f.page_number });
    }

    // ── 3. Fetch restaurant names ─────────────────────────────────────────────
    const { data: restaurants } = await supabase
      .from('restaurants')
      .select('id, name')
      .in('id', restaurantIds);

    const restaurantMap = Object.fromEntries((restaurants || []).map(r => [r.id, r.name]));

    // ── 4. Fetch ingredient libraries scoped per restaurant ───────────────────
    const { data: allIngredients } = await supabase
      .from('ingredients')
      .select('id, restaurant_id, name, unit, last_price')
      .in('restaurant_id', restaurantIds)
      .order('name');

    // Map: restaurantId → ingredient[]
    const ingredientsByRestaurant = {};
    for (const ing of (allIngredients || [])) {
      if (!ingredientsByRestaurant[ing.restaurant_id]) {
        ingredientsByRestaurant[ing.restaurant_id] = [];
      }
      ingredientsByRestaurant[ing.restaurant_id].push(ing);
    }

    // ── 5. Fetch currently linked ingredient names for display ────────────────
    const linkedIngredientIds = [
      ...new Set((lineItems || []).map(li => li.ingredient_id).filter(Boolean))
    ];

    const ingredientNameMap = {};
    if (linkedIngredientIds.length) {
      const { data: linkedIngs } = await supabase
        .from('ingredients')
        .select('id, name, unit')
        .in('id', linkedIngredientIds);
      for (const ing of (linkedIngs || [])) ingredientNameMap[ing.id] = ing;
    }

    // ── 6. Group line items by invoice ────────────────────────────────────────
    const itemsByInvoice = {};
    for (const item of (lineItems || [])) {
      if (!itemsByInvoice[item.invoice_id]) itemsByInvoice[item.invoice_id] = [];
      itemsByInvoice[item.invoice_id].push({
        ...item,
        linked_ingredient_name: item.ingredient_id
          ? ingredientNameMap[item.ingredient_id]?.name || null
          : null,
        linked_ingredient_unit: item.ingredient_id
          ? ingredientNameMap[item.ingredient_id]?.unit || null
          : null,
      });
    }

    // ── 7. Group invoices by restaurant ───────────────────────────────────────
    const groupMap = {};
    for (const inv of invoices) {
      const rid = inv.restaurant_id;
      if (!groupMap[rid]) {
        groupMap[rid] = {
          restaurant_id:   rid,
          restaurant_name: restaurantMap[rid] || 'Unknown Restaurant',
          ingredients:     ingredientsByRestaurant[rid] || [],
          invoices:        [],
        };
      }
      groupMap[rid].invoices.push({
        ...inv,
        file_url:   fileLink(inv.file_url),
        files:      filesByInvoice[inv.id] || [],
        line_items: itemsByInvoice[inv.id] || [],
      });
    }

    return res.status(200).json({ groups: Object.values(groupMap) });

  } catch (err) {
    console.error('[invoice-review GET]', err);
    return res.status(500).json({ error: err.message });
  }
});