begin;

create or replace function public.save_admin_daily_dish_tickets(
  target uuid, day date, candidates jsonb, summary jsonb, evidence jsonb, actor uuid
) returns jsonb
language plpgsql set search_path = '' as $$
declare
  saved jsonb;
  titled_candidates jsonb;
  saved_count integer;
  candidate_count integer;
  replaced boolean := false;
  reason text;
begin
  if not exists (select 1 from public.profiles where id = actor and role = 'admin') then
    raise exception 'Tonight''s Dish replacement requires an administrator' using errcode = '42501';
  end if;
  if target is null or day is null or jsonb_typeof(candidates) is distinct from 'array'
    or jsonb_typeof(summary) is distinct from 'object' then
    raise exception 'Invalid daily dish generation';
  end if;

  -- The tap recorder and append writer use this same transaction lock.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(target::text, 0));

  select ar.recommendations into saved from public.ai_recommendations ar
    where ar.restaurant_id = target and ar.generated_date = day for update;
  saved := coalesce(saved, '[]'::jsonb);
  if jsonb_typeof(saved) <> 'array' then
    raise exception 'Invalid saved recommendations';
  end if;

  select coalesce(jsonb_agg(ticket order by position), '[]'::jsonb),
         count(distinct lower(btrim(ticket->>'title')))
    into titled_candidates, candidate_count
    from jsonb_array_elements(candidates) with ordinality as entry(ticket, position)
    where jsonb_typeof(ticket->'title') = 'string'
      and nullif(btrim(ticket->>'title'), '') is not null;

  select count(distinct lower(btrim(ticket->>'title'))) into saved_count
    from jsonb_array_elements(saved) as entry(ticket)
    where jsonb_typeof(ticket->'title') = 'string'
      and nullif(btrim(ticket->>'title'), '') is not null;

  if saved = '[]'::jsonb then
    reason := 'no_saved_tickets';
  elsif exists (
    select 1 from public.nfc_tag_taps tap
      where tap.restaurant_id = target
        and tap.tapped_at >= (day::timestamp at time zone 'America/New_York')
        and tap.tapped_at < ((day + 1)::timestamp at time zone 'America/New_York')
  ) then
    reason := 'tag_already_tapped';
  elsif candidate_count = 0 or least(candidate_count, 3) < saved_count then
    return jsonb_build_object(
      'recommendations', saved, 'added', 0, 'alert_short', false,
      'replaced', false, 'reason', 'fewer_dishes_available'
    );
  else
    update public.ai_recommendations ar set recommendations = '[]'::jsonb
      where ar.restaurant_id = target and ar.generated_date = day;
    replaced := true;
  end if;

  return public.append_daily_dish_tickets(
    target, day, titled_candidates,
    summary || jsonb_build_object('replaced', replaced, 'reason', reason), evidence
  ) || jsonb_build_object('replaced', replaced, 'reason', reason);
end;
$$;

revoke all on function public.save_admin_daily_dish_tickets(uuid,date,jsonb,jsonb,jsonb,uuid)
  from public, anon, authenticated;
grant execute on function public.save_admin_daily_dish_tickets(uuid,date,jsonb,jsonb,jsonb,uuid)
  to service_role;

notify pgrst, 'reload schema';
commit;