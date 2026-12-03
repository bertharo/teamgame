-- Archetype Draft: private team spaces.
-- Adds NEW tables alongside the original single-deck tables (docs, profiles, app_owner), so the
-- current site keeps working until you switch over. Safe to re-run.
--
-- Who can do what:
--   * Creating a team needs the site creator passphrase (the one already stored in app_secret).
--   * Joining a team needs its join code (in the team's link).
--   * Players can only read teams they've joined, and only write their own rows.
--   * Each team has its own organizer key, which can reset that team only.

create extension if not exists pgcrypto with schema extensions;

create table if not exists public.teams (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[a-z0-9]{10,24}$'),
  name text not null check (char_length(btrim(name)) between 1 and 60),
  pack text not null default 'pm' check (pack in ('pm', 'gtm', 'nursing')),
  organizer_key_hash text not null,
  created_by uuid,
  created_at timestamptz not null default now()
);

create table if not exists public.team_members (
  team_id uuid not null references public.teams(id) on delete cascade,
  user_id uuid not null,
  role text not null default 'member' check (role in ('member', 'organizer')),
  joined_at timestamptz not null default now(),
  primary key (team_id, user_id)
);

create table if not exists public.team_docs (
  team_id uuid not null references public.teams(id) on delete cascade,
  collection text not null check (collection in ('cards', 'votes', 'charter', 'peer')),
  id uuid not null,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (team_id, collection, id),
  constraint team_docs_data_size check (pg_column_size(data) < 32768)
);

create table if not exists public.team_profiles (
  team_id uuid not null references public.teams(id) on delete cascade,
  user_id uuid not null,
  name text not null check (char_length(btrim(name)) between 1 and 60),
  updated_at timestamptz not null default now(),
  primary key (team_id, user_id)
);

create index if not exists team_members_user_idx on public.team_members (user_id);

alter table public.teams enable row level security;
alter table public.team_members enable row level security;
alter table public.team_docs enable row level security;
alter table public.team_profiles enable row level security;

grant select on public.teams to authenticated;
grant select on public.team_members to authenticated;
grant select, insert, update, delete on public.team_docs to authenticated;
grant select, insert, update on public.team_profiles to authenticated;
revoke all on public.teams, public.team_members, public.team_docs, public.team_profiles from anon;

create or replace function public.is_team_member(t uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.team_members where team_id = t and user_id = auth.uid());
$$;
create or replace function public.is_team_organizer(t uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.team_members where team_id = t and user_id = auth.uid() and role = 'organizer');
$$;

-- teams: members can see their own team's name, pack and join code, but never the organizer key hash.
drop policy if exists "teams read own" on public.teams;
create policy "teams read own" on public.teams for select to authenticated using (public.is_team_member(id));
revoke select on public.teams from authenticated;
grant select (id, code, name, pack, created_at) on public.teams to authenticated;

drop policy if exists "members read own teams" on public.team_members;
create policy "members read own teams" on public.team_members for select to authenticated using (public.is_team_member(team_id));

drop policy if exists "team docs read" on public.team_docs;
drop policy if exists "team docs insert own" on public.team_docs;
drop policy if exists "team docs update own" on public.team_docs;
drop policy if exists "team docs delete own or organizer" on public.team_docs;
create policy "team docs read" on public.team_docs for select to authenticated using (public.is_team_member(team_id));
create policy "team docs insert own" on public.team_docs for insert to authenticated with check (id = auth.uid() and public.is_team_member(team_id));
create policy "team docs update own" on public.team_docs for update to authenticated using (id = auth.uid() and public.is_team_member(team_id)) with check (id = auth.uid() and public.is_team_member(team_id));
create policy "team docs delete own or organizer" on public.team_docs for delete to authenticated using (public.is_team_member(team_id) and (id = auth.uid() or public.is_team_organizer(team_id)));

drop policy if exists "team profiles read" on public.team_profiles;
drop policy if exists "team profiles insert own" on public.team_profiles;
drop policy if exists "team profiles update own" on public.team_profiles;
create policy "team profiles read" on public.team_profiles for select to authenticated using (public.is_team_member(team_id));
create policy "team profiles insert own" on public.team_profiles for insert to authenticated with check (user_id = auth.uid() and public.is_team_member(team_id));
create policy "team profiles update own" on public.team_profiles for update to authenticated using (user_id = auth.uid() and public.is_team_member(team_id)) with check (user_id = auth.uid() and public.is_team_member(team_id));

-- Random lowercase code, e.g. join codes and organizer keys.
create or replace function public.random_code(n int) returns text
language sql volatile set search_path = public, extensions as $$
  select string_agg(substr('abcdefghjkmnpqrstuvwxyz23456789', 1 + (get_byte(extensions.gen_random_bytes(1), 0) % 31), 1), '')
  from generate_series(1, n);
$$;

-- Create a team. Requires the site creator passphrase (stored hashed in app_secret).
-- Returns the join code and a one-time organizer key; the creator becomes the team's organizer.
create or replace function public.create_team(creator_passphrase text, team_name text, team_pack text)
returns table (team_id uuid, join_code text, organizer_key text)
language plpgsql security definer set search_path = public, extensions as $$
#variable_conflict use_column
declare h text; k text; c text; t uuid;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select pass_hash into h from public.app_secret where singleton;
  if h is null or extensions.crypt(creator_passphrase, h) <> h then raise exception 'wrong creator passphrase' using errcode = '28P01'; end if;
  if team_pack not in ('pm', 'gtm', 'nursing') then raise exception 'unknown pack'; end if;
  k := public.random_code(12);
  loop
    c := public.random_code(12);
    exit when not exists (select 1 from public.teams where code = c);
  end loop;
  insert into public.teams (code, name, pack, organizer_key_hash, created_by)
    values (c, btrim(team_name), team_pack, extensions.crypt(k, extensions.gen_salt('bf')), auth.uid())
    returning id into t;
  insert into public.team_members (team_id, user_id, role) values (t, auth.uid(), 'organizer');
  return query select t, c, k;
end $$;

-- Join a team by its code. Idempotent. Returns the team's public details.
create or replace function public.join_team(join_code text)
returns table (team_id uuid, name text, pack text, role text)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare t public.teams%rowtype;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select * into t from public.teams where code = lower(btrim(join_code));
  if not found then raise exception 'unknown team code' using errcode = 'P0002'; end if;
  insert into public.team_members (team_id, user_id) values (t.id, auth.uid()) on conflict do nothing;
  return query select t.id, t.name, t.pack, (select m.role from public.team_members m where m.team_id = t.id and m.user_id = auth.uid());
end $$;

-- Become an organizer of a team you've joined, by proving you know its organizer key.
create or replace function public.claim_team_organizer(t uuid, key text) returns boolean
language plpgsql security definer set search_path = public, extensions as $$
declare h text;
begin
  if auth.uid() is null or not public.is_team_member(t) then return false; end if;
  select organizer_key_hash into h from public.teams where id = t;
  if h is null or extensions.crypt(key, h) <> h then return false; end if;
  update public.team_members set role = 'organizer' where team_id = t and user_id = auth.uid();
  return true;
end $$;

-- Leave a team (removes your membership, your rows and your name in it).
create or replace function public.leave_team(t uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  delete from public.team_docs where team_id = t and id = auth.uid();
  delete from public.team_profiles where team_id = t and user_id = auth.uid();
  delete from public.team_members where team_id = t and user_id = auth.uid();
end $$;

revoke all on function public.create_team(text, text, text) from public, anon;
revoke all on function public.join_team(text) from public, anon;
revoke all on function public.claim_team_organizer(uuid, text) from public, anon;
revoke all on function public.leave_team(uuid) from public, anon;
revoke all on function public.random_code(int) from public, anon, authenticated;
grant execute on function public.create_team(text, text, text) to authenticated;
grant execute on function public.join_team(text) to authenticated;
grant execute on function public.claim_team_organizer(uuid, text) to authenticated;
grant execute on function public.leave_team(uuid) to authenticated;
grant execute on function public.is_team_member(uuid) to authenticated;
grant execute on function public.is_team_organizer(uuid) to authenticated;

do $$
begin
  begin alter publication supabase_realtime add table public.team_docs; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.team_profiles; exception when duplicate_object then null; end;
end $$;
