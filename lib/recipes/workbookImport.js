import {
  extractCostingWorkbook,
  isCostingRecipeSheet,
  readWorkbookCell,
} from './workbook.js';

import {
  buildWorkbookSections,
} from './workbookSections.js';

const norm = value =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');

export function resolveWorkbookPrepLines(
  lines,
  nodes,
  targetId
) {
  return lines.map(raw => {
    // Workbook extraction must not assign arbitrary
    // database IDs. Resolve prep references by name.
    const line = {
      ...raw,
      prep_id: null,
      ingredient_id: null,
    };

    const matches = nodes.filter(node =>
      node.kind === 'prep' &&
      node.id !== targetId &&
      norm(node.name) === norm(line.name)
    );

    if (matches.length !== 1) {
      return {
        ...line,

        // Ambiguous batch identities must require
        // review rather than defaulting to a purchase.
        unit: matches.length > 1
          ? ''
          : line.unit,
      };
    }

    return {
      ...line,
      prep_id: matches[0].id,
      component: line.component || matches[0].name,
    };
  });
}

function readTemplateSheet(
  sheet,
  headers,
  parseTemplate
) {
  const rows = [];
  let containsFormulas = false;
  let unexpectedColumns = false;

  sheet.eachRow({ includeEmpty: false }, row => {
    row.eachCell(
      { includeEmpty: false },
      (cell, column) => {
        const raw = cell.value;

        if (
          raw &&
          typeof raw === 'object' &&
          (
            'formula' in raw ||
            'sharedFormula' in raw
          )
        ) {
          containsFormulas = true;
        }

        if (
          column > headers.length &&
          readWorkbookCell(raw) != null &&
          readWorkbookCell(raw) !== ''
        ) {
          unexpectedColumns = true;
        }
      }
    );

    const values = headers.map((_, index) => {
      const value = readWorkbookCell(
        row.getCell(index + 1).value
      );

      return String(value ?? '');
    });

    if (values.some(value => value.trim())) {
      rows.push(values);
    }
  });

  if (!rows.length || unexpectedColumns) {
    return null;
  }

  const header = rows[0].map(norm);

  if (
    !headers.every(
      (name, index) => header[index] === name
    )
  ) {
    return null;
  }

  const csv = rows.map(row =>
    row.map(value =>
      `"${value.replace(/"/g, '""')}"`
    ).join(',')
  ).join('\n');

  const items = parseTemplate(
    Buffer.from(csv, 'utf8')
  ) || [];

  return {
    items,
    containsFormulas,
  };
}

function validateCandidates(items) {
  if (!items.length) {
    throw new Error(
      'No recipes were found in this Excel workbook.'
    );
  }

  if (items.length > 1000) {
    throw new Error(
      'Workbook contains too many recipes.'
    );
  }

  const identities = new Set();
  let totalLines = 0;

  for (const item of items) {
    if (
      !['prep', 'dish'].includes(item?.kind) ||
      typeof item.name !== 'string' ||
      !item.name.trim() ||
      !Array.isArray(item.draft?.lines) ||
      !item.draft.lines.length ||
      item.draft.lines.length > 300
    ) {
      throw new Error(
        'Workbook contains an invalid recipe record.'
      );
    }

    totalLines += item.draft.lines.length;

    if (totalLines > 10000) {
      throw new Error(
        'Workbook contains too many recipe ingredient lines.'
      );
    }

    const key =
      `${item.kind}|${norm(item.name)}`;

    if (identities.has(key)) {
      throw new Error(
        `Duplicate recipe "${item.name}" requires clarification.`
      );
    }

    identities.add(key);
  }
}

export async function extractWorkbookRecipes(
  workbook,
  {
    templateHeaders,
    parseTemplate,
    extractSection,
  }
) {
  const costing = extractCostingWorkbook(workbook);
  const templates = [];
  const templateSheets = new Set();

  let containsFormulas = false;

  for (const sheet of workbook.worksheets) {
    if (isCostingRecipeSheet(sheet)) continue;

    if (
      sheet.state &&
      sheet.state !== 'visible'
    ) {
      continue;
    }

    // Check dimensions before scanning template cells.
    if (
      sheet.rowCount > 20000 ||
      sheet.columnCount > 2048
    ) {
      throw new Error(
        `Worksheet "${sheet.name}" exceeds the allowed dimensions.`
      );
    }

    const result = readTemplateSheet(
      sheet,
      templateHeaders,
      parseTemplate
    );

    if (!result) continue;

    templateSheets.add(sheet.name);

    containsFormulas ||= result.containsFormulas;

    templates.push(
      ...result.items.map(item => ({
        ...item,
        source_sheet: sheet.name,
      }))
    );
  }

  const remainingWorkbook = {
    worksheets: workbook.worksheets.filter(
      sheet => !templateSheets.has(sheet.name)
    ),
  };

  const generic = buildWorkbookSections(
    remainingWorkbook
  );

  const interpreted = [];

  for (const section of generic.sections) {
    const result = await extractSection(section);

    if (!Array.isArray(result)) {
      throw new Error(
        'Invalid workbook extraction response.'
      );
    }

    interpreted.push(...result);
  }

  const items = [
    ...costing,
    ...templates,
    ...interpreted,
  ];

  validateCandidates(items);

  // Only a single, formula-free, exact OptiMenu
  // template retains automatic publication eligibility.
  const exactTemplate =
    workbook.worksheets.length === 1 &&
    templateSheets.size === 1 &&
    templates.length > 0 &&
    !containsFormulas &&
    !costing.length &&
    !generic.sections.length;

  return {
    items,

    method: exactTemplate
      ? 'structured_template'
      : generic.sections.length
        ? 'workbook_extraction'
        : 'costing_workbook',

    workbook_review: {
      worksheets: workbook.worksheets.length,
      costingRecipes: costing.length,
      templateRecipes: templates.length,
      interpretedRecipes: interpreted.length,
      genericSections: generic.sections.length,
      skipped: generic.skipped,
    },
  };
}