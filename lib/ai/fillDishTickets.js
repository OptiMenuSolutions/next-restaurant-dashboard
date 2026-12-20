import { scoreRecommendationCandidates } from './recommendationScoring.js';
import { FEATURE_REASON, verifiedDishTicketCopy } from './dishTicketCopy.js';
import { classifyRecommendationDish } from './recommendationEligibility.js';

const dishKey = value => String(value ?? '').trim().toLowerCase();

export function missingDishCategories(activeMenu) {
  return activeMenu.filter(item => !dishKey(item.category));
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

  const eligibleCandidates = tickets.length < cap
    ? candidates.filter(item =>
        classifyRecommendationDish(item).eligible
      )
    : [];
  const projectionMode = eligibleCandidates.some(
    item => item.demandSource === 'projection'
  );

  const scored = scoreRecommendationCandidates(
    projectionMode
      ? eligibleCandidates
      : eligibleCandidates.filter(item => item.hasRecipe),
    scoringConfig
  ).candidates;

  const compareRotation = (a, b) =>
    inside(a) - inside(b) ||
    dateOf(a).localeCompare(dateOf(b));

  const compareProjectedScore = (a, b) =>
    projectionMode
      ? (b.recommendationScoring?.totalScore ?? 0) -
        (a.recommendationScoring?.totalScore ?? 0)
      : 0;

  const withoutRecipes = (
    projectionMode ? scored : eligibleCandidates
  )
    .filter(item => !item.hasRecipe)
    .sort((a, b) =>
      compareRotation(a, b) ||
      compareProjectedScore(a, b) ||
      dishKey(a.name).localeCompare(dishKey(b.name))
    );

  const ranked = scored
    .filter(item => item.hasRecipe)
    .sort((a, b) =>
      compareRotation(a, b) ||
      compareProjectedScore(a, b) ||
      (b.recommendationScoring.scores.inventory ?? 0) -
        (a.recommendationScoring.scores.inventory ?? 0) ||
      (b.recommendationScoring.scores.profitability ?? 0) -
        (a.recommendationScoring.scores.profitability ?? 0) ||
      dishKey(a.name).localeCompare(dishKey(b.name))
    );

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

const primaryCategory = item =>
  classifyRecommendationDish(item).tier === 'primary';

const secondaryCategory = item =>
  classifyRecommendationDish(item).tier === 'secondary';

select(
  'rotation',
  item => item.hasRecipe && primaryCategory(item)
);

select(
  'recipe_free',
  item => !item.hasRecipe && primaryCategory(item),
  withoutRecipes
);

select(
  'categories',
  item => item.hasRecipe && secondaryCategory(item)
);

select(
  'recipe_free',
  item => !item.hasRecipe && secondaryCategory(item),
  withoutRecipes
);

  return { tickets, summary: { existing: saved.length, normal: normalCount, steps } };
}