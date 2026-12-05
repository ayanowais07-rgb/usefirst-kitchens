-- UseFirst cloud sync (optional). Run once in the Supabase SQL editor.
-- Each signed-in kitchen gets one row; Row Level Security keeps it private to that login.

create table if not exists public.kitchen_state (
  user_id    uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  kitchen    jsonb       not null default '{}'::jsonb,   -- name, donation partner, area
  items      jsonb       not null default '[]'::jsonb,   -- tonight's stock
  hot        boolean     not null default false,          -- hot kitchen switch
  log        jsonb       not null default '[]'::jsonb,   -- served / donated / binned entries
  updated_at timestamptz not null default now(),
  constraint kitchen_state_size check (pg_column_size(items) + pg_column_size(log) < 2000000)
);

alter table public.kitchen_state enable row level security;

drop policy if exists "read own kitchen" on public.kitchen_state;
drop policy if exists "add own kitchen" on public.kitchen_state;
drop policy if exists "update own kitchen" on public.kitchen_state;
drop policy if exists "delete own kitchen" on public.kitchen_state;

create policy "read own kitchen" on public.kitchen_state
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "add own kitchen" on public.kitchen_state
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "update own kitchen" on public.kitchen_state
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "delete own kitchen" on public.kitchen_state
  for delete to authenticated using ((select auth.uid()) = user_id);

revoke all on public.kitchen_state from anon;
grant select, insert, update, delete on public.kitchen_state to authenticated;
