begin;

create table public.value_dish_courses (
  restaurant_id uuid not null,
  dish_id uuid not null,
  effective_date date not null,
  revision bigint generated always as identity,
  category text not null check (category = lower(btrim(category)) and category <> ''),
  course text not null check (course = lower(btrim(course)) and course <> ''),
  check (category not in ('salad', 'salads') or course in ('starter', 'entree')),
  primary key (restaurant_id, dish_id, effective_date, revision),
  foreign key (restaurant_id, dish_id)
    references public.projection_dishes(restaurant_id, id) on delete cascade
);

alter table public.value_dish_courses enable row level security;
revoke all on public.value_dish_courses from public, anon, authenticated, service_role;
grant select, insert on public.value_dish_courses to service_role;

create trigger immutable before update or delete on public.value_dish_courses
for each row execute function projection_private.immutable_row();

create function projection_private.capture_value_category() returns trigger
language plpgsql set search_path = '' as $$
declare
  category text;
begin
  select lower(btrim(m.category)) into category
  from public.projection_dishes d
  join public.menu_items m on (m.restaurant_id, m.id) = (d.restaurant_id, d.menu_item_id)
  where (d.restaurant_id, d.id) = (new.restaurant_id, new.dish_id);

  new.trace := new.trace || jsonb_build_object('value_menu_category', category);
  return new;
end;
$$;

revoke all on function projection_private.capture_value_category()
  from public, anon, authenticated, service_role;
create trigger capture_value_category before insert on public.projection_forecast_dishes
for each row execute function projection_private.capture_value_category();

create function public.value_course_input(p_restaurant uuid, p_run uuid, p_date date)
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
        'category', coalesce(nullif(d.trace->>'value_menu_category', ''), a.category),
        'course', a.course
      ) order by d.dish_id)
      from public.projection_forecast_dishes d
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