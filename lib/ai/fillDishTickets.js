import { scoreRecommendationCandidates } from './recommendationScoring.js';
import { FEATURE_REASON, verifiedDishTicketCopy } from './dishTicketCopy.js';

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

  const eligibleCandidates = tickets.length < cap ? candidates.filter(item =>
    dishKey(item.name) && !excluded.test(categoryKey(item.category)) &&
    !excludedName.test(categoryKey(item.name)) &&
    (dishKey(item.category) || !excludedUncategorized.test(categoryKey(item.name)))
  ) : [];
  const scored = scoreRecommendationCandidates(
    eligibleCandidates.filter(item => item.hasRecipe), scoringConfig
  ).candidates;
  const withoutRecipes = eligibleCandidates.filter(item => !item.hasRecipe)
    .sort((a, b) => inside(a) - inside(b) ||
      dateOf(a).localeCompare(dateOf(b)) || dishKey(a.name).localeCompare(dishKey(b.name)));

  const ranked = scored.sort((a, b) => (
    inside(a) - inside(b) ||
    dateOf(a).localeCompare(dateOf(b)) ||
    (b.recommendationScoring.scores.inventory ?? 0) - (a.recommendationScoring.scores.inventory ?? 0) ||
    (b.recommendationScoring.scores.profitability ?? 0) - (a.recommendationScoring.scores.profitability ?? 0) ||
    dishKey(a.name).localeCompare(dishKey(b.name))
  ));

  function select(step, eligible, source = ranked) {
    if (tickets.length === cap) return;
    const pool = source.filter(eligible);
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
        ...verifiedDishTicketCopy(item),
        reason_selected: FEATURE_REASON,
      });
    }

    steps.push({ step, eligible: eligibleNames.size, added: tickets.length - before });
  }

  const uncategorizedMenu = menu.length > 0 && menu.every(item => !dishKey(item.category));
  const widenedCategory = item => addedCategories.has(categoryKey(item.category));
  const blankCategory = item => uncategorizedMenu && !dishKey(item.category);

  select('rotation', item => item.hasRecipe && item.normalCategory);
  select('categories', item => item.hasRecipe && widenedCategory(item));
  if (uncategorizedMenu) select('uncategorized', item => item.hasRecipe && blankCategory(item));

  select('recipe_free', item =>
    !item.hasRecipe && Number.isFinite(item.price) && item.price > 0 &&
    (item.normalCategory || widenedCategory(item) || blankCategory(item)), withoutRecipes
  );

  return { tickets, summary: { existing: saved.length, normal: normalCount, steps } };
}