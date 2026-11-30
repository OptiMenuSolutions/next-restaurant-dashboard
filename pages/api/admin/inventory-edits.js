import { createHash } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { withAdminAuth } from '../../../lib/admin/withAdminAuth';
import { planAdminInventoryEdit } from '../../../lib/admin/inventoryEditPlan';
import { rebuildConversionInventory } from '../../../lib/admin/inventoryConversionActions';
import { repriceFromInvoices } from '../../../lib/admin/invoiceLines';
import { rebuildCurrentInventory } from '../../../lib/currentInventory';
import { runUsage } from '../../../lib/pos/runUsage';

export const config = { maxDuration: 300 };
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

export default withAdminAuth(async function handler(req, res, { user, profile }) {
  if (req.method !== 'POST') return res.status(405).end();
  const { action, restaurantId, ingredientId, invoiceLine, unit, expected, evidence } = req.body ?? {};
  if (!['preview', 'apply'].includes(action) || !uuid(restaurantId) || !uuid(ingredientId)
    || (invoiceLine != null && !uuid(invoiceLine))) {
    return res.status(400).json({ error: 'Select a restaurant, ingredient, and valid action.' });
  }

  const ids = { target: restaurantId, ingredient: ingredientId, invoice_line: invoiceLine ?? null };
  try {
    const read = await db.rpc('admin_inventory_edit_preview', ids);
    if (read.error) throw read.error;
    const { state, version } = read.data;
    const { changes, ...preview } = planAdminInventoryEdit(state, unit);
    const token = createHash('sha256').update(JSON.stringify([ids, unit ?? null, version])).digest('hex');
    if (action === 'preview') return res.json({ ...preview, token });
    if (preview.blockers.length) return res.status(409).json({ error: preview.blockers.join(' ') });
    if (token !== expected) return res.status(409).json({ error: 'Inventory changed. Preview the edit again.' });
    if (typeof evidence !== 'string' || !evidence.trim()) {
      return res.status(400).json({ error: 'Evidence is required.' });
    }

    const write = await db.rpc('admin_inventory_edit_apply', {
      ...ids, expected: version, changes, actor: user.id,
      actor_name: profile.full_name || profile.email || null, evidence: evidence.trim(),
    });
    if (write.error) throw write.error;

    const warnings = [];
    if (invoiceLine) {
      for (const id of new Set([ingredientId, write.data.previousIngredient].filter(Boolean))) {
        try {
          await repriceFromInvoices(db, restaurantId, id, { preserveTrackingUnit: true });
        } catch (error) {
          warnings.push(`Invoice repricing still needs review: ${error.message}`);
        }
      }
    }
    try {
      const result = await rebuildConversionInventory(db, restaurantId, {
        runUsage, rebuild: rebuildCurrentInventory,
      });
      if (!result.rebuilt) warnings.push(result.reason);
    } catch (error) {
      warnings.push(`Inventory rebuild is pending: ${error.message}`);
    }
    return res.json({ saved: true, warnings });
  } catch (error) {
    return res.status(409).json({ error: error.message || 'Inventory edit could not be applied.' });
  }
});