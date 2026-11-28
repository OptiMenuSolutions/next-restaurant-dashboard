begin;

create function public.save_admin_daily_dish_tickets(
  target uuid, day date, candidates jsonb, summary jsonb, evidence jsonb, actor uuid
) returns jsonb
language plpgsql set search_path = '' as $$
declare
  replaced boolean := false;
begin
  if not exists (select 1 from public.profiles where id = actor and role = 'admin') then
    raise exception 'Tonight''s Dish replacement requires an administrator' using errcode = '42501';
  end if;
  if target is null or day is null or jsonb_typeof(candidates) is distinct from 'array'
    or jsonb_typeof(summary) is distinct from 'object' then
    raise exception 'Invalid daily dish generation';
  end if;

  -- The NFC tap recorder and append writer use this same transaction lock.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(target::text, 0));

  if exists (
    select 1 from jsonb_array_elements(candidates) candidate
      where nullif(btrim(candidate->>'title'), '') is not null
  ) and not exists (
    select 1 from public.nfc_tag_taps tap
      where tap.restaurant_id = target
        and tap.tapped_at >= (day::timestamp at time zone 'America/New_York')
        and tap.tapped_at < ((day + 1)::timestamp at time zone 'America/New_York')
  ) then
    -- The append writer saves the replacement and its evidence in this transaction.
    update public.ai_recommendations ar set recommendations = '[]'::jsonb
      where ar.restaurant_id = target and ar.generated_date = day
        and jsonb_typeof(ar.recommendations) = 'array' and ar.recommendations <> '[]'::jsonb;
    replaced := found;
  end if;

  return public.append_daily_dish_tickets(
    target, day, candidates, summary || jsonb_build_object('replaced', replaced), evidence
  );
end;
$$;

revoke all on function public.save_admin_daily_dish_tickets(uuid,date,jsonb,jsonb,jsonb,uuid)
  from public, anon, authenticated;
grant execute on function public.save_admin_daily_dish_tickets(uuid,date,jsonb,jsonb,jsonb,uuid)
  to service_role;

notify pgrst, 'reload schema';
commit;