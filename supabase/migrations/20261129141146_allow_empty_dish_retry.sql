begin;

alter table projection_private.dish_generation_days add column on_demand_started_at timestamptz;

create or replace function public.append_daily_dish_tickets(
  target uuid, day date, candidates jsonb, summary jsonb, evidence jsonb
) returns jsonb
language plpgsql set search_path = '' as $$
declare
  existing jsonb;
  tickets jsonb;
  candidate jsonb;
  title_key text;
  added integer;
  take_alert boolean := false;
begin
  if target is null or day is null or jsonb_typeof(candidates) is distinct from 'array'
    or jsonb_typeof(summary) is distinct from 'object' then
    raise exception 'Invalid daily dish generation';
  end if;

  -- Same lock as the existing recommendation writer and NFC tap recorder.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(target::text, 0));

  select ar.recommendations into existing from public.ai_recommendations ar
    where ar.restaurant_id = target and ar.generated_date = day for update;
  if existing is not null and jsonb_typeof(existing) <> 'array' then
    raise exception 'Invalid saved recommendations';
  end if;

  tickets := coalesce(existing, '[]'::jsonb);
  for candidate in select value from jsonb_array_elements(candidates) loop
    exit when jsonb_array_length(tickets) >= 3;
    title_key := lower(btrim(coalesce(candidate->>'title', '')));
    if title_key = '' or exists (
      select 1 from jsonb_array_elements(tickets) t
        where lower(btrim(t->>'title')) = title_key
    ) then
      continue;
    end if;
    tickets := tickets || jsonb_build_array(jsonb_set(
      candidate, '{priority}', to_jsonb(jsonb_array_length(tickets) + 1), true
    ));
  end loop;
  added := jsonb_array_length(tickets) - coalesce(jsonb_array_length(existing), 0);

  if added > 0 then
    insert into public.ai_recommendations (restaurant_id, generated_date, recommendations, type)
      values (target, day, tickets, 'general')
      on conflict (restaurant_id, generated_date)
      do update set recommendations = excluded.recommendations;

    if existing is null or existing = '[]'::jsonb then
      perform projection_private.write_waste_dish_evidence(target, day, evidence);
    end if;
  end if;

  insert into projection_private.dish_generation_days (restaurant_id, generated_date, last_summary)
    values (target, day, summary || jsonb_build_object('added', added, 'saved_count', jsonb_array_length(tickets)))
    on conflict (restaurant_id, generated_date) do update set last_summary = excluded.last_summary;

  if jsonb_array_length(tickets) < 3 then
    update projection_private.dish_generation_days g set short_alert_at = clock_timestamp()
      where g.restaurant_id = target and g.generated_date = day and g.short_alert_at is null;
    take_alert := found;
  end if;

  return jsonb_build_object('recommendations', tickets, 'added', added, 'alert_short', take_alert);
end;
$$;

revoke all on function public.append_daily_dish_tickets(uuid,date,jsonb,jsonb,jsonb)
  from public, anon, authenticated;
grant execute on function public.append_daily_dish_tickets(uuid,date,jsonb,jsonb,jsonb)
  to service_role;

create function public.claim_on_demand_dish_generation(target uuid, day date) returns jsonb
language plpgsql set search_path = '' as $$
declare
  saved jsonb;
  started_at timestamptz;
begin
  if target is null or day is null then
    raise exception 'Invalid on-demand dish generation';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(target::text, 0));

  select ar.recommendations into saved from public.ai_recommendations ar
    where ar.restaurant_id = target and ar.generated_date = day;
  saved := coalesce(saved, '[]'::jsonb);
  if jsonb_array_length(saved) > 0 then
    return jsonb_build_object('allowed', false, 'recommendations', saved);
  end if;

  started_at := clock_timestamp();
  if exists (
    select 1 from projection_private.dish_generation_days d
      where d.restaurant_id = target and d.on_demand_started_at > started_at - interval '1 hour'
  ) then
    return jsonb_build_object('allowed', false, 'recommendations', saved);
  end if;

  insert into projection_private.dish_generation_days
      (restaurant_id, generated_date, last_summary, on_demand_started_at)
    values (target, day, '{}'::jsonb, started_at)
    on conflict (restaurant_id, generated_date)
    do update set on_demand_started_at = excluded.on_demand_started_at;

  return jsonb_build_object('allowed', true, 'recommendations', saved);
end;
$$;

revoke all on function public.claim_on_demand_dish_generation(uuid,date) from public, anon, authenticated;
grant execute on function public.claim_on_demand_dish_generation(uuid,date) to service_role;

notify pgrst, 'reload schema';
commit;