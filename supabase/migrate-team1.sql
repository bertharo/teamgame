-- Archetype Draft: copy the original single-team deck into team spaces as "Team #1".
-- Run ONCE, after supabase/teams.sql. It COPIES data; the original tables are left untouched,
-- so the current site keeps working. Everyone keeps their identity: members are matched by the
-- same anonymous user id their browser already has, so nobody re-takes anything.
-- The team's organizer key is your existing organizer passphrase.

do $$
declare t uuid; c text; h text;
begin
  if exists (select 1 from public.teams where name in ('Our PM team', 'Workforce Intelligence PMs')) then
    raise notice 'Team #1 already exists; nothing to do.';
    return;
  end if;
  select pass_hash into h from public.app_secret where singleton;
  if h is null then raise exception 'Set the organizer passphrase in app_secret first.'; end if;
  c := public.random_code(12);
  insert into public.teams (code, name, pack, organizer_key_hash) values (c, 'Our PM team', 'pm', h) returning id into t;

  insert into public.team_members (team_id, user_id, role)
    select t, u, 'member' from (select id as u from public.docs union select user_id from public.profiles) s
    on conflict do nothing;
  update public.team_members set role = 'organizer'
    where team_id = t and user_id in (select owner_id from public.app_owner where owner_id is not null);

  insert into public.team_docs (team_id, collection, id, data, updated_at)
    select t, collection, id, data, updated_at from public.docs;
  insert into public.team_profiles (team_id, user_id, name, updated_at)
    select t, user_id, name, updated_at from public.profiles;
end $$;

-- Shows Team #1 and what was copied. Note the join code: your team's new link is <site>/?team=<code>
select t.name, t.code as join_code,
  (select count(*) from public.team_members m where m.team_id = t.id) as members,
  (select count(*) from public.team_docs d where d.team_id = t.id and d.collection = 'cards') as cards,
  (select count(*) from public.team_docs d where d.team_id = t.id and d.collection = 'charter') as charter_entries
from public.teams t where t.name = 'Our PM team';
