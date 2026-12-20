import { hasUsableWasteDate } from './recommendationWaste.js';
import {
  getRecommendationDemandUnits,
} from './recommendationDemand.js';

export const DEFAULT_RECOMMENDATION_CONFIG = Object.freeze({
  inventoryWeight: 40,
  profitabilityWeight: 35,
  salesWeight: 25,
  shortlistSize: 12,
});

export function validateRecommendationConfig(input = {}) {
  const config = {
    ...DEFAULT_RECOMMENDATION_CONFIG,
    ...input,
  };

  const weights = [
    config.inventoryWeight,
    config.profitabilityWeight,
    config.salesWeight,
  ];

  if (
    weights.some(value =>
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value < 0 ||
      value > 100
    ) ||
    Math.abs(weights.reduce((sum, value) => sum + value, 0) - 100) > 0.000001
  ) {
    throw new Error('Recommendation weights must total 100%.');
  }

  if (
    !Number.isInteger(config.shortlistSize) ||
    config.shortlistSize < 3 ||
    config.shortlistSize > 25
  ) {
    throw new Error('Shortlist size must be between 3 and 25.');
  }

  return config;
}

function normalize(value, minimum, maximum) {
  if (!Number.isFinite(value)) return null;

  if (maximum <= minimum) {
    return 100;
  }

  return Math.max(
    0,
    Math.min(100, ((value - minimum) / (maximum - minimum)) * 100)
  );
}

function round(value) {
  return Math.round(value * 10) / 10;
}

