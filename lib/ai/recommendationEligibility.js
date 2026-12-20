const normalize = value =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const PRIMARY_CATEGORIES = new Set([
  'entree',
  'entrees',
  'main',
  'mains',
  'main course',
  'main courses',
  'main dish',
  'main dishes',
  'dinner entrees',
  'lunch entrees',
  'signature entrees',
  'steak',
  'steaks',
  'steakhouse cuts',
  'seafood',
  'fish',
  'chicken',
  'beef',
  'pork',
  'pasta',
  'burger',
  'burgers',
  'signature burgers',
  'sandwich',
  'sandwiches',
  'signature sandwiches',
  'sandwich menu',
  'sandwiches menu',
  'handheld',
  'handhelds',
  'handheld menu',
  'handhelds menu',
  'pizza',
  'pizzas',
  'brick oven pizza',
  'flatbread',
  'flatbreads',
  'tacos',
  'burritos',
  'bowls',
  'south of the border',
  'entree salad',
  'entree salads',
  'breakfast',
  'breakfast entrees',
  'brunch',
]);

const SECONDARY_CATEGORIES = new Set([
  'appetizer',
  'appetizers',
  'starter',
  'starters',
  'signature starters',
  'appetizers and starters',
  'small plate',
  'small plates',
  'shareable',
  'shareables',
  'snack',
  'snacks',
  'salad',
  'salads',
  'soup',
  'soups',
  'soup and salad',
  'soups and salads',
  'oysters',
]);

const FORBIDDEN_CATEGORY = 
  /\b(?:kids?|children|childrens|junior|kiddie|desserts?|sweets?|beverages?|drinks?|cocktails?|beer|wine|sides?|add ons?|extras?|enhancements?|modifiers?|toppings?|butters?|sauces?|dressings?|condiments?|components?|ingredients?)\b/;

const FORBIDDEN_NAME =
  /\b(?:kids?|kiddie|children|childrens|junior|little ones)\b|^(?:side of|add|extra|choice of|your choice of)\b/;

const MODIFIER_ENDING =
  /\b(?:butter|sauce|dressing|aioli|gravy|glaze|cream|condiment)$/;

const MODIFIER_COLLECTION =
  /\b(?:butter|sauce|dressing|condiment) (?:trio|flight|sampler)$/;

const DISH_NAME_EVIDENCE =
  /\b(?:steaks?|filet|ribeye|tenderloin|chicken|turkey|duck|beef|pork|lamb|salmon|tuna|shrimp|lobster|halibut|fish|scallops|burger|sandwich|pasta|spaghetti|linguine|ravioli|pizza|flatbread|tacos?|burrito|bowl|salad|soup|risotto|bread|noodles|dumplings|potatoes|vegetables)\b/;

function isLikelyStandaloneModifier(name) {
  if (MODIFIER_COLLECTION.test(name)) {
    return true;
  }

  return (
    MODIFIER_ENDING.test(name) &&
    !DISH_NAME_EVIDENCE.test(name)
  );
}

export function classifyRecommendationDish(item) {
  const name = normalize(item?.name);
  const category = normalize(item?.category);

  if (!name) {
    return {
      eligible: false,
      tier: 'excluded',
      reason: 'missing_name',
    };
  }

    if (
    FORBIDDEN_NAME.test(name) ||
    FORBIDDEN_CATEGORY.test(category) ||
    isLikelyStandaloneModifier(name)
    ) {
    return {
      eligible: false,
      tier: 'excluded',
      reason: 'excluded_item',
    };
  }

  if (
    !Number.isFinite(Number(item?.price)) ||
    Number(item.price) <= 0
  ) {
    return {
      eligible: false,
      tier: 'excluded',
      reason: 'missing_price',
    };
  }

  if (PRIMARY_CATEGORIES.has(category)) {
    return {
      eligible: true,
      tier: 'primary',
      reason: 'primary_category',
    };
  }

  if (SECONDARY_CATEGORIES.has(category)) {
    return {
      eligible: true,
      tier: 'secondary',
      reason: 'secondary_category',
    };
  }

  return {
    eligible: false,
    tier: 'unclassified',
    reason: category
      ? 'unrecognized_category'
      : 'missing_category',
  };
}

export function isEligibleRecommendationDish(item) {
  return classifyRecommendationDish(item).tier === 'primary';
}

const recommendationTitleKey = value =>
  String(value ?? '').trim().toLowerCase();

export function validateRecommendationTickets(
  tickets,
  menu,
  {
    primaryOnly = false,
    reservedTitles = [],
  } = {}
) {
  const menuByTitle = new Map();

  for (const item of menu || []) {
    const key = recommendationTitleKey(item.name);

    if (!key) continue;

    const matches = menuByTitle.get(key) || [];
    matches.push(item);
    menuByTitle.set(key, matches);
  }

  const used = new Set(
    reservedTitles.map(recommendationTitleKey)
  );

  const accepted = [];
  const rejected = [];

  for (const ticket of tickets || []) {
    const key = recommendationTitleKey(ticket?.title);
    const matches = menuByTitle.get(key) || [];

    let reason = null;

    if (!key) {
      reason = 'missing_title';
    } else if (used.has(key)) {
      reason = 'duplicate_recommendation';
    } else if (!matches.length) {
      reason = 'not_on_active_menu';
    } else if (matches.length !== 1) {
      reason = 'ambiguous_menu_item';
    } else {
      const eligibility =
        classifyRecommendationDish(matches[0]);

      if (!eligibility.eligible) {
        reason = eligibility.reason;
      } else if (
        primaryOnly &&
        eligibility.tier !== 'primary'
      ) {
        reason = 'not_primary_dish';
      }
    }

    if (reason) {
      rejected.push({
        title: ticket?.title ?? null,
        reason,
      });

      continue;
    }

    used.add(key);
    accepted.push(ticket);
  }

  return { accepted, rejected };
}