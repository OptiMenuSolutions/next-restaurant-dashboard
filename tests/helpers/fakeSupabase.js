// A small in-memory stand-in for the Supabase client: enough of the query builder for the
// value job's reads and writes. Selected columns and nested selects are not applied; rows are
// returned as stored, so store them in the shape the code expects.

export function fakeSupabase(tables, rpcs = {}) {
  const log = { inserts: [], upserts: [], deletes: [], rpc: [] };
  // A table given as a function is a view, worked out from the other tables on each read.
  const table = name => (typeof tables[name] === 'function' ? tables[name](tables) : (tables[name] ??= []));

  // Filters on an embedded table ('invoices.restaurant_id') read the nested object.
  const read = (row, column) => column.split('.').reduce((v, k) => v?.[k], row);

  function query(name) {
    const filters = [];
    let sort = [];
    let window = null;
    let mode = 'select';
    let payload = null;
    let conflict = null;
    let single = null;
    const api = {
      select() { return api; },
      eq(c, v) { filters.push(r => read(r, c) === v); return api; },
      neq(c, v) { filters.push(r => read(r, c) !== v); return api; },
      gte(c, v) { filters.push(r => read(r, c) >= v); return api; },
      lte(c, v) { filters.push(r => read(r, c) <= v); return api; },
      gt(c, v) { filters.push(r => read(r, c) > v); return api; },
      lt(c, v) { filters.push(r => read(r, c) < v); return api; },
      in(c, list) { filters.push(r => list.includes(read(r, c))); return api; },
      is(c, v) { filters.push(r => (read(r, c) ?? null) === v); return api; },
      not(c, op, v) { filters.push(r => !(op === 'is' ? (read(r, c) ?? null) === v : read(r, c) === v)); return api; },
      or() { return api; },
      order(c, opts = {}) { sort.push([c, opts.ascending !== false]); return api; },
      range(from, to) { window = [from, to + 1]; return api; },
      limit(n) { window = [0, n]; return api; },
      maybeSingle() { single = 'maybe'; return api; },
      single() { single = 'one'; return api; },
      insert(rows) { mode = 'insert'; payload = [rows].flat(); return api; },
      upsert(rows, opts = {}) { mode = 'upsert'; payload = [rows].flat(); conflict = opts.onConflict?.split(','); return api; },
      delete() { mode = 'delete'; return api; },
      then(resolve, reject) {
        try { resolve(run()); } catch (error) { reject(error); }
      },
    };
    function run() {
      const rows = table(name);
      if (mode === 'insert') {
        rows.push(...payload.map(r => ({ ...r })));
        log.inserts.push(...payload.map(r => ({ table: name, ...r })));
        return { data: null, error: null };
      }
      if (mode === 'upsert') {
        for (const row of payload) {
          const at = rows.findIndex(r => conflict.every(k => r[k] === row[k]));
          if (at >= 0) rows[at] = { ...rows[at], ...row }; else rows.push({ ...row });
          log.upserts.push({ table: name, ...row });
        }
        return { data: null, error: null };
      }
      let found = rows.filter(r => filters.every(f => f(r)));
      if (mode === 'delete') {
        tables[name] = rows.filter(r => !found.includes(r));
        log.deletes.push(...found.map(r => ({ table: name, ...r })));
        return { data: null, error: null };
      }
      for (const [c, asc] of [...sort].reverse()) {
        found = [...found].sort((a, b) => (a[c] > b[c] ? 1 : a[c] < b[c] ? -1 : 0) * (asc ? 1 : -1));
      }
      if (window) found = found.slice(...window);
      if (single) {
        if (single === 'one' && found.length !== 1) return { data: null, error: { message: 'not one row' } };
        return { data: found[0] ?? null, error: null };
      }
      return { data: found, error: null };
    }
    return api;
  }

  return {
    log,
    tables,
    from: name => query(name),
    async rpc(name, args) {
      log.rpc.push({ name, args });
      if (!rpcs[name]) return { data: null, error: { message: `No fake for ${name}` } };
      return { data: await rpcs[name](args), error: null };
    },
  };
}