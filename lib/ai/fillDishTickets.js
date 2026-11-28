import { scoreRecommendationCandidates } from './recommendationScoring.js';

const dishKey = value => String(value ?? '').trim().toLowerCase();

const categoryKey = value => dishKey(value)
  .replace(/[^a-z0-9]+/g, ' ').trim();

const addedCategories = new Set([
  'salad', 'salads', 'soup', 'soups', 'soup and salad', 'soups and salads',
  'appetizer', 'appetizers', 'starter', 'starters', 'small plate', 'small plates',
  'shareable', 'shareables', 'snack', 'snacks', 'appetizers and starters',
  'sandwich', 'sandwiches', 'sandwich menu', 'sandwiches menu',
  'handheld', 'handhelds', 'handheld menu', 'handhelds menu',
]);

const excludedName = /\b(?:kids?|kiddie|children|child|junior|little ones)\b/;
const excludedUncategorized = /\b(?:ice cream|sundae|cheesecake|brownies?|desserts?|cocktails?|milkshakes?|lemonade|soft drinks?|soft serve|side of)\b/;
const excluded = /\b(?:desserts?|sweets?|cakes?|ice cream|treats?|pastr(?:y|ies)|drinks?|beverages?|cocktails?|beer|wine|sodas?|juices?|sides?|add ons?|extras?|kids?|kiddie|children|child|junior|little ones)\b/;

export function missingDishCategories(activeMenu) {
  const blank = activeMenu.filter(item => !dishKey(item.category));
  return blank.length < activeMenu.length ? blank : [];
}

export function recommendationHistory(rows) {
  return rows.flatMap(row => (row.recommendations || [])
    .filter(ticket => ticket.title)
    .map(ticket => ({ date: row.generated_date, title: ticket.title })));
}

export function fillDishTickets({ saved, normal, candidates, menu, history, day, scoringConfig }) {
  const tickets = [];
  const used = new Set(saved.map(ticket => dishKey(ticket.title)));
  const cap = Math.max(0, 3 - saved.length);

  for (const ticket of normal) {
    if (tickets.length === cap) break;
    const key = dishKey(ticket.title);
    if (!key || used.has(key)) continue;
    used.add(key);
    tickets.push(ticket);
  }

  const steps = [];
  const eligibleNames = new Set(used);
  const normalCount = tickets.length;
  const lastRecommended = new Map();

  for (const { title, date } of history.filter(entry => entry.date < day)) {
    const key = dishKey(title);
    if (!lastRecommended.has(key) || date > lastRecommended.get(key)) {
      lastRecommended.set(key, date);
    }
  }

  const cutoff = new Date(Date.parse(day) - 3 * 86_400_000).toISOString().slice(0, 10);
  const dateOf = item => lastRecommended.get(dishKey(item.name)) || '';
  const inside = item => Number(dateOf(item) >= cutoff);

  const scored = tickets.length < cap
    ? scoreRecommendationCandidates(candidates.filter(item =>
      item.hasRecipe && dishKey(item.name) && !excluded.test(categoryKey(item.category)) &&
      !excludedName.test(categoryKey(item.name)) &&
      (dishKey(item.category) || !excludedUncategorized.test(categoryKey(item.name)))
    ), scoringConfig).candidates
    : [];

  const ranked = scored.sort((a, b) => (
    inside(a) - inside(b) ||
    dateOf(a).localeCompare(dateOf(b)) ||
    (b.recommendationScoring.scores.inventory ?? 0) - (a.recommendationScoring.scores.inventory ?? 0) ||
    (b.recommendationScoring.scores.profitability ?? 0) - (a.recommendationScoring.scores.profitability ?? 0) ||
    dishKey(a.name).localeCompare(dishKey(b.name))
  ));

  function select(step, eligible) {
    if (tickets.length === cap) return;
    const pool = ranked.filter(eligible);
    for (const item of pool) eligibleNames.add(dishKey(item.name));
    const before = tickets.length;

    for (const item of pool) {
      if (tickets.length === cap) break;
      const key = dishKey(item.name);
      if (used.has(key)) continue;
      used.add(key);
      tickets.push({
        title: item.name,
        type: 'feature',
        relaxation_step: step,
        description: `Feature ${item.name} tonight.`,
        reason_selected: 'Selected to fill an open Tonight’s Dish slot.',
        talking_point: 'This is one of our featured dishes tonight.',
      });
    }

    steps.push({ step, eligible: eligibleNames.size, added: tickets.length - before });
  }

  select('rotation', item => item.normalCategory);
  select('categories', item => addedCategories.has(categoryKey(item.category)));

  if (menu.length && menu.every(item => !dishKey(item.category))) {
    select('uncategorized', item => !dishKey(item.category));
  }

  return { tickets, summary: { existing: saved.length, normal: normalCount, steps } };
}