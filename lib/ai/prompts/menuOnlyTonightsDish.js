
export function buildMenuOnlyPrompt(
  menuItems,
  history,
  dayOfWeek,
  currentDate
) {
  const menu = menuItems.map(item => ({
    name: item.name,
    category: item.category,
    price: Number.isFinite(item.price) ? item.price : null,
    description: item.description || null,
  }));

  return `You are OptiMenu's restaurant menu analyst.

Today is ${dayOfWeek}, ${currentDate}.

The restaurant has no verified inventory, profitability, or
POS sales data available for recommendation scoring.

Evaluate EVERY dish in the eligible menu supplied below.
Select exactly three different dishes for menu appeal
and variety, using the documented menu descriptions.

SELECTION

- Consider the entire menu, not just its first entries.
- Do not favor dishes based on alphabetical order.
- Choose different dish families and primary proteins.
- Avoid kids' dishes.
- Avoid recently recommended dishes when alternatives exist.
- Never invent ingredients or preparation details.
- If three distinct suitable dishes exist, select three.

RECENT HISTORY
${JSON.stringify(history, null, 2)}

ELIGIBLE MENU
${JSON.stringify(menu, null, 2)}

WRITING REQUIREMENTS

reason_selected:
- Write a short menu-feature reason focused on variety
  or a documented characteristic of the dish.
- Avoid profitability, inventory, sales and popularity claims.

description:
- Write one complete sentence of 10–18 words.
- Describe only ingredients and preparation supported
  by the supplied menu description.
- Do not end with an incomplete phrase.

talking_point:
- Write one natural sentence of 12–18 words, never exceeding 20.
- Lead with the most distinctive documented feature of the dish.
- Avoid lengthy introductory phrases and unnecessary adjectives.
- Make it sound like a server speaking to a guest.
- Highlight a distinctive, documented feature.
- Do not mention finances, inventory, or scoring.
- Do not end with an incomplete phrase.

OUTPUT

Return only valid JSON:
{
  "recommendations": [
    {
      "title": "Exact menu item name",
      "type": "feature",
      "priority": 1,
      "reason_selected": "Menu-feature rationale grounded in the menu",
      "description": "Appealing description grounded in the menu",
      "talking_point": "Natural guest-facing recommendation grounded in the menu"
    }
  ]
}

All three recommendations must use type "feature".
Avoid financial claims in all fields.
Return exactly three recommendations when possible.
Do not include commentary outside JSON.`;
}
