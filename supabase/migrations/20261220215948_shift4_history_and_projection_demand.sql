-- Reconstructed from the live OptiMenu schema on 2026-12-20.
-- Captures the historical Shift4 import, shared rate budget, approval, and
-- projection history boundary work already applied in the SQL Editor.
-- Intended for version control and clean-environment replay.
-- Existing import receipts, cooldown state and customer data are not exported.

begin;
set local search_path to public, pg_catalog;

create table if not exists public."shift4_history_imports" (
    "id" uuid default gen_random_uuid() not null,
    "restaurant_id" uuid not null,
    "connection_id" uuid not null,
    "shift4_location_id" integer not null,
    "requested_days" integer default 112 not null,
    "requested_at" timestamp with time zone default clock_timestamp() not null,
    "status" text default 'pending'::text not null,
    "target_from" date,
    "target_until" date,
    "next_business_date" date,
    "verified_nights" integer default 0 not null,
    "confirmed_available_from" date,
    "next_attempt_at" timestamp with time zone default clock_timestamp() not null,
    "last_error" text,
    "completed_at" timestamp with time zone,
    "updated_at" timestamp with time zone default clock_timestamp() not null,
    "lease_token" uuid,
    "lease_expires_at" timestamp with time zone,
    "attempts" integer default 0 not null,
    "operational_timezone" text,
    "cutoff_minutes" integer,
    "confirmed_at" timestamp with time zone,
    "confirmed_by" uuid,
    "partial_approval_reason" text,
    constraint "shift4_history_imports_check" CHECK (((target_from IS NULL) OR (target_until IS NULL) OR (target_from <= target_until))),
    constraint "shift4_history_imports_connection_id_fkey" FOREIGN KEY (connection_id) REFERENCES pos_connections(id) ON DELETE CASCADE,
    constraint "shift4_history_imports_cutoff_minutes_check" CHECK (((cutoff_minutes >= 0) AND (cutoff_minutes <= 1439))),
    constraint "shift4_history_imports_pkey" PRIMARY KEY (id),
    constraint "shift4_history_imports_requested_days_check" CHECK (((requested_days >= 1) AND (requested_days <= 112))),
    constraint "shift4_history_imports_restaurant_id_fkey" FOREIGN KEY (restaurant_id) REFERENCES restaurants(id) ON DELETE CASCADE,
    constraint "shift4_history_imports_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'running'::text, 'waiting'::text, 'needs_review'::text, 'complete'::text, 'cancelled'::text]))),
    constraint "shift4_history_imports_verified_nights_check" CHECK ((verified_nights >= 0))
);
CREATE INDEX IF NOT EXISTS shift4_history_due_idx ON public.shift4_history_imports USING btree (next_attempt_at) WHERE (status = ANY (ARRAY['pending'::text, 'waiting'::text]));
CREATE UNIQUE INDEX IF NOT EXISTS shift4_history_one_active_import ON public.shift4_history_imports USING btree (connection_id, shift4_location_id) WHERE (status = ANY (ARRAY['pending'::text, 'running'::text, 'waiting'::text, 'needs_review'::text]));
alter table public."shift4_history_imports" enable row level security;
revoke all on table public."shift4_history_imports" from public, anon, authenticated;
grant all on table public."shift4_history_imports" to service_role;

create table if not exists public."shift4_history_receipts" (
    "import_id" uuid not null,
    "business_date" date not null,
    "observed_at" timestamp with time zone not null,
    "provider_ticket_total" integer not null,
    "pages_retrieved" integer not null,
    "snapshot" jsonb not null,
    "created_at" timestamp with time zone default clock_timestamp() not null,
    constraint "shift4_history_receipts_import_id_fkey" FOREIGN KEY (import_id) REFERENCES shift4_history_imports(id) ON DELETE CASCADE,
    constraint "shift4_history_receipts_pages_retrieved_check" CHECK ((pages_retrieved >= 1)),
    constraint "shift4_history_receipts_pkey" PRIMARY KEY (import_id, business_date),
    constraint "shift4_history_receipts_provider_ticket_total_check" CHECK ((provider_ticket_total >= 0)),
    constraint "shift4_history_receipts_snapshot_check" CHECK ((jsonb_typeof(snapshot) = 'object'::text))
);
alter table public."shift4_history_receipts" enable row level security;
revoke all on table public."shift4_history_receipts" from public, anon, authenticated;
grant all on table public."shift4_history_receipts" to service_role;

create table if not exists public."shift4_projection_rate_budget" (
    "id" integer not null,
    "request_times" timestamp with time zone[] default '{}'::timestamp with time zone[] not null,
    "blocked_until" timestamp with time zone default '-infinity'::timestamp with time zone not null,
    constraint "shift4_projection_rate_budget_id_check" CHECK ((id = 1)),
    constraint "shift4_projection_rate_budget_pkey" PRIMARY KEY (id)
);
alter table public."shift4_projection_rate_budget" enable row level security;
revoke all on table public."shift4_projection_rate_budget" from public, anon, authenticated;
grant all on table public."shift4_projection_rate_budget" to service_role;

alter table public.shift4_history_imports
    add column if not exists partial_approval_reason text;

insert into public.shift4_projection_rate_budget (id)
values (1) on conflict (id) do nothing;

alter table public.projection_restaurant_config
    add column if not exists initial_shift4_history_import_id uuid;

do $migration$
begin
    if not exists (
        select 1 from pg_constraint
        where conrelid = 'public.projection_restaurant_config'::regclass
          and conname = 'projection_restaurant_config_initial_shift4_history_import_fkey'
    ) then
        alter table public.projection_restaurant_config
            add constraint projection_restaurant_config_initial_shift4_history_import_fkey
            foreign key (initial_shift4_history_import_id)
            references public.shift4_history_imports(id) on delete set null;
    end if;
end;
$migration$;

