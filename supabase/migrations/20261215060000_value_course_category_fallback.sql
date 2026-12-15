begin;

-- Forecasts made before the category capture was installed have no menu category on them.
-- For those, fall back to the dish's current menu category. Newer forecasts are unchanged.
create or replace function public.value_course_input(p_restaurant uuid, p_run uuid, p_date date)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'night', jsonb_build_object(
      'restaurant_id', n.restaurant_id, 'run_id', n.run_id, 'target_date', n.target_date,
      'availability', n.availability, 'expected', n.expected,
      'trace', jsonb_build_object('share_status', n.trace->'share_status',
                                 'categories', n.trace->'categories')
    ),
    'dishes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'dish_id', d.dish_id, 'share', d.share,
        'trace', jsonb_build_object('status', d.trace->'status', 'active', d.trace->'active'),
        'category', coalesce(nullif(d.trace->>'value_menu_category', ''), a.category,
                             nullif(lower(btrim(m.category)), '')),
        'course', a.course,
        'price', m.price::numeric,
        'ingredient_names', coalesce((
          select jsonb_agg(g.name order by g.name)
          from (
            select ci.ingredient_id
            from public.menu_item_components c
            join public.component_ingredients ci on ci.component_id = c.id
            where c.menu_item_id = m.id
            union
            select f.ingredient_id
            from public.menu_item_ingredients f
            where f.menu_item_id = m.id
          ) r
          join public.ingredients g on g.id = r.ingredient_id
        ), '[]'::jsonb)
      ) order by d.dish_id)
      from public.projection_forecast_dishes d
      left join public.projection_dishes pd
        on (pd.restaurant_id, pd.id) = (d.restaurant_id, d.dish_id)
      left join public.menu_items m
        on (m.restaurant_id, m.id) = (pd.restaurant_id, pd.menu_item_id)
      left join lateral (
        select c.category, c.course from public.value_dish_courses c
        where (c.restaurant_id, c.dish_id) = (d.restaurant_id, d.dish_id)
          and c.effective_date <= d.target_date
        order by c.effective_date desc, c.revision desc limit 1
      ) a on (nullif(d.trace->>'value_menu_category', '') is null
              or d.trace->>'value_menu_category' = a.category)
      where (d.restaurant_id, d.run_id, d.target_date) = (n.restaurant_id, n.run_id, n.target_date)
    ), '[]'::jsonb)
  ) from public.projection_forecast_nights n
  where (n.restaurant_id, n.run_id, n.target_date) = (p_restaurant, p_run, p_date);
$$;

revoke all on function public.value_course_input(uuid, uuid, date)
  from public, anon, authenticated;
grant execute on function public.value_course_input(uuid, uuid, date) to service_role;

notify pgrst, 'reload schema';
commit;