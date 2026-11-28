begin;

create table public.inventory_conversion_issues (
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  issue_key text not null,
  issue jsonb not null,
  resolved_at timestamptz,
  alerted_at timestamptz,
  primary key (restaurant_id, issue_key)
);
alter table public.inventory_conversion_issues enable row level security;
revoke all on public.inventory_conversion_issues from public, anon, authenticated;
grant select, insert, update, delete on public.inventory_conversion_issues to service_role;

alter table public.current_inventory add column inventory_incomplete boolean not null default false;

create function public.commit_inventory_build_with_conversion_issues(
  p_restaurant_id uuid, p_token uuid, p_rows jsonb, p_submission jsonb, p_issues jsonb
) returns jsonb
language plpgsql set search_path = '' as $$
declare
  inventory jsonb;
  alerts jsonb;
  observed_at timestamptz := clock_timestamp();
begin
  if jsonb_typeof(p_issues) is distinct from 'array' then
    raise exception 'Inventory conversion issues must be an array';
  end if;

  inventory := public.commit_inventory_build(p_restaurant_id, p_token, p_rows, p_submission);

  insert into public.inventory_conversion_issues as old (restaurant_id, issue_key, issue)
    select p_restaurant_id, value->>'key', value from jsonb_array_elements(p_issues)
    on conflict (restaurant_id, issue_key) do update set
      issue = excluded.issue, resolved_at = null,
      alerted_at = case
        when old.resolved_at is not null and excluded.issue->>'reason' = 'recipe_usage_conversion_required'
          then null else old.alerted_at end;

  update public.inventory_conversion_issues as open_issue set resolved_at = observed_at
    where open_issue.restaurant_id = p_restaurant_id and open_issue.resolved_at is null
      and not exists (
        select 1 from jsonb_array_elements(p_issues) current_issue
        where current_issue->>'key' = open_issue.issue_key
      );

  update public.current_inventory set inventory_incomplete = false
    where restaurant_id = p_restaurant_id and inventory_incomplete;

  if jsonb_array_length(p_issues) > 0 then
    update public.current_inventory as stock set inventory_incomplete = true
      where stock.restaurant_id = p_restaurant_id and exists (
        select 1 from jsonb_array_elements(p_issues) current_issue
          where (current_issue->>'ingredient_id')::uuid = stock.ingredient_id
      );
  end if;

  with reserved as (
    update public.inventory_conversion_issues set alerted_at = observed_at
      where restaurant_id = p_restaurant_id and resolved_at is null and alerted_at is null
      returning issue
  ) select coalesce(jsonb_agg(issue), '[]'::jsonb) into alerts from reserved;

  return jsonb_build_object('inventory', inventory, 'alerts', alerts);
end;
$$;

revoke all on function public.commit_inventory_build_with_conversion_issues(uuid,uuid,jsonb,jsonb,jsonb)
  from public, anon, authenticated;
grant execute on function public.commit_inventory_build_with_conversion_issues(uuid,uuid,jsonb,jsonb,jsonb)
  to service_role;

do $$
declare
  definition text := pg_get_functiondef(
    'projection_private.compact_waste_assessment_result(jsonb,date,jsonb)'::regprocedure
  );
  purge_hook constant text := 'delete from projection_private.waste_dish_evidence where restaurant_id = target;';
  hook constant text := $hook$where review.destination = 'review'
      ), '[]'::jsonb),$hook$;
begin
  if strpos(definition, hook) = 0 then
    raise exception 'Conversion review compaction hook was not found';
  end if;

  execute replace(definition, hook, $change$where review.destination = 'review'
      ), '[]'::jsonb) || coalesce((
        select jsonb_agg(entry.value order by entry.position)
        from jsonb_array_elements(coalesce(full_result->'needs_review', '[]'::jsonb)) with ordinality as entry(value, position)
        where entry.value->>'issue_key' is not null
      ), '[]'::jsonb),$change$);

  definition := pg_get_functiondef('projection_private.purge_account(uuid)'::regprocedure);
  if strpos(definition, purge_hook) = 0 then
    raise exception 'Account purge hook for inventory conversions was not found';
  end if;

  execute replace(definition, purge_hook, $insert$
    delete from public.inventory_conversion_issues where restaurant_id = target;
    get diagnostics n = row_count;
    counts := counts || jsonb_build_object('inventory_conversion_issues', n);
    $insert$ || purge_hook);
end;
$$;

notify pgrst, 'reload schema';
commit;