import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';

import {
  validateWorkbookArchive,
  WORKBOOK_LIMITS,
} from '../lib/recipes/workbookSafety.js';

async function makeWorkbook() {
  const workbook = new ExcelJS.Workbook();

  workbook.addWorksheet('Recipe 1')
    .getCell('A1').value = 'Recipe 1';

  workbook.addWorksheet('Recipe 2')
    .getCell('A1').value = 'Recipe 2';

  return Buffer.from(
    await workbook.xlsx.writeBuffer()
  );
}

test('valid Excel workbooks pass archive validation', async () => {
  const result = await validateWorkbookArchive(
    await makeWorkbook()
  );

  assert.equal(result.worksheets, 2);
  assert.ok(result.entries > 0);
  assert.ok(result.expandedBytes > 0);
});

test('non-Excel content is rejected', async () => {
  await assert.rejects(
    validateWorkbookArchive(
      Buffer.from('not an Excel workbook')
    ),
    /Invalid/
  );
});

test('empty files are rejected', async () => {
  await assert.rejects(
    validateWorkbookArchive(Buffer.alloc(0)),
    /empty/
  );
});

test('compressed file limits are enforced', async () => {
  await assert.rejects(
    validateWorkbookArchive(
      await makeWorkbook(),
      {
        ...WORKBOOK_LIMITS,
        compressedBytes: 10,
      }
    ),
    /file size/
  );
});

test('expanded file limits are enforced', async () => {
  await assert.rejects(
    validateWorkbookArchive(
      await makeWorkbook(),
      {
        ...WORKBOOK_LIMITS,
        expandedBytes: 10,
      }
    ),
    /expanded size limit/
  );
});

test('individual entry limits are enforced', async () => {
  await assert.rejects(
    validateWorkbookArchive(
      await makeWorkbook(),
      {
        ...WORKBOOK_LIMITS,
        entryBytes: 10,
      }
    ),
    /entry exceeds/
  );
});

test('archive entry count limits are enforced', async () => {
  await assert.rejects(
    validateWorkbookArchive(
      await makeWorkbook(),
      {
        ...WORKBOOK_LIMITS,
        entries: 1,
      }
    ),
    /too many archive entries/
  );
});

test('worksheet count limits are enforced', async () => {
  await assert.rejects(
    validateWorkbookArchive(
      await makeWorkbook(),
      {
        ...WORKBOOK_LIMITS,
        worksheets: 1,
      }
    ),
    /too many worksheets/
  );
});