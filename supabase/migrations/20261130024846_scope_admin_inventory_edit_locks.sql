begin;

create or replace function public.admin_inventory_edit_apply(
  target uuid, ingredient uuid, invoice_line uuid, expected text,
  changes jsonb, actor uuid, actor_name text, evidence text
)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare state jsonb; blocked text; old_ingredient uuid;
begin
  if not exists (select 1 from public.profiles where id = actor and role = 'admin')
     or coalesce(length(btrim(evidence)), 0) = 0 then
    raise exception 'An administrator and evidence are required.';
  end if;

  -- Match the POS acquisition and daily inventory lock order.
  perform pg_advisory_xact_lock(hashtextextended('pos-sync:' || target::text, 0));
  if exists (
    select 1 from projection_private.pos_sync_leases
    where restaurant_id = target and expires_at > clock_timestamp()
  ) then
    raise exception 'A POS sync is in progress for this restaurant. Try again after it finishes.'
      using errcode = 'PT409';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('current_inventory:' || target::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('optimenu:projection-ingest:' || target::text, 0));
  blocked := projection_private.admin_inventory_projection_block(target);
  if blocked is not null then
    raise exception '%', blocked;
  end if;

  if invoice_line is not null then
    select i.ingredient_id into old_ingredient
    from public.invoice_items i join public.invoices v on v.id = i.invoice_id
    where i.id = invoice_line and v.restaurant_id = target
    for update of i, v nowait;
  end if;

  -- Row writers that already hold a row and are queuing a rebuild must
  -- be able to finish. Abort and let the admin retry on a conflicting row.
  perform 1 from public.ingredients x
    where x.restaurant_id = target and x.id in (ingredient, old_ingredient)
    order by x.id for update nowait;

  if invoice_line is null then
    perform 1 from public.component_ingredients x
      join jsonb_to_recordset(changes->'recipes') as p(id uuid) on p.id = x.id
      where x.ingredient_id = ingredient for update of x nowait;
    perform 1 from public.inventory_count_lines x
      join jsonb_to_recordset(changes->'counts') as p(id uuid) on p.id = x.id
      where x.restaurant_id = target and x.ingredient_id = ingredient for update of x nowait;
    perform 1 from public.pos_usage_rules x
      join jsonb_to_recordset(changes->'rules') as p(context_key text) on p.context_key = x.context_key
      where x.restaurant_id = target for update of x nowait;
    perform 1 from public.ingredient_unit_conversions x
      join jsonb_to_recordset(changes->'conversions') as p(id uuid) on p.id = x.id
      where x.ingredient_id = ingredient for update of x nowait;
    perform 1 from public.recipe_workspaces x
      where x.restaurant_id = target and changes->'workspace' <> 'null'::jsonb for update nowait;
    perform 1 from public.current_inventory x
      join jsonb_to_recordset(changes->'onHand') as p(id uuid) on p.id = x.id
      where x.restaurant_id = target and x.ingredient_id = ingredient for update of x nowait;
    perform 1 from public.waste_confirmations x
      join jsonb_to_recordset(changes->'waste') as p(id uuid) on p.id = x.id
      where x.restaurant_id = target for update of x nowait;
  end if;

  state := projection_private.admin_inventory_edit_state(target, ingredient, invoice_line);
  if state->>'blocked' is not null then
    raise exception '%', state->>'blocked';
  end if;
  if expected is distinct from md5(state::text) then
    raise exception 'Inventory changed after the preview. Preview the edit again.';
  end if;

  if invoice_line is not null then
    old_ingredient := (state->'invoiceLine'->>'ingredient_id')::uuid;
    update public.invoice_items set ingredient_id = ingredient
    where id = invoice_line and ingredient_id is not distinct from old_ingredient;
  else
    update public.ingredients set unit = changes->>'unit', standard_unit = changes->>'unit',
      last_price = (changes->>'lastPrice')::numeric, ai_estimate = (changes->>'aiEstimate')::numeric
    where id = ingredient and restaurant_id = target;

    update public.component_ingredients x set quantity = p.quantity, unit = changes->>'unit'
    from jsonb_to_recordset(changes->'recipes') as p(id uuid, quantity numeric)
    where x.id = p.id and x.ingredient_id = ingredient;
    update public.inventory_count_lines x set quantity = p.quantity, unit = changes->>'unit'
    from jsonb_to_recordset(changes->'counts') as p(id uuid, quantity numeric)
    where x.id = p.id and x.restaurant_id = target and x.ingredient_id = ingredient;
    update public.pos_usage_rules x set plan = p.plan, context = p.context
    from jsonb_to_recordset(changes->'rules') as p(context_key text, plan jsonb, context jsonb)
    where x.context_key = p.context_key and x.restaurant_id = target;
    update public.ingredient_unit_conversions x set from_unit = p.from_unit, to_unit = p.to_unit, factor = p.factor
    from jsonb_to_recordset(changes->'conversions') as p(id uuid, from_unit text, to_unit text, factor numeric)
    where x.id = p.id and x.ingredient_id = ingredient;
    update public.recipe_workspaces set state = changes->'workspace'
    where restaurant_id = target and changes->'workspace' <> 'null'::jsonb;
    update public.current_inventory x set unit = changes->>'unit', invoiced_qty = p.invoiced_qty,
      remaining_qty = p.remaining_qty, unit_cost = p.unit_cost
    from jsonb_to_recordset(changes->'onHand') as p(id uuid, invoiced_qty numeric, remaining_qty numeric, unit_cost numeric)
    where x.id = p.id and x.restaurant_id = target and x.ingredient_id = ingredient;
    update public.waste_confirmations x set presumed_qty = p.presumed_qty,
      confirmed_waste_qty = p.confirmed_waste_qty, adjustment_qty = p.adjustment_qty
    from jsonb_to_recordset(changes->'waste') as p(id uuid, presumed_qty numeric, confirmed_waste_qty numeric, adjustment_qty numeric)
    where x.id = p.id and x.restaurant_id = target;
  end if;

  insert into public.admin_audit_log(admin_id, admin_name, action, target_restaurant_id, reason, metadata)
  values(actor, coalesce(nullif(actor_name, ''), 'Unknown'),
    case when invoice_line is null then 'inventory_tracking_unit_change' else 'inventory_invoice_line_relink' end,
    target, evidence, jsonb_build_object('ingredient', ingredient, 'invoiceLine', invoice_line,
      'before', state, 'after', changes));

  -- A rebuild can have calculated its rows in an earlier transaction.
  delete from public.inventory_build_state where restaurant_id = target;
  perform public.enqueue_pos_usage(target);
  return jsonb_build_object('previousIngredient', old_ingredient);
exception when lock_not_available then
  raise exception 'Another write is in progress for this restaurant. Preview the edit and try again.'
    using errcode = 'PT409';
end
$$;

commit;