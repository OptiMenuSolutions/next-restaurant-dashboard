begin;

create table public.value_policies (
  restaurant_id uuid references public.restaurants(id),
  effective_date date not null,
  allowance_bps integer not null default 300 check (allowance_bps >= 0),
  time_zone text not null,
  cutoff_minutes int not null check (cutoff_minutes between 0 and 1439),
  recorded_at timestamptz not null,
  primary key (restaurant_id, effective_date)
);

create table public.value_nights (
  restaurant_id uuid not null,
  business_date date not null,
  revision integer not null check (revision > 0),
  request_id uuid not null,
  policy_date date not null,
  run_id uuid,
  status text not null check (status in ('pending','open','settled','audit')),
  profit_lift numeric check (abs(profit_lift) < 'Infinity'::numeric),
  waste_recovered numeric check (abs(waste_recovered) < 'Infinity'::numeric),
  reason text not null check (btrim(reason) <> ''),
  snapshot jsonb not null check (jsonb_typeof(snapshot) = 'object' and snapshot <> '{}'),
  recorded_at timestamptz not null,
  primary key (restaurant_id, business_date, revision),
  unique (restaurant_id, request_id),
  foreign key (restaurant_id, policy_date)
    references public.value_policies(restaurant_id, effective_date),
  foreign key (restaurant_id, run_id, business_date)
    references public.projection_forecast_nights(restaurant_id, run_id, target_date),
  check (status in ('pending','audit') or
    (run_id is not null and profit_lift is not null and waste_recovered is not null)),
  check (status <> 'audit' or (profit_lift is null and waste_recovered is null))
);

create index value_nights_policy on public.value_nights(restaurant_id, policy_date);
create index value_nights_run on public.value_nights(restaurant_id, run_id, business_date);
create unique index value_nights_final on public.value_nights(restaurant_id, business_date)
  where status = 'settled';

create function projection_private.guard_value_insert() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  timing jsonb;
  today date;
  previous public.value_nights;
begin
  new.recorded_at := clock_timestamp();
  timing := projection_private.run_timing(new.restaurant_id, new.recorded_at);
  today := (timing->>'business_date')::date;

  if tg_table_name = 'value_policies' then
    new.effective_date := today + 1;
    new.time_zone := timing->>'timezone';
    new.cutoff_minutes := (timing#>>'{settings,business_day_cutoff_minutes}')::int;
    return new;
  end if;

  select max(effective_date) into new.policy_date from public.value_policies
  where restaurant_id = new.restaurant_id and effective_date <= new.business_date;
  if new.policy_date is null or new.business_date >= today then
    raise exception 'Service date is outside the completed tracking period';
  end if;

  select * into previous from public.value_nights
  where restaurant_id = new.restaurant_id and business_date = new.business_date
  order by revision desc limit 1;
  if new.revision <> coalesce(previous.revision, 0) + 1 then
    raise exception 'Stale nightly revision';
  end if;
  if (new.status = 'audit') <> coalesce(previous.status in ('settled','audit'), false) then
    raise exception 'Only audit entries may follow settlement';
  end if;
  return new;
end;
$$;

revoke all on function projection_private.guard_value_insert()
  from public, anon, authenticated, service_role;

do $$
declare
  t text;
  d text := pg_get_functiondef('projection_private.purge_account(uuid)'::regprocedure);
  anchor text := '''projection_forecast_dishes'',';
begin
  foreach t in array array['value_policies','value_nights'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role', t);
    execute format('grant select, insert on public.%I to service_role', t);
    execute format('create trigger validate_insert before insert on public.%I
      for each row execute function projection_private.guard_value_insert()', t);
    execute format('create trigger immutable before update or delete on public.%I
      for each row execute function projection_private.immutable_row()', t);
  end loop;
  if strpos(d, anchor) = 0 then raise exception 'Missing account purge hook'; end if;
  execute replace(d, anchor, '''value_nights'',''value_policies'',' || anchor);
end;
$$;

create view public.value_current with (security_invoker = true) as
select distinct on (restaurant_id, business_date) *
from public.value_nights where status <> 'audit'
order by restaurant_id, business_date, revision desc;

revoke all on public.value_current from public, anon, authenticated, service_role;
grant select on public.value_current to service_role;

create function public.restaurant_inventory_policy(p_restaurant_id uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select to_jsonb(p) || jsonb_build_object('allowance_changes', coalesce((
    select jsonb_agg(to_jsonb(c) order by c.effective_date)
    from public.value_policies c
    where c.restaurant_id = p.restaurant_id and c.effective_date > p.effective_date
  ), '[]'::jsonb))
  from public.value_policies p where p.restaurant_id = p_restaurant_id
  order by p.effective_date limit 1;
$$;

revoke all on function public.restaurant_inventory_policy(uuid) from public, anon, authenticated;
grant execute on function public.restaurant_inventory_policy(uuid) to service_role;

notify pgrst, 'reload schema';
commit;