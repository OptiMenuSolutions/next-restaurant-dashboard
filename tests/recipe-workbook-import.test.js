import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';

import {
  extractWorkbookRecipes,
  resolveWorkbookPrepLines,
} from '../lib/recipes/workbookImport.js';

const headers = [
  'recipe type',
  'recipe name',
  'batch yield',
  'yield unit',
  'part of plate',
  'ingredient or batch prep',
  'quantity',
  'unit',
  'notes',
];

function recipe(name, kind = 'prep') {
  return {
    kind,
    name,
    notes: '',
    draft: {
      yield_quantity: 20,
      yield_unit: 'fl oz',
      lines: [
        {
          name: 'Mayonnaise',
          quantity: 16,
          unit: 'fl oz',
          component: name,
        },
      ],
    },
  };
}

function options(overrides = {}) {
  return {
    templateHeaders: headers,

    parseTemplate: buffer => {
      const row = buffer
        .toString('utf8')
        .split('\n')[1]
        .split(',');

      return [
        recipe(row[1].replace(/^"|"$/g, '')),
      ];
    },

    extractSection: async () => {
      throw new Error('Unexpected AI extraction.');
    },

    ...overrides,
  };
}

function addTemplate(
  workbook,
  sheetName,
  recipeName
) {
  const sheet = workbook.addWorksheet(sheetName);

  sheet.addRow(headers);

  sheet.addRow([
    'batch',
    recipeName,
    20,
    'fl oz',
    'Sauce',
    'Mayonnaise',
    16,
    'fl oz',
    '',
  ]);

  return sheet;
}

function addCostingSheet(
  workbook,
  name = 'House Sauce'
) {
  const sheet = workbook.addWorksheet('Costing');

  sheet.getCell('A5').value = 'Recipe Name';
  sheet.getCell('B5').value = name;
  sheet.getCell('A6').value = 'Category';
  sheet.getCell('B6').value = 'Batch';
  sheet.getCell('A7').value = 'Recipe';
  sheet.getCell('E7').value = 'Single Quantity Unit';
  sheet.getCell('G7').value = 'Portion Quantity';
  sheet.getCell('F38').value = 'TOTAL COST:';

  sheet.getCell('J5').value = 20;
  sheet.getCell('K5').value = 'OZ-fl';
  sheet.getCell('A8').value = 'Mayonnaise';
  sheet.getCell('E8').value = '1 OZ-fl';
  sheet.getCell('G8').value = 16;

  return sheet;
}

test('a single exact formula-free template retains automatic validation eligibility', async () => {
  const workbook = new ExcelJS.Workbook();

  addTemplate(workbook, 'Recipes', 'House Sauce');

  const result = await extractWorkbookRecipes(
    workbook,
    options()
  );

  assert.equal(
    result.method,
    'structured_template'
  );

  assert.equal(result.items.length, 1);
});

test('a template containing formulas requires review', async () => {
  const workbook = new ExcelJS.Workbook();

  const sheet = addTemplate(
    workbook,
    'Recipes',
    'House Sauce'
  );

  sheet.getCell('G2').value = {
    formula: '8+8',
    result: 16,
  };

  const result = await extractWorkbookRecipes(
    workbook,
    options()
  );

  assert.equal(result.method, 'costing_workbook');
});

test('multiple template worksheets require review', async () => {
  const workbook = new ExcelJS.Workbook();

  addTemplate(workbook, 'Sauce 1', 'House Sauce');
  addTemplate(workbook, 'Sauce 2', 'Spicy Sauce');

  const result = await extractWorkbookRecipes(
    workbook,
    options()
  );

  assert.equal(result.method, 'costing_workbook');
  assert.equal(result.items.length, 2);
});

test('recognized costing recipes never call AI extraction', async () => {
  const workbook = new ExcelJS.Workbook();

  addCostingSheet(workbook);

  const result = await extractWorkbookRecipes(
    workbook,
    options()
  );

  assert.equal(result.method, 'costing_workbook');
  assert.equal(result.items.length, 1);

  assert.equal(
    result.workbook_review.genericSections,
    0
  );
});

test('unfamiliar worksheets use generic extraction and require review', async () => {
  const workbook = new ExcelJS.Workbook();

  workbook.addWorksheet('Unfamiliar Layout')
    .getCell('A1').value = 'House Sauce Recipe';

  let calls = 0;

  const result = await extractWorkbookRecipes(
    workbook,
    options({
      extractSection: async text => {
        calls += 1;

        assert.ok(
          text.includes('Unfamiliar Layout')
        );

        return [recipe('House Sauce')];
      },
    })
  );

  assert.equal(calls, 1);
  assert.equal(result.method, 'workbook_extraction');
  assert.equal(result.items.length, 1);
});

