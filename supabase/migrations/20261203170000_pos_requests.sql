-- Requests sent from the "Request your POS" form on the POS Integrations page.
-- Only /api/pos-requests writes here, with the service role. Row level
-- security is on with no policies, so the browser can neither read nor write.
begin;

create table public.pos_requests (
  id uuid primary key,
  created_at timestamptz not null default now(),
  name text not null check (char_length(name) between 1 and 120),
  email text not null check (char_length(email) between 3 and 254),
  restaurant text not null check (char_length(restaurant) between 1 and 160),
  locations integer not null check (locations between 1 and 99999),
  pos text not null check (char_length(pos) between 1 and 160),
  notes text not null default '' check (char_length(notes) <= 1500)
);

alter table public.pos_requests enable row level security;
revoke all on table public.pos_requests from anon, authenticated;

commit;
