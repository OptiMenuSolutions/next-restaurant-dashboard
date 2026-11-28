begin;

create table projection_private.waste_dish_evidence (
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  generated_date date not null,
  evidence jsonb not null,
  observed_at timestamptz not null,
  primary key (restaurant_id, generated_date),
  check (jsonb_typeof(evidence) = 'object' and isfinite(observed_at))
);

alter table projection_private.waste_dish_evidence enable row level security;
revoke all on table projection_private.waste_dish_evidence
  from public, anon, authenticated, service_role;

create function projection_private.write_waste_dish_evidence(target uuid, day date, payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare observed timestamptz;
begin
  if jsonb_typeof(payload) = 'object'
      and pg_input_is_valid(payload->>'observed_at', 'timestamp with time zone') then
    observed := (payload->>'observed_at')::timestamptz;
  end if;
  if observed is null or not isfinite(observed) then
    delete from projection_private.waste_dish_evidence
    where restaurant_id = target and generated_date = day;
    return;
  end if;

  insert into projection_private.waste_dish_evidence(restaurant_id, generated_date, evidence, observed_at)
  values (target, day, payload, observed)
  on conflict (restaurant_id, generated_date) do update set
    evidence = excluded.evidence, observed_at = excluded.observed_at;
end;
$$;

-- Move already stored evidence and accept the previous deployed writer's
-- payload during rollout. Ticket order and waste_input are preserved.
create function projection_private.separate_legacy_waste_dish_evidence()
returns trigger language plpgsql set search_path = '' as $$
declare payload jsonb;
begin
  select jsonb_agg(case when jsonb_typeof(item) = 'object' then item - 'waste_shadow' else item end order by ord),
    (jsonb_agg(item->'waste_shadow' order by ord)
      filter (where jsonb_typeof(item->'waste_shadow') = 'object'))->0
  into new.recommendations, payload
  from jsonb_array_elements(new.recommendations) with ordinality as tickets(item, ord);
  perform projection_private.write_waste_dish_evidence(new.restaurant_id, new.generated_date, payload);
  return new;
end;
$$;

create trigger separate_legacy_waste_dish_evidence
before insert or update of recommendations on public.ai_recommendations
for each row when (jsonb_typeof(new.recommendations) = 'array' and new.recommendations @? '$[*].waste_shadow')
execute function projection_private.separate_legacy_waste_dish_evidence();

update public.ai_recommendations
set recommendations = recommendations
where jsonb_typeof(recommendations) = 'array' and recommendations @? '$[*].waste_shadow';

create function public.save_daily_recommendations_with_waste_evidence(
  p_restaurant_id uuid, p_generated_date date, p_recommendations jsonb, p_evidence jsonb
)
returns table(saved boolean, locked boolean, tap_count bigint, first_tap_at timestamptz)
language plpgsql security invoker set search_path = '' as $$
declare receipt record;
begin
  select s.* into strict receipt from public.save_daily_recommendations(
    p_restaurant_id, p_generated_date, p_recommendations
  ) s;
  if receipt.saved and not receipt.locked then
    perform projection_private.write_waste_dish_evidence(p_restaurant_id, p_generated_date, p_evidence);
  end if;
  return query select receipt.saved, receipt.locked, receipt.tap_count, receipt.first_tap_at;
end;
$$;

create function projection_private.waste_rollout_briefing(target uuid, day date, actor uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare response jsonb;
begin
  if not exists (select 1 from public.profiles p where p.id = actor and p.role = 'admin') then
    raise exception 'Waste rollout requires an administrator' using errcode = '42501';
  end if;

  select jsonb_build_object(
    'input', ar.recommendations->0->'waste_input',
    'shadow', e.evidence,
    'titles', coalesce((
      select jsonb_agg(ticket->>'title' order by ord)
      from jsonb_array_elements(ar.recommendations) with ordinality as tickets(ticket, ord)
    ), '[]'::jsonb)
  ) into response
  from public.ai_recommendations ar
  left join projection_private.waste_dish_evidence e
    on e.restaurant_id = ar.restaurant_id and e.generated_date = ar.generated_date
  where ar.restaurant_id = target and ar.generated_date = day;

  return response;
end;
$$;

create function public.waste_rollout_briefing(target uuid, day date, actor uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select projection_private.waste_rollout_briefing(target, day, actor);
$$;

revoke all on function projection_private.write_waste_dish_evidence(uuid,date,jsonb),
  projection_private.separate_legacy_waste_dish_evidence(),
  projection_private.waste_rollout_briefing(uuid,date,uuid),
  public.save_daily_recommendations_with_waste_evidence(uuid,date,jsonb,jsonb),
  public.waste_rollout_briefing(uuid,date,uuid) from public, anon, authenticated, service_role;
grant execute on function projection_private.write_waste_dish_evidence(uuid,date,jsonb),
  projection_private.waste_rollout_briefing(uuid,date,uuid),
  public.save_daily_recommendations_with_waste_evidence(uuid,date,jsonb,jsonb),
  public.waste_rollout_briefing(uuid,date,uuid) to service_role;

do $migration$
declare
  definition text := pg_get_functiondef('projection_private.purge_account(uuid)'::regprocedure);
  hook constant text := 'delete from projection_private.waste_assessment_surface_switches where restaurant_id = target;';
begin
  if position(hook in definition) = 0 then
    raise exception 'Waste evidence purge hook missing';
  end if;
  execute replace(definition, hook, $hook$
    delete from projection_private.waste_dish_evidence where restaurant_id = target;
    get diagnostics n = row_count;
    counts := counts || jsonb_build_object('waste_dish_evidence',n);

    delete from projection_private.waste_assessment_surface_switches where restaurant_id = target;$hook$);
end;
$migration$;

notify pgrst, 'reload schema';
commit;