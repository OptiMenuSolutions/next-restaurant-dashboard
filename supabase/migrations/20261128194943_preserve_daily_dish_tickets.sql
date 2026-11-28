begin;

create table projection_private.dish_generation_days (
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  generated_date date not null,
  short_alert_at timestamptz,
  last_summary jsonb not null,
  primary key (restaurant_id, generated_date)
);

alter table projection_private.dish_generation_days enable row level security;
revoke all on projection_private.dish_generation_days from public, anon, authenticated;
grant select, insert, update, delete on projection_private.dish_generation_days to service_role;

create function public.append_daily_dish_tickets(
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

  if added > 0 or existing is null then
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

do $$
declare
  definition text := pg_get_functiondef('projection_private.purge_account(uuid)'::regprocedure);
  hook constant text := 'delete from projection_private.waste_dish_evidence where restaurant_id = target;';
begin
  if strpos(definition, hook) = 0 then
    raise exception 'Account purge hook for dish generation was not found';
  end if;
  execute replace(definition, hook, $insert$
    delete from projection_private.dish_generation_days where restaurant_id = target;
    get diagnostics n = row_count;
    counts := counts || jsonb_build_object('dish_generation_days', n);
    $insert$ || hook);
end;
$$;

notify pgrst, 'reload schema';
commit;