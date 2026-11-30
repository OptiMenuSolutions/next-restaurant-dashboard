import test from 'node:test';
import assert from 'node:assert/strict';
import { planAdminInventoryEdit } from '../lib/admin/inventoryEditPlan.js';

function fixture() {
  return {
    ingredient: { id:'bbq', name:'BBQ Sauce', unit:'each', standard_unit:'each', last_price:16 },
    conversions:[{ id:'factor', ingredient_id:'bbq', from_unit:'each', to_unit:'oz', factor:16, basis:'measured' }],
    defaults:[], recipes:[{ id:'recipe',unit:'oz',quantity:4 }], counts:[{ id:'count',unit:'each',quantity:2 }],
    rules:[{ context_key:'rule',
      context:{ recipe:[{ id:'bbq', quantity:1, unit:'each', components:[{ name:'Sauce', quantity:1 }] }] },
      plan:{ operations:[{ action:'add',ingredient_id:'bbq',quantity:0.5,unit:'each' }] } }],
    workspace:null, purchases:[{ id:'invoice-line',unit:'lb' }],
    onHand:[{ id:'batch',unit:'each',invoiced_qty:3,remaining_qty:2,unit_cost:16 }], waste:[],
  };
}

test('tracking edit preserves extended inventory value and converts dependent quantities', () => {
  const state = fixture();
  const { blockers, changes } = planAdminInventoryEdit(state, 'oz');
  assert.deepEqual(blockers, []);
  assert.equal(changes.lastPrice, 1);
  assert.equal(changes.recipes[0].quantity, 4);
  assert.equal(changes.counts[0].quantity, 32);
  assert.equal(changes.rules[0].plan.operations[0].quantity, 8);
  assert.equal(changes.rules[0].context.recipe[0].components[0].quantity, 16);
  assert.equal(changes.onHand[0].remaining_qty * changes.onHand[0].unit_cost, 32);
  assert.equal(state.ingredient.unit, 'each');
});

test('a local estimate alone blocks the tracking change and a destination without a factor stays under review', () => {
  const state = fixture();
  state.conversions[0].basis = 'estimated';
  assert.match(planAdminInventoryEdit(state, 'oz').blockers[0], /confirmed each → oz/);
  state.invoiceLine = { ingredient_id:'old',item_name:'Tomato Whole Plum with Basil',quantity:18,unit:'can' };
  assert.match(planAdminInventoryEdit(state).note, /remain under review/);
});