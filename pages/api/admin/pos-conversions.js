import { createClient } from '@supabase/supabase-js';
import { withAdminAuth } from '../../../lib/admin/withAdminAuth';
import { allRows } from '../../../lib/pos/usageServer';
import { runUsage } from '../../../lib/pos/runUsage';
import { convertIngredientQuantity } from '../../../lib/ingredientUnitConversions';
import {
  conversionUnit as unitName,
  readConversionInvoiceLines,
  rebuildConversionInventory,
  saveConfirmedInventoryConversion,
} from '../../../lib/admin/inventoryConversionActions.js';
import { countInventoryConversionIssues } from '../../../lib/inventoryConversionReview.js';
import { readOpenInventoryConversionIssues } from '../../../lib/inventoryConversionIssues.js';
import { rebuildCurrentInventory } from '../../../lib/currentInventory.js';

export const config = { maxDuration: 300 };

const db = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const check = (result) => {
  if (result.error) throw result.error;
  return result.data;
};

const ORDER = {
  missing: 0,
  ai: 1,
  shared: 1,
  saved_estimate: 1,
  density: 1,
  package_label: 2,
  reviewed_estimate: 2,
  confirmed: 2,
};

// Every recipe unit that does not match its ingredient's inventory unit,
// with the number currently used and where that number came from.
async function conversionRows(restaurantId) {
  const [ingredients, aiRows, menus, rules, result, inventoryIssues] = await Promise.all([
    allRows(() => db
      .from('ingredients')
      .select(
        'id,name,unit,' +
        'ingredient_unit_conversions(' +
          'id,ingredient_id,from_unit,to_unit,factor,basis,evidence' +
        '),' +
        'ingredient_conversion_default_links(' +
          'ingredient_conversion_defaults(' +
            'id,label,from_unit,to_unit,factor,basis,evidence,source_url' +
          ')' +
        ')'
      )
      .eq('restaurant_id', restaurantId)
      .order('id')
    ),
    allRows(() => db
      .from('ingredient_ai_unit_conversions')
      .select('*')
      .eq('restaurant_id', restaurantId)
      .order('id')
    ),
    allRows(() => db
      .from('menu_items')
      .select(
        'id,name,menu_item_components(name,' +
        'component_ingredients(quantity,unit,ingredients(id)))'
      )
      .eq('restaurant_id', restaurantId)
      .order('id')
    ),
    allRows(() => db
      .from('pos_usage_rules')
      .select('context_key,plan,dish:context->>dish')
      .eq('restaurant_id', restaurantId)
      .order('context_key')
    ),
    db
      .from('pos_usage_results')
      .select('report')
      .eq('restaurant_id', restaurantId)
      .maybeSingle(),
    readOpenInventoryConversionIssues(db, restaurantId),
  ]);

  const invoiceLines = await readConversionInvoiceLines(db, restaurantId, inventoryIssues);
  const dishNames = new Map(menus.map(menu => [menu.id, menu.name]));
  const byId = new Map(ingredients.map((row) => [row.id, row]));
  const byName = new Map(ingredients.map((row) => [
    String(row.name || '').trim().toLowerCase(),
    row,
  ]));

  for (const ingredient of ingredients) {
    ingredient.ai_unit_conversions = aiRows.filter((row) =>
      row.ingredient_id === ingredient.id
    );
  }

  const locals = new Map(ingredients.flatMap((ingredient) =>
    (ingredient.ingredient_unit_conversions || []).map((row) => [row.id, row])
  ));
  const ais = new Map(aiRows.map((row) => [row.id, row]));
  const report = check(result)?.report || [];
  const pairs = new Map();

  const add = (ingredient, units, dish) => {
    if (!ingredient) return null;

    const to = unitName(ingredient.unit);
    const from = units.map(unitName).find((value) => value && value !== to);

    if (!from || !to) return null;

    const key = `${ingredient.id}:${from}`;

    if (!pairs.has(key)) {
      pairs.set(key, { ingredient, from, to, dishes: new Set(), waiting: 0, inventoryIssues: [] });
    }

    if (dish) pairs.get(key).dishes.add(dish);

    return pairs.get(key);
  };

  for (const menu of menus) {
    for (const component of menu.menu_item_components || []) {
      for (const part of component.component_ingredients || []) {
        if (part.unit) add(byId.get(part.ingredients?.id), [part.unit], menu.name);
      }
    }
  }

  for (const rule of rules) {
    for (const op of rule.plan?.operations || []) {
      if (['set', 'replace'].includes(op.action) && op.unit) {
        add(
          byId.get(op.action === 'replace' ? op.target_id : op.ingredient_id),
          [op.unit],
          rule.dish
        );
      }
    }
  }

  // Blocked dishes name the exact conversion they are waiting for.
  for (const row of report) {
    if (row.status !== 'blocked') continue;

    const reason = String(row.reason || '');
    const match =
      /^Missing conversion for (.+): \S+ (.+?) -> (.+)$/.exec(reason) ||
      /^Conversion needs information for (.+?) \((.+?) -> (.+?)\):/.exec(reason);

    if (!match) continue;

    const pair = add(
      byName.get(match[1].trim().toLowerCase()),
      [match[2], match[3]],
      row.dish
    );

    if (pair) pair.waiting++;
  }

  for (const issue of inventoryIssues) {
    const pair = add(byId.get(issue.ingredient_id), [issue.from_unit], dishNames.get(issue.dish_id));
    if (pair && pair.to === unitName(issue.to_unit)) pair.inventoryIssues.push(issue);
  }

  for (const estimate of aiRows) {
    const ingredient = byId.get(estimate.ingredient_id);
    if (!ingredient) continue;
    const target = unitName(ingredient.unit);
    const units = [unitName(estimate.from_unit), unitName(estimate.to_unit)];
    if (units.includes(target)) add(ingredient, units, null);
  }

  const rows = [...pairs.values()]
    .flatMap(({ ingredient, from, to, dishes, waiting, inventoryIssues }) => {
      const converted = convertIngredientQuantity(1, from, to, ingredient);

      // Keep open issues visible until the next successful rebuild.
      if (converted && !converted.estimated && !converted.conversionId && !inventoryIssues.length) {
        return [];
      }

      let source = 'missing';
      let note = null;
      let suggestion = null;

      if (converted) {
        const id = converted.conversionId;
        const local = id ? locals.get(id) : null;
        const ai = id ? ais.get(id) : null;

        if (local) {
          source = ({
            package_label: 'package_label',
            estimated: 'saved_estimate',
            reviewed_estimate: 'reviewed_estimate',
          })[local.basis] ?? 'confirmed';
          note = local.evidence || null;
        } else if (String(id || '').startsWith('shared:')) {
          source = 'shared';
        } else if (ai) {
          source = 'ai';
          suggestion = {
            from: ai.from_unit, to: ai.to_unit, factor: Number(ai.factor),
            definition: ai.unit_definition, assumptions: ai.assumptions, evidence: ai.evidence,
          };
        } else {
          source = 'density';
        }
      }

      const names = [...dishes].sort();

      return [{
        ingredient_id: ingredient.id,
        name: ingredient.name,
        from,
        to,
        factor: converted?.quantity ?? null,
        source,
        note,
        suggestion,
        dishes: names.slice(0, 6),
        dish_count: names.length,
        waiting,
        inventory_issues: inventoryIssues,
        inventory_issue_counts: countInventoryConversionIssues(inventoryIssues),
        invoice_lines: [...new Set(inventoryIssues.map(issue => issue.invoice_item_id).filter(Boolean))]
          .map(id => invoiceLines.get(id)).filter(Boolean),
      }];
    })
    .sort((a, b) =>
      ORDER[a.source] - ORDER[b.source] || a.name.localeCompare(b.name)
    );
  return { rows, ingredients: ingredients.map(({ id, name, unit }) => ({ id, name, unit }))
    .sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? ''))) };
}

