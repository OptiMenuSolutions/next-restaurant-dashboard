begin;

create table public.value_menu_history (
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  source text not null check (source in ('menu_items', 'pos_menu_items')),
  source_id uuid not null,
  observed_at timestamptz not null default clock_timestamp(),
  revision bigint generated always as identity,
  state jsonb,
  primary key (restaurant_id, source, source_id, observed_at, revision)
);

alter table public.value_menu_history enable row level security;
revoke all on public.value_menu_history from public, anon, authenticated, service_role;
grant select on public.value_menu_history to service_role;

create function projection_private.value_menu_state(source text, item jsonb)
returns jsonb language sql immutable set search_path = '' as $$
  select case when source = 'pos_menu_items' then jsonb_build_object(
    'menu_item_id', item->'menu_item_id', 'pos_system', item->'pos_system',
    'external_id', item->'external_id', 'price', item->'price',
    'is_active', item->'is_active', 'removed_at', item->'removed_at'
  ) else jsonb_build_object('price', item->'price', 'archived_at', item->'archived_at') end;
$$;

create function projection_private.record_value_menu_state() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  previous_state jsonb;
  current_state jsonb;
begin
  if tg_op <> 'INSERT' then
    previous_state := projection_private.value_menu_state(tg_table_name, to_jsonb(old));
  end if;
  if tg_op <> 'DELETE' then
    current_state := projection_private.value_menu_state(tg_table_name, to_jsonb(new));
  end if;

  if tg_op = 'UPDATE' and (old.restaurant_id, old.id) = (new.restaurant_id, new.id)
    and previous_state = current_state then
    return null;
  end if;

  if tg_op = 'DELETE' or (tg_op = 'UPDATE' and
      (old.restaurant_id, old.id) is distinct from (new.restaurant_id, new.id)) then
    insert into public.value_menu_history (restaurant_id, source, source_id, state)
    select old.restaurant_id, tg_table_name, old.id, null
    from public.restaurants where id = old.restaurant_id;
  end if;
  if tg_op <> 'DELETE' then
    insert into public.value_menu_history (restaurant_id, source, source_id, state)
    select new.restaurant_id, tg_table_name, new.id, current_state
    from public.restaurants where id = new.restaurant_id;
  end if;
  return null;
end;
$$;

revoke all on function projection_private.value_menu_state(text,jsonb),
  projection_private.record_value_menu_state() from public, anon, authenticated, service_role;

lock table public.menu_items, public.pos_menu_items in share row exclusive mode;

create trigger record_value_menu_state after insert or delete or
  update of id, restaurant_id, price, archived_at on public.menu_items
for each row execute function projection_private.record_value_menu_state();

create trigger record_value_menu_state after insert or delete or
  update of id, restaurant_id, pos_system, external_id, menu_item_id, price, is_active, removed_at
on public.pos_menu_items for each row execute function projection_private.record_value_menu_state();

insert into public.value_menu_history (restaurant_id, source, source_id, state)
select m.restaurant_id, 'menu_items', m.id,
  projection_private.value_menu_state('menu_items', to_jsonb(m))
from public.menu_items m
union all
select p.restaurant_id, 'pos_menu_items', p.id,
  projection_private.value_menu_state('pos_menu_items', to_jsonb(p))
from public.pos_menu_items p;

notify pgrst, 'reload schema';
commit;