export function scoreRecommendationCandidates(
  menuItems,
  inputConfig = DEFAULT_RECOMMENDATION_CONFIG
) {
  const config = validateRecommendationConfig(inputConfig);
  const items = Array.isArray(menuItems) ? menuItems : [];

  const profitValues = items
    .map(item => item.marginDollars)
    .filter(Number.isFinite);

  const marginValues = items
    .map(item => item.margin)
    .filter(Number.isFinite);

  const projectedMode = items.some(
    item => item.demandSource === 'projection'
  );

  const demandFor = item => {
    // Keep the entire scoring pool on one comparable
    // demand measurement.
    if (
      projectedMode &&
      item.demandSource !== 'projection'
    ) {
      return null;
    }

    return getRecommendationDemandUnits(item);
  };

  const salesValues = items
    .map(demandFor)
    .filter(value => value !== null);

  const range = values => ({
    min: Math.min(...values),
    max: Math.max(...values),
  });

  const profitRange = profitValues.length ? range(profitValues) : null;
  const marginRange = marginValues.length ? range(marginValues) : null;
  const salesRange = salesValues.length ? range(salesValues) : null;

  const availableCategories = {
    inventory: items.some(item =>
      (item.expiringIngredients || []).some(ingredient =>
        hasUsableWasteDate(ingredient) &&
        ingredient.daysLeft <= 5 &&
        ingredient.ingredientId != null
      )
    ),
    profitability: items.some(item =>
      Number.isFinite(item.margin) &&
      Number.isFinite(item.marginDollars)
    ),
    sales: salesValues.some(value => value > 0),
  };

  const configuredWeights = {
    inventory: config.inventoryWeight,
    profitability: config.profitabilityWeight,
    sales: config.salesWeight,
  };

  const availableWeight = Object.entries(availableCategories)
    .reduce(
      (sum, [key, available]) =>
        sum + (available ? configuredWeights[key] : 0),
      0
    );

  const scored = items.map(item => {
    const expiring = (item.expiringIngredients || [])
      .filter(ingredient =>
        hasUsableWasteDate(ingredient) &&
        ingredient.daysLeft <= 5
      );

    const distinctIngredients = [
      ...new Map(
        expiring
          .filter(ingredient => ingredient.ingredientId != null)
          .map(ingredient => [
            String(ingredient.ingredientId),
            ingredient,
          ])
      ).values(),
    ];

    // The most urgent verified ingredient drives the urgency score.
    // Multiple dishes sharing that ingredient do not create
    // independent inventory opportunities.
    const inventoryScore = distinctIngredients.length
      ? Math.max(
          ...distinctIngredients.map(ingredient =>
            ((6 - Math.max(1, ingredient.daysLeft)) / 5) * 100
          )
        )
      : null;

    const hasVerifiedProfit =
      Number.isFinite(item.margin) &&
      Number.isFinite(item.marginDollars);

    const profitabilityScore = hasVerifiedProfit &&
      profitRange &&
      marginRange
      ? (
          normalize(
            item.marginDollars,
            profitRange.min,
            profitRange.max
          ) +
          normalize(
            item.margin,
            marginRange.min,
            marginRange.max
          )
        ) / 2
      : null;

    const demandUnits = demandFor(item);

    const salesScore =
      demandUnits === null || !salesRange
        ? null
        : demandUnits === 0
          ? 0
          : normalize(
              demandUnits,
              salesRange.min,
              salesRange.max
            );

    const scores = {
      inventory: inventoryScore,
      profitability: profitabilityScore,
      sales: salesScore,
    };

    const effectiveWeights = {};
    const contributions = {};

    for (const key of Object.keys(scores)) {
      effectiveWeights[key] =
        !availableCategories[key] || availableWeight === 0
          ? 0
          : (configuredWeights[key] / availableWeight) * 100;

      // Missing evidence never earns points.
      // A missing category is redistributed only when the
      // entire restaurant lacks that category of data.
      contributions[key] =
        (scores[key] ?? 0) * effectiveWeights[key] / 100;
    }

    const hasOperationalData = Object.values(scores)
      .some(value => value !== null);

    const totalScore = availableWeight > 0
      ? Object.values(contributions)
          .reduce((sum, value) => sum + value, 0)
      : null;

    return {
      ...item,
      recommendationScoring: {
        scores: Object.fromEntries(
          Object.entries(scores).map(([key, value]) => [
            key,
            value === null ? null : round(value),
          ])
        ),
        effectiveWeights: Object.fromEntries(
          Object.entries(effectiveWeights).map(([key, value]) => [
            key,
            round(value),
          ])
        ),
        contributions: Object.fromEntries(
          Object.entries(contributions).map(([key, value]) => [
            key,
            round(value),
          ])
        ),
        totalScore: totalScore === null
          ? null
          : round(totalScore),
        mode: hasOperationalData ? 'data-backed' : 'menu-only',
        expiringIngredientIds: distinctIngredients.map(
          ingredient => String(ingredient.ingredientId)
        ),
      },
    };
  });

  scored.sort((a, b) => {
    const aScore = a.recommendationScoring.totalScore;
    const bScore = b.recommendationScoring.totalScore;

    if (aScore === null && bScore !== null) return 1;
    if (bScore === null && aScore !== null) return -1;

    return (
      (bScore ?? 0) - (aScore ?? 0) ||
      a.name.localeCompare(b.name)
    );
  });

  return {
    config,
    candidates: scored,
    shortlist: scored.slice(0, config.shortlistSize),
  };
}

export function prepareRecommendationPool(
  eligibleMenu,
  inputConfig = {}
) {
  const config = validateRecommendationConfig(inputConfig);

  const recipeEnriched = eligibleMenu.filter(
    item =>
      item.hasRecipe ||
      (
        item.demandSource === 'projection' &&
        Number.isFinite(item.projectedUnits)
      )
  );

  const operationalScoring = scoreRecommendationCandidates(
    recipeEnriched,
    config
  );

  const menuOnly = operationalScoring.candidates.every(
    item => item.recommendationScoring.totalScore === null
  );

  if (!menuOnly) {
    return {
      menuOnly: false,
      safeEnriched: recipeEnriched,
      scoring: operationalScoring,
      candidates: operationalScoring.shortlist,
    };
  }

  const menuOnlyItems = eligibleMenu.map(item => ({
    ...item,
    margin: null,
    marginDollars: null,
    qty7d: null,
    projectedUnits: null,
    demandSource: null,
    expiringIngredients: [],
  }));

  const menuOnlyScoring = scoreRecommendationCandidates(
    menuOnlyItems,
    config
  );

  return {
    menuOnly: true,
    safeEnriched: menuOnlyItems,
    scoring: menuOnlyScoring,
    candidates: menuOnlyScoring.candidates,
  };
}