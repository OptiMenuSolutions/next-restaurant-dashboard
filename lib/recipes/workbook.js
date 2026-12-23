import { normalizeUnit, UNITS } from './compile.js';

// Read stored Excel values without evaluating formulas,
// executing macros, or resolving external workbook links.
export function readWorkbookCell(value) {
  if (value == null) return null;

  if (typeof value === 'string') {
    return value.trim();
  }

  if (
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }

  if (typeof value === 'object') {
    if (
      'formula' in value ||
      'sharedFormula' in value
    ) {
      return readWorkbookCell(value.result);
    }

    if ('error' in value) {
      return null;
    }

    if (Array.isArray(value.richText)) {
      return value.richText
        .map(part => part.text || '')
        .join('')
        .trim();
    }

    if (typeof value.text === 'string') {
      return value.text.trim();
    }
  }

  return null;
}

const cell = (sheet, address) =>
  readWorkbookCell(sheet.getCell(address).value);

const label = value =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');

function positiveNumber(value) {
  if (
    typeof value !== 'number' &&
    typeof value !== 'string'
  ) {
    return null;
  }

  if (typeof value === 'string' && !value.trim()) {
    return null;
  }

  const number = Number(value);

  return Number.isFinite(number) && number > 0
    ? number
    : null;
}

// A plain "OZ" in an external costing sheet does not
// necessarily distinguish weight from volume.
export function normalizeWorkbookUnit(value) {
  const raw = String(value ?? '')
    .trim()
    .replace(/^1\s+/, '');

  if (!raw) return '';

  if (/^(oz|ounce|ounces)$/i.test(raw)) {
    return '';
  }

  const normalized = normalizeUnit(raw);

  return UNITS.includes(normalized)
    ? normalized
    : '';
}

// Recognize this recipe-costing layout using its actual
// column labels, not its filename or restaurant name.
export function isCostingRecipeSheet(sheet) {
  return (
    label(cell(sheet, 'A5')) === 'recipe name' &&
    label(cell(sheet, 'A6')) === 'category' &&
    label(cell(sheet, 'A7')) === 'recipe' &&
    label(cell(sheet, 'E7')) === 'single quantity unit' &&
    label(cell(sheet, 'G7')) === 'portion quantity' &&
    label(cell(sheet, 'F38')) === 'total cost:'
  );
}

export function extractCostingRecipe(sheet) {
  if (!isCostingRecipeSheet(sheet)) {
    return null;
  }

  const name = String(
    cell(sheet, 'B5') ?? ''
  ).trim();

  const category = String(
    cell(sheet, 'B6') ?? ''
  ).trim();

  // Empty recipe templates are not real recipes.
  if (!name || name === '-') {
    return null;
  }

  const kind =
    label(category) === 'batch'
      ? 'prep'
      : 'dish';

  const reportedYield = positiveNumber(
    cell(sheet, 'J5')
  );

  const reportedYieldUnit = String(
    cell(sheet, 'K5') ?? ''
  ).trim();

  const yieldUnit = normalizeWorkbookUnit(
    reportedYieldUnit
  );

  const notes = [
    `Source worksheet: ${sheet.name}.`,
    `Source category: ${category || 'Not specified'}.`,
  ];

  if (reportedYield !== null) {
    notes.push(
      `Portions / yield: ${reportedYield}` +
      ` ${reportedYieldUnit || '(unit unspecified)'}.`
    );
  }

  if (
    kind === 'prep' &&
    (!reportedYield || !yieldUnit)
  ) {
    notes.push(
      'Finished batch yield or yield unit requires confirmation.'
    );
  }

  if (
    kind === 'dish' &&
    reportedYield !== 1
  ) {
    notes.push(
      'Confirm the recipe amounts represent one serving.'
    );
  }

  const lines = [];

  // Ingredient rows are located between the recipe
  // table header and the total-cost row.
  for (let row = 8; row <= 37; row += 1) {
    const ingredient = String(
      cell(sheet, `A${row}`) ?? ''
    ).trim();

    if (!ingredient || ingredient === '-') {
      continue;
    }

    const rawUnit = String(
      cell(sheet, `E${row}`) ?? ''
    ).trim();

    const quantity = positiveNumber(
      cell(sheet, `G${row}`)
    );

    const unit = normalizeWorkbookUnit(rawUnit);

    lines.push({
      name: ingredient,
      quantity,
      unit,
      component: kind === 'prep'
        ? name
        : 'Recipe',
      source_unit: rawUnit || null,
      source_row: row,
    });
  }

  if (!lines.length) {
    return null;
  }

  return {
    kind,
    name,
    notes: notes.join(' '),
    source_sheet: sheet.name,
    source_category: category,
    reported_yield: reportedYield,
    reported_yield_unit: reportedYieldUnit || null,

    draft: {
      yield_quantity: kind === 'prep'
        ? reportedYield
        : null,

      yield_unit: kind === 'prep'
        ? yieldUnit
        : '',

      lines,
    },
  };
}

export function extractCostingWorkbook(workbook) {
  return workbook.worksheets
    .map(extractCostingRecipe)
    .filter(Boolean);
}