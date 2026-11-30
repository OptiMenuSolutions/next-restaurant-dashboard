export function countInventoryConversionIssues(issues) {
  return {
    dishes: new Set(issues.map(issue => issue.dish_id).filter(Boolean)).size,
    invoiceLines: new Set(issues.map(issue => issue.invoice_item_id).filter(Boolean)).size,
  };
}

export function describeInventoryConversionAlerts(issues) {
  const groups = new Map();
  for (const issue of issues) {
    const key = JSON.stringify([issue.ingredient_id, issue.from_unit, issue.to_unit]);
    const group = groups.get(key) ?? [];
    group.push(issue);
    groups.set(key, group);
  }

  return [...groups.values()].map(group => {
    const [first] = group;
    const { dishes, invoiceLines } = countInventoryConversionIssues(group);
    const counts = [
      dishes ? `${dishes} ${dishes === 1 ? 'dish' : 'dishes'}` : '',
      invoiceLines ? `${invoiceLines} invoice ${invoiceLines === 1 ? 'line' : 'lines'}` : '',
    ].filter(Boolean);
    const source = dishes && !invoiceLines ? 'recipe ' : '';
    return [`${first.ingredient_name} · ${source}${first.from_unit} → ${first.to_unit}`, ...counts].join(' · ');
  }).sort();
}