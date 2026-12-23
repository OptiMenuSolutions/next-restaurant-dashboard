import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';

import {
  readWorkbookCell,
  normalizeWorkbookUnit,
  extractCostingWorkbook,
} from '../lib/recipes/workbook.js';

function addRecipeSheet(
  workbook,
  sheetName,
  recipeName,
  category
) {
  const sheet = workbook.addWorksheet(sheetName);

  sheet.getCell('A5').value = 'Recipe Name';
  sheet.getCell('B5').value = recipeName;
  sheet.getCell('A6').value = 'Category';
  sheet.getCell('B6').value = category;
  sheet.getCell('A7').value = 'Recipe';

  sheet.getCell('E7').value =
    'Single Quantity Unit';

  sheet.getCell('G7').value =
    'Portion Quantity';

  sheet.getCell('F38').value =
    'TOTAL COST:';

  return sheet;
}

test('formula cells return cached results', () => {
  assert.equal(
    readWorkbookCell({
      formula: 'A1+B1',
      result: 25,
    }),
    25
  );
});

test('shared formulas return cached results', () => {
  assert.equal(
    readWorkbookCell({
      sharedFormula: 'A1',
      result: '1 OZ-fl',
    }),
    '1 OZ-fl'
  );
});

test('formulas without results remain unknown', () => {
  assert.equal(
    readWorkbookCell({
      formula: 'A1+B1',
    }),
    null
  );
});

test('formula errors remain unknown', () => {
  assert.equal(
    readWorkbookCell({
      formula: 'A1/B1',
      result: { error: '#DIV/0!' },
    }),
    null
  );
});

test('weight and volume units remain distinct', () => {
  assert.equal(
    normalizeWorkbookUnit('1 OZ-wt'),
    'oz'
  );

  assert.equal(
    normalizeWorkbookUnit('1 OZ-fl'),
    'fl oz'
  );

  assert.equal(
    normalizeWorkbookUnit('1 EA'),
    'each'
  );
});

test('ambiguous ounces do not default to weight', () => {
  assert.equal(
    normalizeWorkbookUnit('1 OZ'),
    ''
  );
});

test('multiple worksheets produce multiple recipes', () => {
  const workbook = new ExcelJS.Workbook();

  const prep = addRecipeSheet(
    workbook,
    'Recipe 1',
    'Sriracha Aioli',
    'Batch'
  );

  prep.getCell('J5').value = 20;

  prep.getCell('A8').value = 'Sriracha';

  prep.getCell('E8').value = {
    formula: '"1 OZ-fl"',
    result: '1 OZ-fl',
  };

  prep.getCell('G8').value = 4;

  prep.getCell('A9').value = 'Mayonnaise';
  prep.getCell('E9').value = '1 OZ-fl';
  prep.getCell('G9').value = 16;

  const dish = addRecipeSheet(
    workbook,
    'Recipe 2',
    'Ahi Tuna',
    'Shareables'
  );

  dish.getCell('J5').value = 1;
  dish.getCell('A8').value = 'Tuna';
  dish.getCell('E8').value = '1 OZ-wt';
  dish.getCell('G8').value = 3;

  const recipes =
    extractCostingWorkbook(workbook);

  assert.equal(recipes.length, 2);
  assert.equal(recipes[0].kind, 'prep');
  assert.equal(recipes[1].kind, 'dish');

  assert.equal(
    recipes[0].draft.yield_quantity,
    20
  );

  assert.equal(
    recipes[0].draft.yield_unit,
    ''
  );

  assert.equal(
    recipes[0].draft.lines[0].quantity,
    4
  );

  assert.equal(
    recipes[0].draft.lines[0].unit,
    'fl oz'
  );
});

test('summary and blank worksheets are ignored', () => {
  const workbook = new ExcelJS.Workbook();

  workbook.addWorksheet('Summary');
  workbook.addWorksheet('Ingredient List');

  addRecipeSheet(
    workbook,
    'Unused recipe',
    '-',
    '-'
  );

  assert.deepEqual(
    extractCostingWorkbook(workbook),
    []
  );
});

test('missing quantities and units remain unresolved', () => {
  const workbook = new ExcelJS.Workbook();

  const sheet = addRecipeSheet(
    workbook,
    'Recipe 1',
    'Sauce',
    'Batch'
  );

  sheet.getCell('A8').value = 'Butter';
  sheet.getCell('G8').value = 0;

  const [recipe] =
    extractCostingWorkbook(workbook);

  assert.equal(
    recipe.draft.lines[0].quantity,
    null
  );

  assert.equal(
    recipe.draft.lines[0].unit,
    ''
  );
});