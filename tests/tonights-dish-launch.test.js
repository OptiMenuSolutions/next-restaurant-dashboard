import test from 'node:test';
import assert from 'node:assert/strict';
import { loadOnDemandDishTickets } from '../lib/ai/onDemandDishTickets.js';
import {
  FEATURE_REASON,
  verifiedDishTicketCopy,
  safeStaffTalkingPoint,
} from '../lib/ai/dishTicketCopy.js';
import { buildMenuOnlyPrompt } from '../lib/ai/prompts/menuOnlyTonightsDish.js';
import { fillDishTickets } from '../lib/ai/fillDishTickets.js';

test('dashboard requests on an empty day share one generation attempt', async () => {
  let hasClaim = false;
  let claudeCalls = 0;
  const query = {
    select: () => query,
    eq: () => query,
    maybeSingle: async () => ({ data: { recommendations: [] } }),
  };
  const db = {
    from: () => query,
    async rpc(name, args) {
      assert.equal(name, 'claim_on_demand_dish_generation');
      assert.deepEqual(args, { target: 'kitchen', day: '2026-11-29' });
      const allowed = !hasClaim;
      hasClaim = true;
      return { data: { allowed, recommendations: [] } };
    },
  };
  const load = () => loadOnDemandDishTickets(db, {
    restaurantId: 'kitchen', day: '2026-11-29',
    authorize: async () => ({}),
    generate: async () => { claudeCalls++; return []; },
  });

  const results = await Promise.all([load(), load(), load()]);
  assert.equal(claudeCalls, 1);
  assert.equal(results.filter(result => result.body.throttled === true).length, 2);
  assert.equal((await load()).body.throttled, true);
  assert.equal(claudeCalls, 1);
});

test('Location Test Kitchen can fill three feature tickets without recipes', () => {
  const candidates = [
    { name: 'Crispy Fish Filets', price: 12, description: 'Crispy fish served with lemon.', normalCategory: true, category: 'Mains' },
    { name: 'Tomato Soup', price: 8, category: 'Soups' },
    { name: 'House Salad', price: 10, category: 'Salads' },
    { name: 'Chocolate Brownie', price: 8, category: 'Desserts' },
    { name: 'Kids Burger', price: 8, category: 'Mains', normalCategory: true },
    { name: 'Soda', price: 4, category: 'Drinks' },
    { name: 'Fries', price: 5, category: 'Sides' },
  ].map(item => ({ ...item, hasRecipe: false }));
  const { tickets, summary } = fillDishTickets({
    saved: [], normal: [], candidates, menu: candidates, history: [], day: '2026-11-29',
  });
  assert.deepEqual(tickets.map(ticket => ticket.title), ['Crispy Fish Filets', 'House Salad', 'Tomato Soup']);
  assert.ok(tickets.every(ticket => ticket.type === 'feature' && ticket.relaxation_step === 'recipe_free'));
  assert.deepEqual(
    summary.steps.filter(step => step.step === 'recipe_free'),
    [
      { step: 'recipe_free', eligible: 1, added: 1 },
      { step: 'recipe_free', eligible: 3, added: 2 },
    ]
  );
  assert.equal(tickets[0].description, 'Crispy fish served with lemon.');
  assert.equal(tickets[0].talking_point, tickets[0].description);
  assert.equal(tickets[0].reason_selected, FEATURE_REASON);
});

test('feature copy uses documented menu text and drops the profit hypothesis', () => {
  const copy = verifiedDishTicketCopy({
    name: 'Crispy Fish Filets',
    description: 'It may offer attractive gross profit potential. Crispy fish served with lemon.',
  });
  assert.deepEqual(copy, {
    description: 'Crispy fish served with lemon.', talking_point: 'Crispy fish served with lemon.',
  });
  assert.doesNotMatch(FEATURE_REASON, /profit|unverified|margin/i);
  assert.doesNotMatch(buildMenuOnlyPrompt([], [], 'Sunday', '2026-11-29'), /profit potential|financial reasoning/i);
});

