export async function readArchivedShift4Snapshot(
  db,
  context,
  connection,
  { now = Date.now } = {}
) {
  // Never replay an archived receipt as a second
  // observation or overwrite existing ingestion state.
  if (context.state != null) {
    return null;
  }

  // A partial archive cannot replace a snapshot that
  // requires multiple independent POS sources.
  if (
    context.connections?.length !== 1 ||
    context.connections[0].id !== connection.id ||
    context.connections[0].provider !== 'shift4'
  ) {
    return null;
  }

  const { data: imported, error: importError } =
    await db
      .from('shift4_history_imports')
      .select(`
        id,
        restaurant_id,
        connection_id,
        shift4_location_id,
        confirmed_available_from,
        operational_timezone,
        cutoff_minutes
      `)
      .eq('restaurant_id', context.restaurant_id)
      .eq('connection_id', connection.id)
      .eq(
        'shift4_location_id',
        connection.shift4_location_id
      )
      .eq('status', 'complete')
      .lte('target_from', context.business_date)
      .gte('target_until', context.business_date)
      .lte(
        'confirmed_available_from',
        context.business_date
      )
      .order('completed_at', { ascending: false })
      .limit(1)
      .maybeSingle();

  if (importError || !imported) {
    return null;
  }

  if (
    imported.restaurant_id !== context.restaurant_id ||
    imported.connection_id !== connection.id ||
    String(imported.shift4_location_id) !==
      String(connection.shift4_location_id) ||
    imported.operational_timezone !== context.timezone ||
    imported.cutoff_minutes !==
      context.settings?.business_day_cutoff_minutes ||
    !imported.confirmed_available_from ||
    imported.confirmed_available_from >
      context.business_date
  ) {
    return null;
  }

  const { data: receipt, error: receiptError } =
    await db
      .from('shift4_history_receipts')
      .select(`
        business_date,
        observed_at,
        provider_ticket_total,
        pages_retrieved,
        snapshot
      `)
      .eq('import_id', imported.id)
      .eq('business_date', context.business_date)
      .maybeSingle();

  if (receiptError || !receipt) {
    return null;
  }

  const snapshot = receipt.snapshot;

  if (
    receipt.business_date !== context.business_date ||
    !Number.isSafeInteger(receipt.provider_ticket_total) ||
    receipt.provider_ticket_total < 0 ||
    !Number.isSafeInteger(receipt.pages_retrieved) ||
    receipt.pages_retrieved < 1 ||
    snapshot?.restaurant_id !== context.restaurant_id ||
    snapshot.sources?.length !== 1
  ) {
    return null;
  }

  const source = snapshot.sources[0];

  const observedAt = Date.parse(snapshot.observed_at);
  const windowFrom = Date.parse(context.window_from);
  const windowTo = Date.parse(context.window_to);

  if (
    source.connection_id !== connection.id ||
    source.provider !== 'shift4' ||
    source.complete !== true ||
    !Array.isArray(source.tickets) ||
    !Number.isFinite(observedAt) ||
    !Number.isFinite(windowFrom) ||
    !Number.isFinite(windowTo) ||
    observedAt !== Date.parse(receipt.observed_at) ||
    observedAt < windowTo ||
    observedAt > now() ||
    Date.parse(source.coverage_from) !== windowFrom ||
    Date.parse(source.coverage_to) !== windowTo
  ) {
    return null;
  }

  return snapshot;
}