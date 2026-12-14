begin;

create function projection_private.value_pick_id(rid uuid, title text) returns uuid
language sql stable set search_path = '' as $$
  select case when count(*) = 1 then (array_agg(d.id))[1] end
  from public.menu_items m
  left join public.projection_dishes d
    on d.restaurant_id = m.restaurant_id and d.menu_item_id = m.id and d.forecastable
  where m.restaurant_id = rid and m.archived_at is null
    and lower(btrim(m.name)) = lower(btrim(title));
$$;

revoke all on function projection_private.value_pick_id(uuid,text) from public, anon, authenticated;
grant execute on function projection_private.value_pick_id(uuid,text) to service_role;

do $$
declare
  definition text := pg_get_functiondef(
    'public.append_daily_dish_tickets(uuid,date,jsonb,jsonb,jsonb)'::regprocedure);
  anchor text := '    tickets := tickets || jsonb_build_array(jsonb_set(';
begin
  if strpos(definition, anchor) = 0 then raise exception 'Daily ticket writer has changed'; end if;
  execute replace(definition, anchor,
    '    candidate := candidate || jsonb_build_object(''value_dish_id'',
      projection_private.value_pick_id(target, title_key));' || chr(10) || anchor);
end;
$$;

create function public.value_service_sales(p_restaurant uuid, p_date date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  night public.projection_nightly_flags;
  tickets jsonb;
  pick_ids text[];
  facts jsonb;
  units numeric;
  valid boolean;
begin
  select * into night from public.projection_nightly_flags
  where restaurant_id = p_restaurant and business_date = p_date;

  if night.complete is not true or night.source_revision is null
    or night.flags #>> '{ingestion,recheck_failed}' = 'true'
    or not projection_private.source_covered(p_restaurant, p_date) then
    return jsonb_build_object('status','pending','reason','sales_not_complete');
  end if;

  if (night.flags #>> '{ingestion,unmapped_units}')::numeric is distinct from 0
    or (night.flags #>> '{ingestion,outside_menu_units}')::numeric is distinct from 0 then
    return jsonb_build_object('status','pending','reason','sales_mapping_unresolved');
  end if;

  select recommendations into tickets from public.ai_recommendations
  where restaurant_id = p_restaurant and generated_date = p_date;

  if tickets is null and exists (
    select 1 from projection_private.dish_generation_days
    where restaurant_id = p_restaurant and generated_date = p_date
      and last_summary->>'saved_count' = '0'
  ) then tickets := '[]'::jsonb; end if;

  if jsonb_typeof(tickets) is distinct from 'array' then
    return jsonb_build_object('status','pending','reason','picks_unknown');
  end if;

  select coalesce(array_agg(t->>'value_dish_id'), '{}'::text[])
  into pick_ids from jsonb_array_elements(tickets) t;

  if cardinality(pick_ids) <> (
    select count(distinct f.dish_id) from public.projection_nightly_dish_facts f
    where f.restaurant_id = p_restaurant and f.business_date = p_date
      and f.dish_id::text = any(pick_ids)
  ) then
    return jsonb_build_object('status','pending','reason','pick_identity_unresolved');
  end if;

  select sum(f.units),
    bool_and(f.source_revision = night.source_revision and f.units >= 0),
    jsonb_agg(jsonb_build_object('dish_id', f.dish_id, 'sold', f.units,
      'picked', f.dish_id::text = any(pick_ids)) order by f.dish_id)
  into units, valid, facts from public.projection_nightly_dish_facts f
  where f.restaurant_id = p_restaurant and f.business_date = p_date;

  if valid is not true or units is distinct from night.total_units then
    return jsonb_build_object('status','pending','reason','sales_revision_mismatch');
  end if;
  return jsonb_build_object('status','ready','restaurant_id',p_restaurant,
    'business_date',p_date,'source_revision',night.source_revision,'dishes',facts);
end;
$$;

revoke all on function public.value_service_sales(uuid,date) from public, anon, authenticated;
grant execute on function public.value_service_sales(uuid,date) to service_role;

notify pgrst, 'reload schema';
commit;