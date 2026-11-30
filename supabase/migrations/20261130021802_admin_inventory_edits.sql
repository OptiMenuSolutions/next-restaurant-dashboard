begin;

create function projection_private.admin_inventory_projection_block(target uuid)
returns text language sql stable set search_path = '' as $$
  select case
    when exists (
      select 1 from public.projection_restaurant_config
      where restaurant_id = target and enabled
    ) then 'Inventory edits are unavailable while waste projections are enabled.'
    when exists (
      select 1 from public.waste_projection_assessments where restaurant_id = target
    ) or exists (
      select 1 from projection_private.waste_daily_jobs
      where restaurant_id = target and lease_until > statement_timestamp()
    ) then 'Inventory edits are unavailable while this restaurant has frozen waste assessments or a running assessment.'
  end
$$;

create function projection_private.admin_inventory_edit_state(target uuid, ingredient uuid, invoice_line uuid)
returns jsonb language plpgsql stable set search_path = '' as $$
declare
  blocked text := projection_private.admin_inventory_projection_block(target);
  stock public.ingredients%rowtype;
  line public.invoice_items%rowtype;
begin
  if blocked is not null then
    return jsonb_build_object('blocked', blocked);
  end if;

  select * into strict stock from public.ingredients where id = ingredient and restaurant_id = target;
  if invoice_line is not null then
    select ii.* into strict line from public.invoice_items ii
    join public.invoices inv on inv.id = ii.invoice_id
    where ii.id = invoice_line and inv.restaurant_id = target;
  end if;

  return jsonb_build_object(
    'ingredient', to_jsonb(stock),
    'invoiceLine', case when invoice_line is null then null else to_jsonb(line) end,
    'sourceName', (select name from public.ingredients where id = line.ingredient_id and restaurant_id = target),
    'conversions', coalesce((select jsonb_agg(to_jsonb(c) order by c.id)
      from public.ingredient_unit_conversions c where c.ingredient_id = ingredient), '[]'),
    'defaults', coalesce((select jsonb_agg(jsonb_build_object('ingredient_conversion_defaults', to_jsonb(d)) order by d.id)
      from public.ingredient_conversion_default_links l
      join public.ingredient_conversion_defaults d on d.id = l.default_id where l.ingredient_id = ingredient), '[]')
  ) || case when invoice_line is not null then '{}'::jsonb else jsonb_build_object(
    'recipes', coalesce((select jsonb_agg(to_jsonb(x) order by x.id)
      from public.component_ingredients x where x.ingredient_id = ingredient), '[]'),
    'counts', coalesce((select jsonb_agg(to_jsonb(x) order by x.id)
      from public.inventory_count_lines x where x.restaurant_id = target and x.ingredient_id = ingredient), '[]'),
    'rules', coalesce((select jsonb_agg(to_jsonb(x) order by x.context_key) from public.pos_usage_rules x
      where x.restaurant_id = target and
        (x.plan::text like '%' || ingredient::text || '%' or x.context::text like '%' || ingredient::text || '%')), '[]'),
    'workspace', (select state from public.recipe_workspaces where restaurant_id = target),
    'purchases', coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'unit', i.unit) order by i.id)
      from public.invoice_items i join public.invoices v on v.id = i.invoice_id
      where i.ingredient_id = ingredient and v.restaurant_id = target), '[]'),
    'onHand', coalesce((select jsonb_agg(to_jsonb(x) order by x.id)
      from public.current_inventory x where x.restaurant_id = target and x.ingredient_id = ingredient), '[]'),
    'waste', coalesce((select jsonb_agg(to_jsonb(x) order by x.id)
      from public.waste_confirmations x join public.invoice_items i on i.id = x.invoice_item_id
      where x.restaurant_id = target and i.ingredient_id = ingredient), '[]')
  ) end;
end
$$;

create function public.admin_inventory_edit_preview(target uuid, ingredient uuid, invoice_line uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('state', state, 'version', md5(state::text))
  from (select projection_private.admin_inventory_edit_state(target, ingredient, invoice_line) state) s
$$;

create function public.admin_inventory_edit_apply(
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

  -- Use the same per-restaurant lock as projection config changes.
  perform pg_advisory_xact_lock(hashtextextended('optimenu:projection-ingest:' || target::text, 0));
  blocked := projection_private.admin_inventory_projection_block(target);
  if blocked is not null then
    raise exception '%', blocked;
  end if;
  if invoice_line is null then
    -- Fence concurrent inserts as well as changes to previously previewed rows.
    lock table public.component_ingredients, public.current_inventory, public.ingredient_conversion_default_links,
      public.ingredient_unit_conversions, public.ingredients, public.inventory_count_lines,
      public.invoice_items, public.invoices, public.pos_usage_rules, public.recipe_workspaces,
      public.waste_confirmations in share row exclusive mode;
  else
    perform 1 from public.invoice_items i join public.invoices v on v.id = i.invoice_id
    where i.id = invoice_line and v.restaurant_id = target for update of i, v;
    perform 1 from public.ingredients where id = ingredient and restaurant_id = target for update;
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

  perform public.enqueue_pos_usage(target);
  return jsonb_build_object('previousIngredient', old_ingredient);
end
$$;

revoke all on function projection_private.admin_inventory_projection_block(uuid),
  projection_private.admin_inventory_edit_state(uuid,uuid,uuid) from public,anon,authenticated,service_role;
revoke all on function public.admin_inventory_edit_preview(uuid,uuid,uuid),
  public.admin_inventory_edit_apply(uuid,uuid,uuid,text,jsonb,uuid,text,text) from public,anon,authenticated;
grant execute on function public.admin_inventory_edit_preview(uuid,uuid,uuid),
  public.admin_inventory_edit_apply(uuid,uuid,uuid,text,jsonb,uuid,text,text) to service_role;

commit;