begin;

-- Same service window and menu history as before, plus the menu item behind each projection dish,
-- so dishes the POS never offered that night can be left out of their course.

create or replace function public.value_service_menu(p_restaurant uuid, p_date date)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with boundaries as (
    select day, projection_private.business_boundary(
      day, policy.time_zone, policy.cutoff_minutes
    ) as at_time
    from (values (p_date), (p_date + 1)) dates(day)
    cross join lateral (
      select time_zone, cutoff_minutes from public.value_policies
      where restaurant_id = p_restaurant and effective_date <= day
      order by effective_date desc limit 1
    ) policy
  ), service as (
    select a.at_time as opens, b.at_time as closes
    from boundaries a join boundaries b on b.day = a.day + 1
    where a.day = p_date and a.at_time < b.at_time
  ), opening as (
    select distinct on (h.source, h.source_id)
      h.source, h.source_id, h.observed_at, h.revision, h.state
    from public.value_menu_history h cross join service s
    where h.restaurant_id = p_restaurant and h.observed_at <= s.opens
    order by h.source, h.source_id, h.observed_at desc, h.revision desc
  ), history as (
    select * from opening where state is not null
    union all
    select h.source, h.source_id, h.observed_at, h.revision, h.state
    from public.value_menu_history h cross join service s
    where h.restaurant_id = p_restaurant
      and h.observed_at > s.opens and h.observed_at < s.closes
  )
  select jsonb_build_object(
    'restaurant_id', p_restaurant, 'business_date', p_date,
    'opens', s.opens, 'closes', s.closes,
    'history', coalesce((
      select jsonb_agg(to_jsonb(h) order by h.source, h.source_id, h.observed_at, h.revision)
      from history h
    ), '[]'::jsonb),
    'dishes', coalesce((
      select jsonb_agg(jsonb_build_object('dish_id', d.id, 'menu_item_id', d.menu_item_id) order by d.id)
      from public.projection_dishes d
      where d.restaurant_id = p_restaurant
    ), '[]'::jsonb)
  ) from service s;
$$;

revoke all on function public.value_service_menu(uuid,date) from public, anon, authenticated;
grant execute on function public.value_service_menu(uuid,date) to service_role;

notify pgrst, 'reload schema';
commit;