export default withAdminAuth(async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return res.status(405).end();
  }

  try {
    const restaurantId = req.method === 'GET'
      ? req.query.restaurantId
      : req.body?.restaurantId;

    if (!restaurantId && req.method === 'GET') {
      const restaurants = await allRows(() => db
        .from('restaurants')
        .select('id,name')
        .order('id')
      );

      return res.json({ restaurants });
    }

    if (
      typeof restaurantId !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(restaurantId)
    ) {
      throw new Error('Choose a restaurant');
    }

    if (req.method === 'GET') {
      if (req.query.view === 'unlinked') {
        const lines = await allRows(() => db.from('invoice_items')
          .select('id,invoice_id,item_name,quantity,unit,invoices!inner(restaurant_id,date,number,supplier)')
          .eq('invoices.restaurant_id', restaurantId)
          .is('ingredient_id', null)
          .order('id'));
        lines.sort((a, b) => String(b.invoices.date ?? '').localeCompare(String(a.invoices.date ?? ''))
          || String(a.item_name ?? '').localeCompare(String(b.item_name ?? '')));
        return res.json({ lines });
      }
      return res.json(await conversionRows(restaurantId));
    }

    if (req.body.action === 'rebuild') {
      const result = await rebuildConversionInventory(db, restaurantId, {
        runUsage, rebuild: rebuildCurrentInventory,
      });
      return res.json({ ok: true, ...result });
    }

    await saveConfirmedInventoryConversion(db, restaurantId, req.body);
    return res.json({ ok: true });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});