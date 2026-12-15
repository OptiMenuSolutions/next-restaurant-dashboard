begin;

-- What each dish actually sold for on a service date: POS revenue over plates for the sales rows
-- whose item name matches the dish's menu item. source is csv when every row came from a sales
-- upload. Dishes whose name matches more than one projection dish are left out.
create function public.value_service_prices(p_restaurant uuid, p_date date)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with sales as (
    select lower(btrim(s.item_name)) as item, s.quantity_sold, s.revenue, s.upload_session_id
    from public.pos_sales s
    where s.restaurant_id = p_restaurant and s.sale_date = p_date
  ), names as (
    select lower(btrim(m.name)) as item, (array_agg(distinct d.id))[1] as dish_id
    from public.menu_items m
    join public.projection_dishes d on d.restaurant_id = m.restaurant_id and d.menu_item_id = m.id
    where m.restaurant_id = p_restaurant
    group by lower(btrim(m.name))
    having count(distinct d.id) = 1
  ), prices as (
    select n.dish_id, sum(s.revenue) / sum(s.quantity_sold) as price
    from sales s join names n using (item)
    where s.quantity_sold > 0 and s.revenue is not null
    group by n.dish_id
    having sum(s.quantity_sold) > 0
  )
  select jsonb_build_object(
    'source', case
      when exists (select 1 from sales where upload_session_id is null) then 'pos'
      when exists (select 1 from sales) then 'csv'
    end,
    'dishes', coalesce((
      select jsonb_agg(jsonb_build_object('dish_id', dish_id, 'price', price) order by dish_id) from prices
    ), '[]'::jsonb)
  );
$$;

revoke all on function public.value_service_prices(uuid,date) from public, anon, authenticated;
grant execute on function public.value_service_prices(uuid,date) to service_role;

-- Same nightly sales as before. Picks saved before the ticket writer recorded each pick's dish ID
-- are matched by title, the way the writer matches them now.
create or replace function public.value_service_sales(p_restaurant uuid, p_date date)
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

  -- Picks saved before the ticket writer recorded dish IDs are matched by title.
  select coalesce(array_agg(coalesce(t->>'value_dish_id',
    projection_private.value_pick_id(p_restaurant, t->>'title')::text)), '{}'::text[])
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

-- Days on which an ingredient's usage ran well past the stock on record (spec v2.2 missing-invoice
-- check). The morning job keeps this list current; the owner's answers are kept separately.
create table public.value_shortfalls (
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  ingredient_key text not null check (btrim(ingredient_key) <> ''),
  business_date date not null,
  ingredient_id uuid references public.ingredients(id) on delete set null,
  ingredient_name text not null,
  unit text,
  used numeric not null check (used >= 0),
  on_record numeric not null check (on_record >= 0),
  missing numeric not null check (missing > 0),
  detected_at timestamptz not null default now(),
  primary key (restaurant_id, ingredient_key, business_date)
);

create table public.value_shortfall_answers (
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  ingredient_key text not null check (btrim(ingredient_key) <> ''),
  business_date date not null,
  answer text not null check (answer in ('invoice_uploaded', 'bought_elsewhere', 'count_off', 'recipes_differ')),
  answered_by uuid,
  answered_at timestamptz not null default now(),
  primary key (restaurant_id, ingredient_key, business_date)
);

-- One row per restaurant, morning and projection run once the morning job has finished,
-- so the hourly cron runs each restaurant once per projection.
create table public.value_runs (
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  business_date date not null,
  forecast_run_id uuid not null,
  detail jsonb not null default '{}'::jsonb,
  recorded_at timestamptz not null default now(),
  primary key (restaurant_id, business_date, forecast_run_id)
);

alter table public.value_shortfalls enable row level security;
alter table public.value_shortfall_answers enable row level security;
alter table public.value_runs enable row level security;
revoke all on public.value_shortfalls, public.value_shortfall_answers, public.value_runs
  from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.value_shortfalls to service_role;
grant select, insert on public.value_shortfall_answers to service_role;
grant select, insert on public.value_runs to service_role;

notify pgrst, 'reload schema';
commit;