CREATE OR REPLACE FUNCTION public.shift4_projection_rate_gate(p_retry_after_ms bigint DEFAULT NULL::bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
    v_now timestamptz;
    v_times timestamptz[];
    v_blocked_until timestamptz;
    v_retry_at timestamptz;
    v_limit integer := 60;
begin
    select request_times, blocked_until
    into strict v_times, v_blocked_until
    from public.shift4_projection_rate_budget
    where id = 1
    for update;

    v_now := clock_timestamp();

    select coalesce(
        array_agg(t order by t),
        '{}'::timestamptz[]
    )
    into v_times
    from unnest(v_times) as x(t)
    where t > v_now - interval '1 hour';

    -- Record a provider-mandated cooldown.
    if p_retry_after_ms is not null then

        if p_retry_after_ms < 0 then
            raise exception 'Invalid retry delay';
        end if;

        v_blocked_until := greatest(
            v_blocked_until,
            v_now + (
                greatest(p_retry_after_ms, 600000)
                * interval '1 millisecond'
            )
        );

        update public.shift4_projection_rate_budget
        set request_times = v_times,
            blocked_until = v_blocked_until
        where id = 1;

        return jsonb_build_object(
            'allowed', false,
            'retry_at', v_blocked_until,
            'reason', 'provider_rate_limit'
        );
    end if;

    -- Respect an existing shared cooldown.
    if v_blocked_until > v_now then
        return jsonb_build_object(
            'allowed', false,
            'retry_at', v_blocked_until,
            'reason', 'provider_rate_limit'
        );
    end if;

    -- Enforce the rolling hourly request budget.
    if cardinality(v_times) >= v_limit then
        v_retry_at := v_times[1] + interval '1 hour';

        return jsonb_build_object(
            'allowed', false,
            'retry_at', v_retry_at,
            'reason', 'hourly_budget'
        );
    end if;

    -- Atomically reserve a request.
    v_times := array_append(v_times, v_now);

    update public.shift4_projection_rate_budget
    set request_times = v_times,
        blocked_until = v_blocked_until
    where id = 1;

    return jsonb_build_object(
        'allowed', true,
        'remaining', v_limit - cardinality(v_times)
    );
end;
$function$;
revoke all on function public.shift4_projection_rate_gate(p_retry_after_ms bigint) from public, anon, authenticated, service_role;
grant execute on function public.shift4_projection_rate_gate(p_retry_after_ms bigint) to service_role;

CREATE OR REPLACE FUNCTION projection_private.register_shift4_history_import()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
    if new.provider <> 'shift4'
       or new.status <> 'connected'
       or new.shift4_location_id is null then
        return new;
    end if;

    if tg_op = 'UPDATE' then
        if old.status = 'connected'
           and old.provider = new.provider
           and old.shift4_location_id
               is not distinct from new.shift4_location_id then
            return new;
        end if;
    end if;

    insert into public.shift4_history_imports (
        restaurant_id,
        connection_id,
        shift4_location_id,
        requested_days
    )
    values (
        new.restaurant_id,
        new.id,
        new.shift4_location_id,
        112
    )
    on conflict (
        connection_id,
        shift4_location_id
    )
    where status in (
        'pending',
        'running',
        'waiting',
        'needs_review'
    )
    do nothing;

    return new;
end;
$function$;
revoke all on function projection_private.register_shift4_history_import() from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.shift4_history_claim()
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
    j public.shift4_history_imports;
begin
    select h.*
    into j
    from public.shift4_history_imports h
    join public.pos_connections c
      on c.id = h.connection_id
     and c.restaurant_id = h.restaurant_id
     and c.shift4_location_id = h.shift4_location_id
    join public.restaurants r
      on r.id = h.restaurant_id
    where c.provider = 'shift4'
      and c.status = 'connected'
      and r.deactivated_at is null
      and (
          (
              h.status in ('pending', 'waiting')
              and h.next_attempt_at <= clock_timestamp()
          )
          or (
              h.status = 'running'
              and h.lease_expires_at <= clock_timestamp()
          )
      )
    order by h.next_attempt_at, h.requested_at
    limit 1
    for update of h skip locked;

    if not found then
        return jsonb_build_object('claimed', false);
    end if;

    update public.shift4_history_imports
    set status = 'running',
        lease_token = gen_random_uuid(),
        lease_expires_at =
            clock_timestamp() + interval '6 minutes',
        attempts = attempts + 1,
        updated_at = clock_timestamp()
    where id = j.id
    returning * into j;

    return jsonb_build_object(
        'claimed', true,
        'job', to_jsonb(j)
    );
end;
$function$;
revoke all on function public.shift4_history_claim() from public, anon, authenticated, service_role;
grant execute on function public.shift4_history_claim() to service_role;

CREATE OR REPLACE FUNCTION public.shift4_history_save_day(p_import_id uuid, p_lease_token uuid, p_business_date date, p_observed_at timestamp with time zone, p_ticket_total integer, p_pages_retrieved integer, p_snapshot jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
    j public.shift4_history_imports;
    v_complete boolean;
    v_source jsonb;
begin
    select *
    into strict j
    from public.shift4_history_imports
    where id = p_import_id
    for update;

    if j.status <> 'running'
       or j.lease_token is distinct from p_lease_token
       or j.lease_token is null
       or j.lease_expires_at <= clock_timestamp() then

        raise exception 'SHIFT4_HISTORY_LEASE_CONFLICT';
    end if;

    if not exists (
        select 1
        from public.pos_connections c
        join public.restaurants r
          on r.id = c.restaurant_id
        where c.id = j.connection_id
          and c.restaurant_id = j.restaurant_id
          and c.shift4_location_id = j.shift4_location_id
          and c.provider = 'shift4'
          and c.status = 'connected'
          and r.deactivated_at is null
    ) then
        raise exception 'SHIFT4_HISTORY_CONNECTION_CHANGED';
    end if;

    if j.next_business_date is null
       or j.target_from is null
       or j.target_until is null
       or p_business_date is distinct from j.next_business_date
       or p_business_date < j.target_from
       or p_business_date > j.target_until then

        raise exception 'SHIFT4_HISTORY_CURSOR_INVALID';
    end if;

    if p_snapshot->>'restaurant_id'
        is distinct from j.restaurant_id::text then

        raise exception 'SHIFT4_HISTORY_TENANT_MISMATCH';
    end if;

    if jsonb_typeof(p_snapshot->'sources')
        is distinct from 'array' then

        raise exception 'SHIFT4_HISTORY_SNAPSHOT_INVALID';
    end if;

    if jsonb_array_length(p_snapshot->'sources') <> 1 then
        raise exception 'SHIFT4_HISTORY_SNAPSHOT_INVALID';
    end if;

    v_source := p_snapshot->'sources'->0;

    if v_source->>'connection_id'
        is distinct from j.connection_id::text
       or v_source->>'provider'
        is distinct from 'shift4'
       or v_source->'complete'
        is distinct from 'true'::jsonb then

        raise exception 'SHIFT4_HISTORY_SOURCE_INVALID';
    end if;

    insert into public.shift4_history_receipts (
        import_id,
        business_date,
        observed_at,
        provider_ticket_total,
        pages_retrieved,
        snapshot
    )
    values (
        j.id,
        p_business_date,
        p_observed_at,
        p_ticket_total,
        p_pages_retrieved,
        p_snapshot
    )
    on conflict (import_id, business_date)
    do update set
        observed_at = excluded.observed_at,
        provider_ticket_total =
            excluded.provider_ticket_total,
        pages_retrieved = excluded.pages_retrieved,
        snapshot = excluded.snapshot;

    v_complete := p_business_date = j.target_from;

    update public.shift4_history_imports
    set next_business_date = case
            when v_complete then null
            else p_business_date - 1
        end,
        verified_nights = (
            select count(*)::integer
            from public.shift4_history_receipts
            where import_id = j.id
        ),
        status = case
            when v_complete then 'complete'
            else 'pending'
        end,
        completed_at = case
            when v_complete then clock_timestamp()
            else null
        end,
        lease_token = null,
        lease_expires_at = null,
        next_attempt_at = clock_timestamp(),
        last_error = null,
        updated_at = clock_timestamp()
    where id = j.id
    returning * into j;

    return to_jsonb(j);
end;
$function$;
revoke all on function public.shift4_history_save_day(p_import_id uuid, p_lease_token uuid, p_business_date date, p_observed_at timestamp with time zone, p_ticket_total integer, p_pages_retrieved integer, p_snapshot jsonb) from public, anon, authenticated, service_role;
grant execute on function public.shift4_history_save_day(p_import_id uuid, p_lease_token uuid, p_business_date date, p_observed_at timestamp with time zone, p_ticket_total integer, p_pages_retrieved integer, p_snapshot jsonb) to service_role;

CREATE OR REPLACE FUNCTION public.shift4_history_coverage(p_import_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
declare
    j public.shift4_history_imports;

    v_receipts integer;
    v_missing integer;
    v_sales_days integer;

    v_first_sale date;
    v_last_sale date;

    v_usable_days integer := 0;
    v_weeks integer := 0;
    v_proposed_from date;
begin
    select *
    into strict j
    from public.shift4_history_imports
    where id = p_import_id;

    if j.target_from is null
       or j.target_until is null then

        return jsonb_build_object(
            'status', 'not_initialized',
            'requested_days', j.requested_days,
            'recommended_weeks', 0
        );
    end if;

    select count(*)::integer
    into v_receipts
    from public.shift4_history_receipts r
    where r.import_id = j.id
      and r.business_date between
          j.target_from and j.target_until;

    select count(*)::integer
    into v_missing
    from generate_series(
        j.target_from::timestamp,
        j.target_until::timestamp,
        interval '1 day'
    ) as d(day)
    where not exists (
        select 1
        from public.shift4_history_receipts r
        where r.import_id = j.id
          and r.business_date = d.day::date
    );

    -- Identify dates supported by actual positive
    -- sales activity rather than merely API responses.
    select
        count(*)::integer,
        min(r.business_date),
        max(r.business_date)
    into
        v_sales_days,
        v_first_sale,
        v_last_sale
    from public.shift4_history_receipts r
    where r.import_id = j.id
      and r.business_date between
          j.target_from and j.target_until
      and exists (
          select 1
          from jsonb_array_elements(
              r.snapshot->'sources'
          ) as s(source)
          cross join lateral jsonb_array_elements(
              s.source->'tickets'
          ) as t(ticket)
          cross join lateral jsonb_array_elements(
              t.ticket->'lines'
          ) as l(line)
          where t.ticket->>'state' = 'closed'
            and l.line->>'kind' in ('sale', 'comp')
            and l.line->>'non_sales_revenue'
                is distinct from 'true'
            and case
                when l.line->>'quantity'
                    ~ '^[+-]?[0-9]+(\.[0-9]+)?$'
                then
                    (l.line->>'quantity')::numeric > 0
                else false
            end
      );

    if v_first_sale is not null then
        v_usable_days :=
            j.target_until - v_first_sale + 1;

        v_weeks := least(
            16,
            floor(v_usable_days / 7.0)::integer
        );

        if v_weeks > 0 then
            v_proposed_from :=
                j.target_until - (v_weeks * 7) + 1;
        end if;
    end if;

    return jsonb_build_object(
        'import_id', j.id,
        'restaurant_id', j.restaurant_id,

        'status', case
            when j.status <> 'complete'
                or v_missing > 0
                then 'import_incomplete'
            when v_first_sale is null
                then 'no_sales_evidence'
            when v_weeks = 0
                then 'less_than_one_week'
            else 'coverage_proposed'
        end,

        'requested_days', j.requested_days,
        'target_from', j.target_from,
        'target_until', j.target_until,

        'verified_receipts', v_receipts,
        'missing_dates', v_missing,

        'dates_with_positive_sales', v_sales_days,
        'earliest_observed_sale', v_first_sale,
        'latest_observed_sale', v_last_sale,

        'observed_history_span_days', v_usable_days,

        'recommended_weeks', case
            when j.status = 'complete'
                 and v_missing = 0
            then v_weeks
            else 0
        end,

        'proposed_available_from', case
            when j.status = 'complete'
                 and v_missing = 0
            then v_proposed_from
            else null
        end,

        'confirmed_available_from',
            j.confirmed_available_from
    );
end;
$function$;
revoke all on function public.shift4_history_coverage(p_import_id uuid) from public, anon, authenticated, service_role;
grant execute on function public.shift4_history_coverage(p_import_id uuid) to service_role;

CREATE OR REPLACE FUNCTION public.shift4_history_confirm(p_import_id uuid, p_restaurant_id uuid, p_actor_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
    j public.shift4_history_imports;
    assessment jsonb;
    boundary date;
begin
    if not exists (
        select 1
        from public.profiles
        where id = p_actor_id
          and role = 'admin'
    ) then
        raise exception 'SHIFT4_HISTORY_ADMIN_REQUIRED';
    end if;

    select *
    into strict j
    from public.shift4_history_imports
    where id = p_import_id
      and restaurant_id = p_restaurant_id
    for update;

    if not exists (
        select 1
        from public.pos_connections c
        join public.restaurants r
          on r.id = c.restaurant_id
        where c.id = j.connection_id
          and c.restaurant_id = j.restaurant_id
          and c.shift4_location_id = j.shift4_location_id
          and c.provider = 'shift4'
          and c.status = 'connected'
          and r.deactivated_at is null
    ) then
        raise exception 'SHIFT4_HISTORY_CONNECTION_CHANGED';
    end if;

    if j.confirmed_available_from is not null then
        return public.shift4_history_coverage(j.id);
    end if;

    assessment :=
        public.shift4_history_coverage(j.id);

    if assessment->>'status'
        is distinct from 'coverage_proposed' then

        raise exception 'SHIFT4_HISTORY_COVERAGE_NOT_READY';
    end if;

    boundary :=
        (assessment->>'proposed_available_from')::date;

    if boundary is null then
        raise exception 'SHIFT4_HISTORY_BOUNDARY_REQUIRED';
    end if;

    update public.shift4_history_imports
    set confirmed_available_from = boundary,
        confirmed_at = clock_timestamp(),
        confirmed_by = p_actor_id,
        updated_at = clock_timestamp()
    where id = j.id;

    return public.shift4_history_coverage(j.id);
end;
$function$;
revoke all on function public.shift4_history_confirm(p_import_id uuid, p_restaurant_id uuid, p_actor_id uuid) from public, anon, authenticated, service_role;
grant execute on function public.shift4_history_confirm(p_import_id uuid, p_restaurant_id uuid, p_actor_id uuid) to service_role;

CREATE OR REPLACE FUNCTION public.shift4_history_confirm_partial(p_import_id uuid, p_restaurant_id uuid, p_actor_id uuid, p_expected_next_business_date date, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
    j public.shift4_history_imports;
    v_first date;
    v_last date;
    v_count integer;
    v_coverage jsonb;
begin
    if not exists (
        select 1
        from public.profiles
        where id = p_actor_id
          and role = 'admin'
    ) then
        raise exception 'SHIFT4_HISTORY_ADMIN_REQUIRED';
    end if;

    if p_reason is null
       or length(trim(p_reason)) < 20 then
        raise exception 'SHIFT4_HISTORY_PARTIAL_REASON_REQUIRED';
    end if;

    select *
    into strict j
    from public.shift4_history_imports
    where id = p_import_id
      and restaurant_id = p_restaurant_id
    for update;

    if j.status not in ('waiting', 'needs_review')
       or j.lease_token is not null
       or j.confirmed_available_from is not null then
        raise exception 'SHIFT4_HISTORY_PARTIAL_NOT_ELIGIBLE';
    end if;

    if j.target_from is null
       or j.target_until is null
       or j.next_business_date is null
       or j.next_business_date
           is distinct from p_expected_next_business_date then
        raise exception 'SHIFT4_HISTORY_CURSOR_CHANGED';
    end if;

    if not exists (
        select 1
        from public.pos_connections c
        join public.restaurants r
          on r.id = c.restaurant_id
        where c.id = j.connection_id
          and c.restaurant_id = j.restaurant_id
          and c.shift4_location_id = j.shift4_location_id
          and c.provider = 'shift4'
          and c.status = 'connected'
          and r.deactivated_at is null
    ) then
        raise exception 'SHIFT4_HISTORY_CONNECTION_CHANGED';
    end if;

    select
        min(business_date),
        max(business_date),
        count(*)::integer
    into
        v_first,
        v_last,
        v_count
    from public.shift4_history_receipts
    where import_id = j.id;

    -- Require a contiguous, verified suffix of the
    -- original requested historical window.
    if v_count < 7
       or v_first is null
       or v_last is distinct from j.target_until
       or v_first < j.target_from
       or v_first is distinct from j.next_business_date + 1
       or v_count <> v_last - v_first + 1 then
        raise exception 'SHIFT4_HISTORY_PARTIAL_COVERAGE_INVALID';
    end if;

    -- Preserve requested_days so the original requested
    -- duration remains distinguishable from actual coverage.
    update public.shift4_history_imports
    set
        target_from = v_first,
        next_business_date = null,
        verified_nights = v_count,
        status = 'complete',
        completed_at = clock_timestamp(),
        updated_at = clock_timestamp(),
        partial_approval_reason = trim(p_reason),
        lease_token = null,
        lease_expires_at = null
    where id = j.id;

    v_coverage := public.shift4_history_coverage(j.id);

    -- Do not approve a range lacking sales evidence.
    if v_coverage->>'status'
        is distinct from 'coverage_proposed' then
        raise exception 'SHIFT4_HISTORY_PARTIAL_COVERAGE_NOT_READY';
    end if;

    -- Reuse the existing administrative confirmation.
    return public.shift4_history_confirm(
        j.id,
        j.restaurant_id,
        p_actor_id
    );
end;
$function$;
revoke all on function public.shift4_history_confirm_partial(p_import_id uuid, p_restaurant_id uuid, p_actor_id uuid, p_expected_next_business_date date, p_reason text) from public, anon, authenticated, service_role;
grant execute on function public.shift4_history_confirm_partial(p_import_id uuid, p_restaurant_id uuid, p_actor_id uuid, p_expected_next_business_date date, p_reason text) to service_role;

CREATE OR REPLACE FUNCTION projection_private.initial_shift4_history_floor(p_restaurant_id uuid)
 RETURNS date
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
    select h.confirmed_available_from
    from public.projection_restaurant_config c
    join public.shift4_history_imports h
      on h.id = c.initial_shift4_history_import_id
     and h.restaurant_id = c.restaurant_id
    where c.restaurant_id = p_restaurant_id
      and h.status = 'complete';
$function$;
revoke all on function projection_private.initial_shift4_history_floor(p_restaurant_id uuid) from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION projection_private.effective_history_start(p_restaurant_id uuid, p_first_data_date date, p_onboarding_date date)
 RETURNS date
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
    select greatest(
        least(p_first_data_date, p_onboarding_date),
        projection_private.initial_shift4_history_floor(
            p_restaurant_id
        )
    );
$function$;
revoke all on function projection_private.effective_history_start(p_restaurant_id uuid, p_first_data_date date, p_onboarding_date date) from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION projection_private.source_covered(rid uuid, day date)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select day>=coalesce(projection_private.initial_shift4_history_floor(rid),'-infinity'::date) and exists(
    select 1 from public.projection_pos_source_windows w
    where w.restaurant_id=rid
      and (w.valid_from is null or w.valid_from<=day)
      and (w.valid_until is null or day<w.valid_until)
  )
  and not exists(
    select 1 from public.projection_dirty_nights d
    where d.restaurant_id=rid and d.business_date=day and d.requires_source
  )
  and not exists(
    select 1 from public.projection_pos_source_repairs p
    where p.restaurant_id=rid and (
      exists(
        select 1 from public.projection_pos_source_windows w
        where w.restaurant_id=rid and w.connection_id=p.connection_id
          and (w.valid_from is null or w.valid_from<=day)
          and (w.valid_until is null or day<w.valid_until)
      )
      or day>=(projection_private.pos_source_clock(rid,null,p.last_failure_at)->>'business_date')::date
    )
  )
  and not exists(
    select 1 from public.projection_job_leases l
    join public.projection_jobs j on j.id=l.job_id and j.restaurant_id=l.restaurant_id
    where l.restaurant_id=rid and l.expires_at>clock_timestamp()
      and day=any(j.source_exclusions)
  );
$function$;
revoke all on function projection_private.source_covered(rid uuid, day date) from public, anon, authenticated, service_role;
grant execute on function projection_private.source_covered(rid uuid, day date) to service_role;

CREATE OR REPLACE FUNCTION public.projection_dispatch()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare rid uuid; t jsonb; job public.projection_jobs; ids jsonb:='[]'; errors jsonb:='[]'; day date; first_day date; onboard date;
begin
  for rid in select c.restaurant_id from public.projection_restaurant_config c join public.restaurants r on r.id=c.restaurant_id
    where c.enabled and r.deactivated_at is null order by c.restaurant_id loop
    begin
      perform pg_advisory_xact_lock(hashtextextended('optimenu:projection-ingest:'||rid::text,0));
      t:=projection_private.run_timing(rid,clock_timestamp());
      day:=(t->>'business_date')::date;

      if t->>'first_data_date' is null or t->>'concept_type' is null or t->>'onboarding_completed_at' is null then
        raise exception 'PROJECTION_INITIAL_SETUP_REQUIRED';
      end if;

      onboard:=(projection_private.pos_source_clock(rid,null,(t->>'onboarding_completed_at')::timestamptz)->>'business_date')::date;
      first_day:=projection_private.effective_history_start(rid,(t->>'first_data_date')::date,onboard);
      if first_day>=day then raise exception 'PROJECTION_HISTORY_BOUNDARY_REQUIRED'; end if;

      insert into public.projection_run_state(restaurant_id,backfill_from,backfill_until,cursor_date)
        values(rid,first_day,day-1,first_day) on conflict(restaurant_id) do nothing;

      if exists(select 1 from public.projection_run_state where restaurant_id=rid and (backfill_from is null or backfill_from>first_day)) then
        update public.projection_run_state set backfill_from=first_day,backfill_until=day-1,cursor_date=first_day,
          phase='observe',backfill_complete=false where restaurant_id=rid;
      end if;

      insert into public.projection_jobs(restaurant_id,business_date,model_major,job_kind)
        values(rid,day,4,'forecast') on conflict do nothing;

      -- No backdated forecasts after an outage.
      update public.projection_jobs set status='missed',stage='deadline',
        last_error='{"code":"PROJECTION_PUBLISH_DEADLINE","kind":"missed"}',updated_at=clock_timestamp()
        where restaurant_id=rid and job_kind not in ('backfill','maintenance') and run_id is null and status not in ('missed','disabled')
          and (business_date<day or (business_date=day and clock_timestamp()>=(t->>'deadline_at')::timestamptz));

      if exists(select 1 from public.projection_run_state where restaurant_id=rid and not backfill_complete) then
        insert into public.projection_jobs(restaurant_id,business_date,model_major,job_kind)
          select rid,day,4,'backfill' where not exists(select 1 from public.projection_jobs where restaurant_id=rid
            and job_kind='backfill' and status in ('pending','waiting','running','failed')) on conflict do nothing;
      end if;

      if exists(select 1 from public.projection_dirty_nights where restaurant_id=rid and (not requires_source or business_date>=coalesce(projection_private.initial_shift4_history_floor(rid),'-infinity'::date))) then
        insert into public.projection_jobs(restaurant_id,business_date,model_major,job_kind)
          values(rid,day,4,'maintenance') on conflict(restaurant_id,business_date,model_major,job_kind)
          do update set status=case when projection_jobs.status='succeeded' then 'pending' else projection_jobs.status end;
      end if;

      for job in select j.* from public.projection_jobs j
        where j.restaurant_id=rid and j.status in ('pending','waiting','failed','running')
        and j.due_at<=clock_timestamp()
        and not exists(select 1 from public.projection_job_leases l where l.restaurant_id=rid and l.expires_at>clock_timestamp())
        and (j.job_kind='backfill' or exists(select 1 from public.projection_run_state s where s.restaurant_id=rid and s.backfill_complete))
        order by (j.job_kind='backfill') desc,j.created_at limit 1
      loop
        ids:=ids||jsonb_build_array(job.id);
      end loop;

      update public.projection_run_state set setup_error=null where restaurant_id=rid;
    exception when others then
      errors:=errors||jsonb_build_array(jsonb_build_object('restaurant_id',rid,'code',sqlerrm));
      insert into public.projection_run_state(restaurant_id,setup_error) values(rid,jsonb_build_object('code',sqlerrm))
        on conflict(restaurant_id) do update set setup_error=excluded.setup_error;
    end;
  end loop;

  return jsonb_build_object('jobs',ids,'errors',errors);
end $function$;
revoke all on function public.projection_dispatch() from public, anon, authenticated, service_role;
grant execute on function public.projection_dispatch() to service_role;

CREATE OR REPLACE FUNCTION public.projection_publish(jid uuid, tok uuid, snapshot_at timestamp with time zone, source_digest text, plan jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare j public.projection_jobs; fresh jsonb; r public.projection_forecast_runs;
  n jsonb; d jsonb; head uuid; old_guard text;
  total numeric; allocated numeric; counts integer; expected_count integer;
begin
  select * into strict j from public.projection_jobs where id=jid;

  perform pg_advisory_xact_lock(hashtextextended('optimenu:projection-settings:'||j.model_major::text,0));
  perform pg_advisory_xact_lock(hashtextextended('optimenu:projection-calendar',0));
  perform pg_advisory_xact_lock(hashtextextended('optimenu:projection-ingest:'||j.restaurant_id::text,0));

  select * into j from public.projection_jobs where id=jid for update;

  if j.run_id is not null then
    return jsonb_build_object('status','succeeded','run_id',j.run_id,'retry',true);
  end if;

  j:=projection_private.require_lease(jid,tok);
  if not exists(select 1 from public.projection_restaurant_config c join public.restaurants rest_row on rest_row.id=c.restaurant_id
    where c.restaurant_id=j.restaurant_id and c.enabled and rest_row.deactivated_at is null) then
    update public.projection_jobs set status='disabled',stage='disabled',last_error=' {"code":"PROJECTION_PUBLICATION_NOT_ENABLED","kind":"disabled"}' where id=jid;
    delete from public.projection_job_leases where job_id=jid and token=tok;
    return jsonb_build_object('status','disabled','code','PROJECTION_PUBLICATION_NOT_ENABLED');
  end if;
  if j.job_kind in ('backfill','maintenance') then raise exception 'This job cannot publish'; end if;

  fresh:=projection_private.run_inputs(j.restaurant_id,j.business_date,snapshot_at);
  if fresh->>'context_digest' is distinct from source_digest then
    raise exception 'PROJECTION_SOURCE_CHANGED' using errcode='PT409';
  end if;

  if snapshot_at>clock_timestamp() or plan->>'restaurant_id' is distinct from j.restaurant_id::text
    or plan->>'run_date' is distinct from j.business_date::text
    or (plan->>'model_major')::integer is distinct from j.model_major
    or jsonb_typeof(plan->'nights') is distinct from 'array' or jsonb_array_length(plan->'nights')<>8
    or (plan->'settings_snapshot') is distinct from fresh->'timing'->'settings'
  then raise exception 'Invalid scoped forecast plan'; end if;

  if not coalesce((fresh->'backfill'->>'complete')::boolean,false)
    or (fresh->'backfill'->>'from')::date is null
    or (fresh->'backfill'->>'from')::date>projection_private.effective_history_start(j.restaurant_id,(fresh->'timing'->>'first_data_date')::date,
      (projection_private.pos_source_clock(j.restaurant_id,null,
        (fresh->'timing'->>'onboarding_completed_at')::timestamptz)->>'business_date')::date)
  then raise exception 'PROJECTION_BACKFILL_INCOMPLETE'; end if;

  select id into head from public.projection_forecast_runs x
    where restaurant_id=j.restaurant_id and run_date=j.business_date and model_major=j.model_major
    and not exists(select 1 from public.projection_forecast_runs child where child.supersedes_id=x.id);

  if j.job_kind='forecast' and head is not null then
    update public.projection_jobs set run_id=head,status='succeeded' where id=jid;
    delete from public.projection_job_leases where job_id=jid and token=tok;
    return jsonb_build_object('status','succeeded','run_id',head,'retry',true);
  end if;

  if j.job_kind like 'force:%' and (head is null or head is distinct from j.parent_run_id) then
    raise exception 'PROJECTION_FORCE_CONFLICT' using errcode='PT409';
  end if;

  if (select count(distinct v->>'business_date') from jsonb_array_elements(plan->'nights') v)<>8 then
    raise exception 'Duplicate forecast date';
  end if;

  old_guard:=current_setting('optimenu.projection_publish',true);

  begin
    perform set_config('optimenu.projection_publish','on',true);

    insert into public.projection_forecast_runs(
      restaurant_id,run_date,model_major,global_version_id,restaurant_version_id,
      settings_snapshot,settings_digest,calibration_key,source_through,supersedes_id,trace,job_id
    ) values(
      j.restaurant_id,j.business_date,j.model_major,(fresh->'timing'->'global_version'->>'id')::uuid,
      (fresh->'timing'->'restaurant_version'->>'id')::uuid,plan->'settings_snapshot',plan->>'settings_digest',
      plan->>'calibration_key',(plan->>'source_through')::date,
      case when j.job_kind like 'force:%' then head else null end,
      (plan->'trace')||jsonb_build_object('source_digest',source_digest,'snapshot_at',snapshot_at),jid
    ) returning * into r;

    select count(*) into expected_count from public.projection_dishes
      where restaurant_id=j.restaurant_id and forecastable;

    for n in select * from jsonb_array_elements(plan->'nights') loop
      if jsonb_typeof(n->'dishes') is distinct from 'array' or jsonb_array_length(n->'dishes')<>expected_count then
        raise exception 'Incomplete dish archive';
      end if;

      insert into public.projection_forecast_nights(
        restaurant_id,run_id,target_date,days_ahead,availability,expected,low,high,confidence,trace
      ) values(
        j.restaurant_id,r.id,(n->>'business_date')::date,(n->>'days_ahead')::integer,n->>'availability',
        (n->>'expected')::numeric,(n->>'low')::numeric,(n->>'high')::numeric,n->>'confidence',n->'trace'
      );

      for d in select * from jsonb_array_elements(n->'dishes') loop
        if not exists(select 1 from public.projection_dishes
          where id=(d->>'dish_id')::uuid and restaurant_id=j.restaurant_id and forecastable) then
          raise exception 'Foreign or non-forecastable dish';
        end if;

        insert into public.projection_forecast_dishes(
          restaurant_id,run_id,target_date,dish_id,share,expected,low,high,confidence,trace
        ) values(
          j.restaurant_id,r.id,(n->>'business_date')::date,(d->>'dish_id')::uuid,(d->>'share')::numeric,
          (d->>'expected')::numeric,(d->>'low')::numeric,(d->>'high')::numeric,d->>'confidence',d->'trace'
        );
      end loop;

      if n->>'availability'='available' and n->'trace'->>'share_status'='needs_baseline' and
        (jsonb_typeof(n->'trace'->'partial_categories') is distinct from 'array'
          or jsonb_array_length(n->'trace'->'partial_categories')=0
          or position('partial categories' in coalesce(n->>'confidence',''))=0) then
        raise exception 'Undisclosed partial category availability';
      end if;

      if n->'trace'->>'share_status'='ok' then
        select sum(expected),sum(share),count(*) filter(where expected is null or share is null)
          into total,allocated,counts
          from public.projection_forecast_dishes
          where restaurant_id=j.restaurant_id and run_id=r.id and target_date=(n->>'business_date')::date;

        if counts>0 or abs(total-(n->>'expected')::numeric)>1e-9*greatest(1,abs(total),abs((n->>'expected')::numeric))
          or abs(allocated-1)>1e-9 then
          raise exception 'Forecast does not conserve units or shares';
        end if;
      elsif coalesce(n->'trace'->>'share_status','') not in ('closed','needs_baseline') then
        raise exception 'Missing allocation trace';
      end if;
    end loop;

    perform set_config('optimenu.projection_publish',coalesce(old_guard,''),true);
  exception when sqlstate 'PT410' or sqlstate 'PT403' then
    perform set_config('optimenu.projection_publish',coalesce(old_guard,''),true);
    update public.projection_jobs set status=case when sqlstate='PT403' then 'disabled' else 'missed' end,stage=case when sqlstate='PT403' then 'disabled' else 'deadline' end,
      last_error=jsonb_build_object('kind',case when sqlstate='PT403' then 'disabled' else 'missed' end,'code',sqlerrm) where id=jid;
    delete from public.projection_job_leases where job_id=jid and token=tok;
    return jsonb_build_object('status',case when sqlstate='PT403' then 'disabled' else 'missed' end,'code',sqlerrm);
  end;

  update public.projection_jobs set status='succeeded',stage='published',run_id=r.id,
    last_error=null,updated_at=clock_timestamp() where id=jid;
  delete from public.projection_job_leases where job_id=jid and token=tok;

  return jsonb_build_object('status','succeeded','run_id',r.id,'retry',false,'issued_at',r.issued_at);
end $function$;
revoke all on function public.projection_publish(jid uuid, tok uuid, snapshot_at timestamp with time zone, source_digest text, plan jsonb) from public, anon, authenticated, service_role;
grant execute on function public.projection_publish(jid uuid, tok uuid, snapshot_at timestamp with time zone, source_digest text, plan jsonb) to service_role;

CREATE OR REPLACE FUNCTION public.projection_work(jid uuid, tok uuid, repair boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  j public.projection_jobs;
  r public.projection_pos_source_repairs;
  c public.pos_connections;
  source_window public.projection_pos_source_windows;
  state public.projection_run_state;
  dates jsonb;
  timing jsonb;
  local_day date;
begin
  j:=projection_private.require_lease(jid,tok);
  timing:=projection_private.run_timing(j.restaurant_id,clock_timestamp());

  if repair then
    for r in select * from public.projection_pos_source_repairs
      where restaurant_id=j.restaurant_id order by connection_id
    loop
      begin
        select * into strict c from public.pos_connections
          where id=r.connection_id and restaurant_id=j.restaurant_id;

        if c.status is distinct from r.observed_status or c.status not in ('connected','disconnected') then
          raise exception 'Source identity needs reconciliation';
        end if;

        select * into source_window from public.projection_pos_source_windows
          where restaurant_id=j.restaurant_id and connection_id=c.id
          order by valid_until desc nulls first,id limit 1;

        local_day:=(projection_private.pos_source_clock(
          j.restaurant_id,to_jsonb(c)->>'shift4_timezone',r.last_failure_at
        )->>'business_date')::date;

        if c.status='disconnected' and source_window.id is not null and source_window.valid_until is null then
          update public.projection_pos_source_windows
            set valid_until=greatest(local_day+1,coalesce(valid_from,local_day)+1),
                lifecycle_context=jsonb_build_object(
                  'operation','repair_disconnect','observed_at',r.last_failure_at
                )
            where id=source_window.id;
        elsif c.status='connected' and (source_window.id is null or source_window.valid_until is not null) then
          insert into public.projection_pos_source_windows(
            restaurant_id,connection_id,provider,valid_from,lifecycle_context
          )
          values(
            j.restaurant_id,c.id,c.provider,
            case when source_window.id is null then null else local_day end,
            jsonb_build_object('operation','repair_connect','observed_at',r.last_failure_at)
          );
        end if;

        delete from public.projection_pos_source_repairs
          where restaurant_id=r.restaurant_id and connection_id=r.connection_id;
      exception when others then
        update public.projection_pos_source_repairs set error_code=sqlstate
          where restaurant_id=r.restaurant_id and connection_id=r.connection_id;
      end;
    end loop;

    perform public.projection_repair_menu(j.restaurant_id);
  end if;

  select * into strict state from public.projection_run_state
    where restaurant_id=j.restaurant_id;

  if j.job_kind='backfill' then
    select jsonb_agg(jsonb_build_object(
      'business_date',day::date,'generation',d.generation
    ) order by day) into dates
    from generate_series(
      state.cursor_date,least(state.backfill_until,state.cursor_date+6),interval '1 day'
    ) day
    left join public.projection_dirty_nights d
      on d.restaurant_id=j.restaurant_id and d.business_date=day::date;
  elsif repair then
    select coalesce(jsonb_agg(jsonb_build_object(
      'business_date',business_date,'generation',generation
    ) order by business_date),'[]') into dates
    from (
      select * from public.projection_dirty_nights
      where restaurant_id=j.restaurant_id and requires_source and business_date>=coalesce(projection_private.initial_shift4_history_floor(j.restaurant_id),'-infinity'::date)
        and business_date<(timing->>'business_date')::date
      order by attempted_at nulls first,business_date limit 14
    ) affected;
  else
    select jsonb_agg(jsonb_build_object(
      'business_date',x.day,'generation',d.generation
    ) order by x.day) into dates
    from (
      select day::date from generate_series(
        (timing->>'business_date')::date-7,
        (timing->>'business_date')::date-1,
        interval '1 day'
      ) day
      where j.job_kind<>'maintenance' and day::date>=coalesce(projection_private.initial_shift4_history_floor(j.restaurant_id),'-infinity'::date)
      union
      select business_date from (
        select business_date from public.projection_dirty_nights
        where restaurant_id=j.restaurant_id and requires_source and business_date>=coalesce(projection_private.initial_shift4_history_floor(j.restaurant_id),'-infinity'::date)
          and business_date<(timing->>'business_date')::date
        order by attempted_at nulls first,business_date limit 14
      ) oldest
    ) x
    left join public.projection_dirty_nights d
      on d.restaurant_id=j.restaurant_id and d.business_date=x.day;
  end if;

  select coalesce(jsonb_agg(n||jsonb_build_object(
    'covered',exists(
      select 1 from public.projection_pos_source_windows w
      where w.restaurant_id=j.restaurant_id
        and (w.valid_from is null or w.valid_from<=(n->>'business_date')::date)
        and (w.valid_until is null or w.valid_until>(n->>'business_date')::date)
    )
  ) order by n->>'business_date'),'[]')
  into dates from jsonb_array_elements(coalesce(dates,'[]')) n;

  update public.projection_dirty_nights set attempted_at=clock_timestamp()
    where restaurant_id=j.restaurant_id
      and business_date in (
        select (n->>'business_date')::date from jsonb_array_elements(dates) n
      );

  return jsonb_build_object(
    'dates',dates,'backfill',to_jsonb(state),'timing',timing,'initial_history_floor',projection_private.initial_shift4_history_floor(j.restaurant_id),
    'calendar_dates',coalesce((
      select jsonb_agg(jsonb_build_object(
        'business_date',business_date,'generation',generation
      ))
      from public.projection_dirty_nights
      where restaurant_id=j.restaurant_id and not requires_source
    ),'[]')
  );
end $function$;
revoke all on function public.projection_work(jid uuid, tok uuid, repair boolean) from public, anon, authenticated, service_role;
grant execute on function public.projection_work(jid uuid, tok uuid, repair boolean) to service_role;

CREATE OR REPLACE FUNCTION public.shift4_history_enable_projections(p_import_id uuid, p_restaurant_id uuid, p_actor_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
    j public.shift4_history_imports;
    result jsonb;
begin
    if not exists (
        select 1
        from public.profiles
        where id = p_actor_id
          and role = 'admin'
    ) then
        raise exception 'SHIFT4_HISTORY_ADMIN_REQUIRED';
    end if;

    perform pg_advisory_xact_lock(
        hashtextextended(
            'optimenu:projection-settings:4',
            0
        )
    );

    perform pg_advisory_xact_lock(
        hashtextextended(
            'optimenu:projection-ingest:' ||
            p_restaurant_id::text,
            0
        )
    );

    select *
    into strict j
    from public.shift4_history_imports
    where id = p_import_id
      and restaurant_id = p_restaurant_id
    for update;

    if not exists (
        select 1
        from public.pos_connections c
        join public.restaurants r
          on r.id = c.restaurant_id
        where c.id = j.connection_id
          and c.restaurant_id = j.restaurant_id
          and c.shift4_location_id = j.shift4_location_id
          and c.provider = 'shift4'
          and c.status = 'connected'
          and r.deactivated_at is null
    ) then
        raise exception 'SHIFT4_HISTORY_CONNECTION_CHANGED';
    end if;

    if j.status <> 'complete'
       or j.confirmed_available_from is null then

        raise exception 'SHIFT4_HISTORY_NOT_CONFIRMED';
    end if;

    -- Do not reset established projection history.
    if exists (
        select 1
        from public.projection_run_state
        where restaurant_id = p_restaurant_id
          and backfill_from is not null
    ) then
        raise exception 'PROJECTION_ALREADY_INITIALIZED';
    end if;

    -- Avoid activating a restaurant whose dishes
    -- have not yet been mapped for projections.
    if not exists (
        select 1
        from public.projection_pos_item_map m
        join public.projection_dishes d
          on d.id = m.dish_id
         and d.restaurant_id = m.restaurant_id
        where m.restaurant_id = p_restaurant_id
          and m.pos_system = 'shift4'
          and d.forecastable
          and m.valid_from <= j.target_until
          and (
              m.valid_until is null
              or m.valid_until >
                  j.confirmed_available_from
          )
    ) then
        raise exception 'PROJECTION_MENU_MAPPING_REQUIRED';
    end if;

    update public.projection_restaurant_config
    set initial_shift4_history_import_id = j.id
    where restaurant_id = p_restaurant_id;

    if not found then
        raise exception 'PROJECTION_INITIAL_SETUP_REQUIRED';
    end if;

    -- Reuse the existing projection activation
    -- procedure and its onboarding/setup checks.
    result := public.projection_enable(
        p_restaurant_id,
        true,
        p_actor_id,
        j.confirmed_available_from,
        null
    );

    return result || jsonb_build_object(
        'history_import_id', j.id,
        'first_data_date', j.confirmed_available_from,
        'historical_weeks',
            (
                j.target_until -
                j.confirmed_available_from + 1
            ) / 7
    );
end;
$function$;
revoke all on function public.shift4_history_enable_projections(p_import_id uuid, p_restaurant_id uuid, p_actor_id uuid) from public, anon, authenticated, service_role;
grant execute on function public.shift4_history_enable_projections(p_import_id uuid, p_restaurant_id uuid, p_actor_id uuid) to service_role;

drop trigger if exists shift4_register_history_import on public.pos_connections;
CREATE TRIGGER shift4_register_history_import AFTER INSERT OR UPDATE OF status, provider, shift4_location_id ON public.pos_connections FOR EACH ROW EXECUTE FUNCTION projection_private.register_shift4_history_import();

-- Register existing connected locations that have never had an import.
insert into public.shift4_history_imports (
    restaurant_id, connection_id, shift4_location_id, requested_days
)
select c.restaurant_id, c.id, c.shift4_location_id, 112
from public.pos_connections c
join public.restaurants r on r.id = c.restaurant_id
where c.provider = 'shift4'
  and c.status = 'connected'
  and c.shift4_location_id is not null
  and r.deactivated_at is null
  and not exists (
      select 1 from public.shift4_history_imports h
      where h.connection_id = c.id
        and h.shift4_location_id = c.shift4_location_id
  )
on conflict (connection_id, shift4_location_id)
    where status in ('pending', 'running', 'waiting', 'needs_review')
do nothing;

commit;

