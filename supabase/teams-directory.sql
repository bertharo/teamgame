-- Archetype Draft: team directory, team PINs and open team creation.
-- Run after supabase/teams.sql. Safe to re-run.
--
-- * Anyone signed in can see the LIST of team names (not their cards) and pick their team.
-- * Joining from the list needs the team's PIN (set by whoever created the team).
--   Invite links (?team=CODE) still join without a PIN.
-- * Anyone can create a team (no site passphrase): a name, a pack and a PIN of 6+ characters.
--   Each person can create up to 5 teams; team names must be unique.

alter table public.teams add column if not exists join_pin_hash text;
alter table public.teams add column if not exists listed boolean not null default true;
create unique index if not exists teams_name_unique on public.teams (lower(btrim(name)));

-- The directory: names, packs and member counts only. Never codes, keys, cards or people.
create or replace function public.list_teams()
returns table (team_id uuid, name text, pack text, members bigint, has_pin boolean, is_member boolean)
language sql stable security definer set search_path = public as $$
  select t.id, t.name, t.pack,
         (select count(*) from public.team_members m where m.team_id = t.id),
         t.join_pin_hash is not null,
         exists (select 1 from public.team_members m where m.team_id = t.id and m.user_id = auth.uid())
  from public.teams t
  where t.listed and auth.uid() is not null
  order by lower(t.name);
$$;

-- Join a listed team with its PIN.
create or replace function public.join_team_with_pin(t uuid, pin text)
returns table (team_id uuid, name text, pack text, role text)
language plpgsql security definer set search_path = public, extensions as $$
#variable_conflict use_column
declare tm public.teams%rowtype;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select * into tm from public.teams where id = t and listed;
  if not found then raise exception 'unknown team' using errcode = 'P0002'; end if;
  if tm.join_pin_hash is null then raise exception 'this team joins by invite link only' using errcode = '28P01'; end if;
  if extensions.crypt(coalesce(pin, ''), tm.join_pin_hash) <> tm.join_pin_hash then raise exception 'wrong pin' using errcode = '28P01'; end if;
  insert into public.team_members (team_id, user_id) values (tm.id, auth.uid()) on conflict do nothing;
  return query select tm.id, tm.name, tm.pack, (select m.role from public.team_members m where m.team_id = tm.id and m.user_id = auth.uid());
end $$;

-- Create a team without the site passphrase. Returns the invite code and a one-time organizer key.
create or replace function public.create_team_open(team_name text, team_pack text, pin text)
returns table (team_id uuid, join_code text, organizer_key text)
language plpgsql security definer set search_path = public, extensions as $$
#variable_conflict use_column
declare k text; c text; t uuid; nm text := btrim(coalesce(team_name, ''));
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if char_length(nm) < 2 or char_length(nm) > 60 then raise exception 'team name must be 2 to 60 characters'; end if;
  if team_pack not in ('pm', 'gtm', 'nursing') then raise exception 'unknown pack'; end if;
  if char_length(coalesce(pin, '')) < 6 or char_length(pin) > 40 then raise exception 'pin must be at least 6 characters'; end if;
  if exists (select 1 from public.teams where lower(btrim(name)) = lower(nm)) then raise exception 'team name taken' using errcode = '23505'; end if;
  if (select count(*) from public.teams where created_by = auth.uid()) >= 5 then raise exception 'team limit reached'; end if;
  k := public.random_code(12);
  loop
    c := public.random_code(12);
    exit when not exists (select 1 from public.teams where code = c);
  end loop;
  insert into public.teams (code, name, pack, organizer_key_hash, join_pin_hash, created_by)
    values (c, nm, team_pack, extensions.crypt(k, extensions.gen_salt('bf')), extensions.crypt(pin, extensions.gen_salt('bf')), auth.uid())
    returning id into t;
  insert into public.team_members (team_id, user_id, role) values (t, auth.uid(), 'organizer');
  return query select t, c, k;
end $$;

-- Organizers can set or change their team's PIN.
create or replace function public.set_team_pin(t uuid, pin text) returns boolean
language plpgsql security definer set search_path = public, extensions as $$
begin
  if not public.is_team_organizer(t) then return false; end if;
  if char_length(coalesce(pin, '')) < 6 or char_length(pin) > 40 then raise exception 'pin must be at least 6 characters'; end if;
  update public.teams set join_pin_hash = extensions.crypt(pin, extensions.gen_salt('bf')) where id = t;
  return true;
end $$;

revoke all on function public.list_teams() from public, anon;
revoke all on function public.join_team_with_pin(uuid, text) from public, anon;
revoke all on function public.create_team_open(text, text, text) from public, anon;
revoke all on function public.set_team_pin(uuid, text) from public, anon;
grant execute on function public.list_teams() to authenticated;
grant execute on function public.join_team_with_pin(uuid, text) to authenticated;
grant execute on function public.create_team_open(text, text, text) to authenticated;
grant execute on function public.set_team_pin(uuid, text) to authenticated;

-- Rename the original team.
update public.teams set name = 'Workforce Intelligence PMs' where name = 'Our PM team';

select name, pack, listed, join_pin_hash is not null as has_pin from public.teams order by created_at;