test('the cron reports fewer than three saved tickets as a partial job', async () => {
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://example.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture';
  process.env.ANTHROPIC_API_KEY ||= 'fixture';
  process.env.CRON_SECRET ||= 'fixture-cron';
  const { handleGenerateRecommendations } = await import('../pages/api/cron/generate-recommendations.js');
  const { JOB_BY_KEY } = await import('../lib/admin/jobRun.js');

  const restaurants = [{ id: 'empty', name: 'Location Test Kitchen' }, { id: 'two', name: 'Two dishes' }, { id: 'full', name: 'Complete' }];
  const restaurantsQuery = {
    select: () => restaurantsQuery,
    is: () => restaurantsQuery,
    not: () => restaurantsQuery,
    in: () => restaurantsQuery,
    neq: async () => ({ data: restaurants }),
  };
  const savedQuery = { select: () => savedQuery, eq: () => savedQuery, single: async () => ({ data: null }) };
  const db = { from: table => table === 'restaurants' ? restaurantsQuery : savedQuery };
  const generated = { empty: [], two: [{ title: 'One' }, { title: 'Two' }], full: [{ title: 'One' }, { title: 'Two' }, { title: 'Three' }] };
  const attempts = [];
  const res = {
    status(code) { assert.equal(code, 200); return this; },
    json(body) { return body; },
  };

  const result = await handleGenerateRecommendations({ method: 'GET', headers: {
    authorization: `Bearer ${process.env.CRON_SECRET}`,
  } }, res, {
    db,
    generate: async id => { attempts.push(id); return generated[id]; },
    alert: async () => assert.fail('Short menus should use the existing deduplicated alert'),
    pause: async () => {},
  });

  assert.deepEqual(attempts, ['empty', 'two', 'full']);
  assert.deepEqual(result.success, ['Complete']);
  assert.deepEqual(result.short, [{ name: 'Location Test Kitchen', saved: 0 }, { name: 'Two dishes', saved: 2 }]);
  const job = JOB_BY_KEY.get('generate-recommendations');
  assert.equal(job.problems(result), 2);
  assert.deepEqual(job.details(result), ['Location Test Kitchen saved 0 of 3 tickets', 'Two dishes saved 2 of 3 tickets']);
});

test('Cellar & Flame never recommends components instead of main dishes', () => {
  const candidates = [
    {
      name: 'Béarnaise Butter',
      category: 'Signature Butter',
      price: 5,
    },
    {
      name: 'Black Garlic Cream',
      category: 'Finishing Sauce',
      price: 3,
    },
    {
      name: 'Black Truffle Butter',
      category: 'Signature Butter',
      price: 5,
    },
    {
      name: 'Colossal Shrimp',
      category: 'Surf Enhancement',
      price: 15,
    },
    {
      name: 'Filet Mignon - 6 oz',
      category: 'Steak',
      price: 56,
    },
    {
      name: 'Ribeye',
      category: 'Steak',
      price: 74,
    },
    {
      name: 'Wood-Fired Salmon',
      category: 'Entrée',
      price: 42,
    },
  ].map(item => ({
    ...item,
    hasRecipe: false,
    normalCategory: true,
  }));

  const { tickets } = fillDishTickets({
    saved: [],
    normal: [],
    candidates,
    menu: candidates,
    history: [],
    day: '2026-12-20',
  });

  assert.equal(tickets.length, 3);

  assert.deepEqual(
    tickets.map(ticket => ticket.title).sort(),
    [
      'Filet Mignon - 6 oz',
      'Ribeye',
      'Wood-Fired Salmon',
    ].sort()
  );

  assert.ok(
    tickets.every(ticket => ticket.type === 'feature')
  );
});

test('staff talking points remain short and avoid incomplete phrases', () => {
  const name = 'Chicken Roulade';

  const complete =
    'The Chicken Roulade is stuffed with cream cheese, spinach, and artichokes.';

  assert.equal(
    safeStaffTalkingPoint(complete, name),
    complete
  );

  const incomplete =
    'Stuffed with cream cheese, spinach, and artichokes, served with roasted potatoes and fresh.';

  assert.equal(
    safeStaffTalkingPoint(incomplete, name),
    "I'd suggest the Chicken Roulade tonight."
  );

  const longPoint =
    'If you are looking for something particularly satisfying tonight, I would definitely suggest trying our excellent chicken roulade with spinach and artichokes.';

  assert.equal(
    safeStaffTalkingPoint(longPoint, name),
    "I'd suggest the Chicken Roulade tonight."
  );
});

test('projection details never enter staff-facing ticket copy', () => {
  const unsafe = [
    'We are projected to sell 25 portions tonight.',
    'Our forecast predicts strong demand tonight.',
    'Expected sales are higher for this dish.',
    'We expect to sell 30 portions tonight.',
  ];

  for (const sentence of unsafe) {
    assert.equal(
      safeStaffTalkingPoint(
        sentence,
        'Salmon',
        'The salmon is served with roasted vegetables.'
      ),
      'The salmon is served with roasted vegetables.'
    );
  }

  const copy = verifiedDishTicketCopy({
    name: 'Salmon',
    description:
      'Projected demand is 25 portions tonight. ' +
      'The salmon is served with roasted vegetables.',
  });

  assert.equal(
    copy.description,
    'The salmon is served with roasted vegetables.'
  );

  assert.equal(
    copy.talking_point,
    'The salmon is served with roasted vegetables.'
  );
});