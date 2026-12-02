-- Archetype Draft: database setup for Supabase.
-- Run this once in your project's SQL Editor (Dashboard -> SQL Editor -> New query -> paste -> Run).
-- It is safe to run again: every statement is idempotent.
--
-- After running it, set the organizer passphrase with ONE extra statement that you
-- do NOT commit anywhere (see README, "Set your organizer passphrase").

create extension if not exists pgcrypto with schema extensions;

-- One row per player per collection: cards, votes (leadership-style votes), charter.
-- The row id is always the player's auth user id, so each player owns exactly one row per collection.
create table if not exists public.docs (
  collection text not null,
  id uuid not null,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (collection, id),
  constraint docs_data_size check (pg_column_size(data) < 32768)
);

-- Display names (players type their own; there is no email or password).
create table if not exists public.profiles (
  user_id uuid primary key default auth.uid(),
  name text not null check (char_length(btrim(name)) between 1 and 60),
  updated_at timestamptz not null default now()
);

-- Who the organizer is (can reset all cards). Single row.
create table if not exists public.app_owner (
  singleton boolean primary key default true check (singleton),
  owner_id uuid
);

-- Hash of the organizer passphrase. No policies, so clients can never read it.
create table if not exists public.app_secret (
  singleton boolean primary key default true check (singleton),
  pass_hash text not null
);

-- Table privileges for signed-in players. Newer Supabase projects don't grant these on new tables
-- automatically. Row-level security below still decides which rows each player can touch.
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.docs to authenticated;
grant select, insert, update on public.profiles to authenticated;
grant select on public.app_owner to authenticated;
revoke all on public.app_secret from anon, authenticated;
revoke all on public.docs, public.profiles, public.app_owner from anon;

-- Allowed collections (cards, leadership votes, charter entries, peer strength picks).
-- Dropped and re-added so re-running this file upgrades older installs.
alter table public.docs drop constraint if exists docs_collection_check;
alter table public.docs add constraint docs_collection_check check (collection in ('cards', 'votes', 'charter', 'peer'));

alter table public.docs enable row level security;
alter table public.profiles enable row level security;
alter table public.app_owner enable row level security;
alter table public.app_secret enable row level security;

create or replace function public.is_owner() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.app_owner where owner_id = auth.uid());
$$;

-- docs: everyone signed in reads; you write only your own rows; the organizer may delete any row.
drop policy if exists "docs read" on public.docs;
drop policy if exists "docs insert own" on public.docs;
drop policy if exists "docs update own" on public.docs;
drop policy if exists "docs delete own or organizer" on public.docs;
create policy "docs read" on public.docs for select to authenticated using (true);
create policy "docs insert own" on public.docs for insert to authenticated with check (id = auth.uid());
create policy "docs update own" on public.docs for update to authenticated using (id = auth.uid()) with check (id = auth.uid());
create policy "docs delete own or organizer" on public.docs for delete to authenticated using (id = auth.uid() or public.is_owner());

-- profiles: everyone signed in reads names; you write only your own.
drop policy if exists "profiles read" on public.profiles;
drop policy if exists "profiles insert own" on public.profiles;
drop policy if exists "profiles update own" on public.profiles;
create policy "profiles read" on public.profiles for select to authenticated using (true);
create policy "profiles insert own" on public.profiles for insert to authenticated with check (user_id = auth.uid());
create policy "profiles update own" on public.profiles for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- app_owner: readable so the page can tell who the organizer is; written only by claim_owner().
drop policy if exists "owner read" on public.app_owner;
create policy "owner read" on public.app_owner for select to authenticated using (true);

-- Become the organizer by proving you know the passphrase.
create or replace function public.claim_owner(passphrase text) returns boolean
language plpgsql security definer set search_path = public, extensions as $$
declare h text;
begin
  if auth.uid() is null then return false; end if;
  select pass_hash into h from public.app_secret where singleton;
  if h is null or extensions.crypt(passphrase, h) <> h then return false; end if;
  insert into public.app_owner (singleton, owner_id) values (true, auth.uid())
    on conflict (singleton) do update set owner_id = excluded.owner_id;
  return true;
end $$;
revoke all on function public.claim_owner(text) from public, anon;
grant execute on function public.claim_owner(text) to authenticated;
revoke all on function public.is_owner() from public, anon;
grant execute on function public.is_owner() to authenticated;

-- Live updates for the team deck.
do $$
begin
  begin alter publication supabase_realtime add table public.docs; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.profiles; exception when duplicate_object then null; end;
end $$;