test('mixed recognized and unfamiliar layouts preserve both sets of recipes', async () => {
  const workbook = new ExcelJS.Workbook();

  addCostingSheet(workbook, 'House Sauce');

  workbook.addWorksheet('Other Recipes')
    .getCell('A1').value = 'Spicy Sauce';

  const result = await extractWorkbookRecipes(
    workbook,
    options({
      extractSection: async () => [
        recipe('Spicy Sauce'),
      ],
    })
  );

  assert.equal(result.method, 'workbook_extraction');

  assert.deepEqual(
    result.items.map(item => item.name),
    ['House Sauce', 'Spicy Sauce']
  );
});

test('an empty generic result does not discard recognized recipes', async () => {
  const workbook = new ExcelJS.Workbook();

  addCostingSheet(workbook);

  workbook.addWorksheet('Other Information')
    .getCell('A1').value = 'Restaurant information';

  const result = await extractWorkbookRecipes(
    workbook,
    options({
      extractSection: async () => [],
    })
  );

  assert.equal(result.items.length, 1);
});

test('duplicate recipes of the same kind are rejected', async () => {
  const workbook = new ExcelJS.Workbook();

  addCostingSheet(workbook, 'House Sauce');

  workbook.addWorksheet('Other Recipes')
    .getCell('A1').value = 'House Sauce';

  await assert.rejects(
    extractWorkbookRecipes(
      workbook,
      options({
        extractSection: async () => [
          recipe('House Sauce'),
        ],
      })
    ),
    /Duplicate recipe/
  );
});

test('a dish and a batch may share the same name', async () => {
  const workbook = new ExcelJS.Workbook();

  addCostingSheet(workbook, 'House Sauce');

  workbook.addWorksheet('Other Recipes')
    .getCell('A1').value = 'House Sauce';

  const result = await extractWorkbookRecipes(
    workbook,
    options({
      extractSection: async () => [
        recipe('House Sauce', 'dish'),
      ],
    })
  );

  assert.equal(result.items.length, 2);
});

test('extraction failures never return partial results', async () => {
  const workbook = new ExcelJS.Workbook();

  addCostingSheet(workbook);

  workbook.addWorksheet('Other Recipes')
    .getCell('A1').value = 'Additional recipes';

  await assert.rejects(
    extractWorkbookRecipes(
      workbook,
      options({
        extractSection: async () => {
          throw new Error('Provider unavailable');
        },
      })
    ),
    /Provider unavailable/
  );
});

test('workbooks containing no recipes fail visibly', async () => {
  const workbook = new ExcelJS.Workbook();

  workbook.addWorksheet('Information')
    .getCell('A1').value = 'No recipes here';

  await assert.rejects(
    extractWorkbookRecipes(
      workbook,
      options({
        extractSection: async () => [],
      })
    ),
    /No recipes were found/
  );
});

test('manually assigned dishes retain exact batch references', () => {
  const lines = resolveWorkbookPrepLines(
    [
      {
        name: '  Sriracha Aioli ',
        quantity: 1,
        unit: 'fl oz',
      },
    ],
    [
      {
        id: 'prep-1',
        kind: 'prep',
        name: 'Sriracha Aioli',
      },
    ],
    'dish-1'
  );

  assert.equal(lines[0].prep_id, 'prep-1');
  assert.equal(lines[0].ingredient_id, null);
  assert.equal(lines[0].quantity, 1);
});

test('workbook lines cannot assign arbitrary ingredient or prep IDs', () => {
  const lines = resolveWorkbookPrepLines(
    [
      {
        name: 'Salt',
        ingredient_id: 'unverified-ingredient',
        prep_id: 'unverified-prep',
        unit: 'oz',
        quantity: 1,
      },
    ],
    [],
    'dish-1'
  );

  assert.equal(lines[0].prep_id, null);
  assert.equal(lines[0].ingredient_id, null);
});

test('ambiguous batch references require review', () => {
  const lines = resolveWorkbookPrepLines(
    [
      {
        name: 'House Sauce',
        quantity: 1,
        unit: 'fl oz',
      },
    ],
    [
      {
        id: 'prep-1',
        name: 'House Sauce',
        kind: 'prep',
      },
      {
        id: 'prep-2',
        name: 'House Sauce',
        kind: 'prep',
      },
    ],
    'dish-1'
  );

  assert.equal(lines[0].prep_id, null);
  assert.equal(lines[0].unit, '');
});