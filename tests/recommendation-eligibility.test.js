import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyRecommendationDish,
  validateRecommendationTickets,
} from '../lib/ai/recommendationEligibility.js';

import {
  prepareRecommendationPool,
} from '../lib/ai/recommendationScoring.js';

test('final validation rejects invalid recommendation tickets', () => {
  const menu = [
    {
      name: 'Ribeye',
      category: 'Steak',
      price: 74,
    },
    {
      name: 'Béarnaise Butter',
      category: 'Signature Butter',
      price: 5,
    },
    {
      name: 'Wood-Fired Salmon',
      category: 'Entrée',
      price: 42,
    },
    {
      name: 'Fried Pickles',
      category: 'Appetizer',
      price: 12,
    },
  ];

  const result = validateRecommendationTickets(
    [
      { title: 'Ribeye' },
      { title: 'Béarnaise Butter' },
      { title: 'Invented Dish' },
      { title: 'Wood-Fired Salmon' },
      { title: 'Ribeye' },
      { title: 'Fried Pickles' },
    ],
    menu,
    { primaryOnly: true }
  );

  assert.deepEqual(
    result.accepted.map(ticket => ticket.title),
    ['Ribeye', 'Wood-Fired Salmon']
  );

  assert.deepEqual(
    result.rejected.map(ticket => ticket.reason),
    [
      'excluded_item',
      'not_on_active_menu',
      'duplicate_recommendation',
      'not_primary_dish',
    ]
  );
});

test('mislabeled modifiers are rejected without excluding legitimate dishes', () => {
  const excluded = [
    'Béarnaise Butter',
    'Black Truffle Butter',
    'Black Garlic Cream',
    'Butter Trio',
    'Add Lobster Tail',
    'Extra Shrimp',
    'Garlic Aioli',
    'Side of Salmon',
  ];

  const eligible = [
    'Butter Chicken',
    'Filet Mignon with Garlic Butter',
    'Chicken in Cream Sauce',
    'Wood-Fired Salmon',
    'Ribeye',
    'Peanut Butter Burger',
  ];

  for (const name of excluded) {
    const result = classifyRecommendationDish({
      name,
      category: 'Entrée',
      price: 25,
    });

    assert.equal(
      result.eligible,
      false,
      `${name} should be excluded`
    );
  }

  for (const name of eligible) {
    const result = classifyRecommendationDish({
      name,
      category: 'Entrée',
      price: 25,
    });

    assert.equal(
      result.eligible,
      true,
      `${name} should remain eligible`
    );
  }
});

test('menu-only mode evaluates every eligible dish without requiring recipes', () => {
  const menu = Array.from({ length: 30 }, (_, index) => ({
    name: `Test Entree ${index + 1}`,
    category: 'Entrees',
    price: 25,
    hasRecipe: false,
    margin: null,
    marginDollars: null,
    qty7d: null,
    expiringIngredients: [],
  }));

  const pool = prepareRecommendationPool(menu);

  assert.equal(pool.menuOnly, true);
  assert.equal(pool.candidates.length, 30);
  assert.equal(pool.safeEnriched.length, 30);

  assert.ok(
    pool.candidates.every(
      item => item.recommendationScoring.totalScore === null
    )
  );

  const recipeMenu = menu.map(item => ({
    ...item,
    hasRecipe: true,
  }));

  const recipePool = prepareRecommendationPool(recipeMenu);

  assert.equal(recipePool.menuOnly, true);
  assert.equal(recipePool.candidates.length, 30);

  recipeMenu[0].margin = 60;
  recipeMenu[0].marginDollars = 15;

  const weightedPool = prepareRecommendationPool(recipeMenu);

  assert.equal(weightedPool.menuOnly, false);
  assert.equal(weightedPool.candidates.length, 12);
});