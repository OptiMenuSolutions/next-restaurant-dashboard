import {
  readWorkbookCell,
  isCostingRecipeSheet,
} from './workbook.js';

export const WORKBOOK_SECTION_LIMITS = Object.freeze({
  rows: 20000,
  columns: 2048,
  cells: 100000,
  cellCharacters: 4000,
  sectionCharacters: 36000,
  sections: 4,
});

const normalized = value =>
  String(value ?? '').trim().toLowerCase();

const cell = (sheet, address) =>
  normalized(
    readWorkbookCell(sheet.getCell(address).value)
  );

// These worksheets belong to a recognized costing
// workbook but do not themselves contain dish recipes.
function isCostingMetadata(sheet) {
  const summary =
    cell(sheet, 'A3') === 'recipe and food costing' &&
    cell(sheet, 'B6') === 'menu item';

  const ingredients =
    cell(sheet, 'A3') === 'ingredients table' &&
    cell(sheet, 'A5') === 'item' &&
    cell(sheet, 'D5') === 'wholesale';

  return summary || ingredients;
}

export function buildWorkbookSections(
  workbook,
  limits = WORKBOOK_SECTION_LIMITS
) {
  const sections = [];
  const skipped = [];

  let current = '';
  let totalCells = 0;

  const recognizedCostingLayout =
    workbook.worksheets.some(isCostingRecipeSheet);

  for (const sheet of workbook.worksheets) {
    // Already handled by the exact recipe reader,
    // including empty copies of the recipe template.
    if (isCostingRecipeSheet(sheet)) {
      skipped.push({
        sheet: sheet.name,
        reason: 'recognized_costing_layout',
      });

      continue;
    }

    // Do not send hidden bookkeeping or lookup
    // worksheets to the AI extraction service.
    if (sheet.state && sheet.state !== 'visible') {
      skipped.push({
        sheet: sheet.name,
        reason: 'hidden_worksheet',
      });

      continue;
    }

    if (
      recognizedCostingLayout &&
      isCostingMetadata(sheet)
    ) {
      skipped.push({
        sheet: sheet.name,
        reason: 'costing_metadata',
      });

      continue;
    }

    if (
      sheet.rowCount > limits.rows ||
      sheet.columnCount > limits.columns
    ) {
      throw new Error(
        `Worksheet "${sheet.name}" exceeds the allowed dimensions.`
      );
    }

    const rows = [];

    sheet.eachRow(
      { includeEmpty: false },
      row => {
        const cells = [];

        row.eachCell(
          { includeEmpty: false },
          (source, column) => {
            const raw = source.value;
            const value = readWorkbookCell(raw);

            const missingFormulaResult =
              raw &&
              typeof raw === 'object' &&
              (
                'formula' in raw ||
                'sharedFormula' in raw
              ) &&
              value == null;

            if (
              !missingFormulaResult &&
              (value === null || value === '')
            ) {
              return;
            }

            totalCells += 1;

            if (totalCells > limits.cells) {
              throw new Error(
                'Workbook contains too many populated cells.'
              );
            }

            const displayed = missingFormulaResult
              ? null
              : value;

            if (
              String(displayed ?? '').length >
              limits.cellCharacters
            ) {
              throw new Error(
                `Cell ${source.address} in "${sheet.name}" is too large.`
              );
            }

            cells.push({
              cell: source.address,
              column,
              value: displayed,

              ...(missingFormulaResult
                ? { unavailable_formula_result: true }
                : {}),
            });
          }
        );

        if (cells.length) {
          rows.push({
            row: row.number,
            cells,
          });
        }
      }
    );

    if (!rows.length) {
      skipped.push({
        sheet: sheet.name,
        reason: 'empty_worksheet',
      });

      continue;
    }

    const text = JSON.stringify({
      worksheet: sheet.name,
      rows,
    });

    if (text.length > limits.sectionCharacters) {
      throw new Error(
        `Worksheet "${sheet.name}" is too large for one extraction section.`
      );
    }

    const combined = current
      ? `${current}\n\n${text}`
      : text;

    if (
      combined.length >
      limits.sectionCharacters
    ) {
      sections.push(current);
      current = text;
    } else {
      current = combined;
    }

    if (sections.length >= limits.sections) {
      throw new Error(
        'Workbook requires too many extraction sections.'
      );
    }
  }

  if (current) {
    sections.push(current);
  }

  return {
    sections,
    skipped,
    totalCells,
  };
}