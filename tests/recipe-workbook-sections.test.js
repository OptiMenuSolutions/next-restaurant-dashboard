import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';

import {
  buildWorkbookSections,
  WORKBOOK_SECTION_LIMITS,
} from '../lib/recipes/workbookSections.js';

test('unfamiliar worksheet layouts retain cell coordinates', () => {
  const workbook = new ExcelJS.Workbook();

  const sheet = workbook.addWorksheet('House Sauce');

  sheet.getCell('A1').value = 'House Sauce';
  sheet.getCell('B4').value = 'Mayonnaise';
  sheet.getCell('C4').value = 16;
  sheet.getCell('D4').value = 'fl oz';

  const result = buildWorkbookSections(workbook);

  assert.equal(result.sections.length, 1);

  const section = JSON.parse(result.sections[0]);

  assert.equal(section.worksheet, 'House Sauce');

  assert.deepEqual(section.rows[1], {
    row: 4,
    cells: [
      {
        cell: 'B4',
        column: 2,
        value: 'Mayonnaise',
      },
      {
        cell: 'C4',
        column: 3,
        value: 16,
      },
      {
        cell: 'D4',
        column: 4,
        value: 'fl oz',
      },
    ],
  });
});

test('cached formula values are retained', () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Sauce');

  sheet.getCell('A1').value = {
    formula: '5+5',
    result: 10,
  };

  const result = buildWorkbookSections(workbook);
  const section = JSON.parse(result.sections[0]);

  assert.equal(
    section.rows[0].cells[0].value,
    10
  );

  assert.ok(!result.sections[0].includes('5+5'));
});

test('missing formula results are explicitly identified', () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Sauce');

  sheet.getCell('A1').value = {
    formula: '5+5',
  };

  const result = buildWorkbookSections(workbook);
  const section = JSON.parse(result.sections[0]);

  assert.equal(
    section.rows[0].cells[0].value,
    null
  );

  assert.equal(
    section.rows[0].cells[0].unavailable_formula_result,
    true
  );
});

test('zero quantities are preserved rather than omitted', () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Sauce');

  sheet.getCell('A1').value = 0;

  const result = buildWorkbookSections(workbook);
  const section = JSON.parse(result.sections[0]);

  assert.equal(
    section.rows[0].cells[0].value,
    0
  );
});

test('hidden worksheets are reported and excluded', () => {
  const workbook = new ExcelJS.Workbook();

  workbook.addWorksheet('Visible')
    .getCell('A1').value = 'Recipe';

  const hidden = workbook.addWorksheet('Lookup');

  hidden.state = 'hidden';
  hidden.getCell('A1').value = 'Private lookup';

  const result = buildWorkbookSections(workbook);

  assert.deepEqual(result.skipped, [
    {
      sheet: 'Lookup',
      reason: 'hidden_worksheet',
    },
  ]);

  assert.ok(
    !result.sections.join('').includes('Private lookup')
  );
});

test('recognized costing sheets are not extracted twice', () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Recipe');

  sheet.getCell('A5').value = 'Recipe Name';
  sheet.getCell('A6').value = 'Category';
  sheet.getCell('A7').value = 'Recipe';
  sheet.getCell('E7').value = 'Single Quantity Unit';
  sheet.getCell('G7').value = 'Portion Quantity';
  sheet.getCell('F38').value = 'TOTAL COST:';

  const result = buildWorkbookSections(workbook);

  assert.equal(result.sections.length, 0);

  assert.equal(
    result.skipped[0].reason,
    'recognized_costing_layout'
  );
});

test('blank worksheets are excluded', () => {
  const workbook = new ExcelJS.Workbook();

  workbook.addWorksheet('Blank');

  const result = buildWorkbookSections(workbook);

  assert.equal(result.sections.length, 0);

  assert.equal(
    result.skipped[0].reason,
    'empty_worksheet'
  );
});

test('oversized worksheets fail instead of truncating', () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Recipe');

  sheet.getCell('A1').value = 'Ingredient';

  assert.throws(
    () => buildWorkbookSections(workbook, {
      ...WORKBOOK_SECTION_LIMITS,
      sectionCharacters: 20,
    }),
    /too large/
  );
});

test('complete worksheets can be separated into sections', () => {
  const workbook = new ExcelJS.Workbook();

  workbook.addWorksheet('Sauce One')
    .getCell('A1').value = 'A'.repeat(150);

  workbook.addWorksheet('Sauce Two')
    .getCell('A1').value = 'B'.repeat(150);

  const result = buildWorkbookSections(workbook, {
    ...WORKBOOK_SECTION_LIMITS,
    sectionCharacters: 300,
  });

  assert.equal(result.sections.length, 2);

  assert.equal(
    JSON.parse(result.sections[0]).worksheet,
    'Sauce One'
  );

  assert.equal(
    JSON.parse(result.sections[1]).worksheet,
    'Sauce Two'
  );
});

test('excessive populated cell counts fail visibly', () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Recipe');

  sheet.getCell('A1').value = 'Ingredient A';
  sheet.getCell('A2').value = 'Ingredient B';

  assert.throws(
    () => buildWorkbookSections(workbook, {
      ...WORKBOOK_SECTION_LIMITS,
      cells: 1,
    }),
    /too many populated cells/
  );
});