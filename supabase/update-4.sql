-- Streaming Search – update 4
-- Melding in de app als een titel uit je te-bekijken-lijst beschikbaar wordt.

-- 1. Instellingen per gebruiker in het profiel
alter table public.profiles
  add column if not exists notify_enabled boolean not null default true,
  add column if not exists notify_scope   text    not null default 'ours',
  add column if not exists notify_rent    boolean not null default false;

alter table public.profiles drop constraint if exists profiles_notify_scope_check;
alter table public.profiles
  add constraint profiles_notify_scope_check check (notify_scope in ('ours', 'all'));

-- 2. Laatst gekende beschikbaarheid per gebruiker en titel.
--    Alleen de Edge Function (service role) leest en schrijft hierin: RLS aan, geen policies.
create table if not exists public.notify_state (
  user_id      uuid    not null references auth.users (id) on delete cascade,
  media_type   text    not null check (media_type in ('movie', 'tv')),
  tmdb_id      integer not null,
  settings_key text    not null,
  providers    text[]  not null default '{}',
  updated_at   timestamptz not null default now(),
  primary key (user_id, media_type, tmdb_id)
);
alter table public.notify_state enable row level security;
revoke all on public.notify_state from anon, authenticated;

-- 3. Logboek van de nachtelijke runs (ook als rem: hoogstens één run per 6 uur)
create table if not exists public.notify_runs (
  id     bigint generated always as identity primary key,
  ran_at timestamptz not null default now(),
  titles integer,
  notifications integer,
  error  text
);
alter table public.notify_runs enable row level security;
revoke all on public.notify_runs from anon, authenticated;

-- 4. Meldingen in de app
create table if not exists public.notifications (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  kind       text not null default 'available' check (kind in ('available', 'test')),
  media_type text check (media_type in ('movie', 'tv')),
  tmdb_id    integer,
  title      text not null check (char_length(title) between 1 and 300),
  year       integer,
  where_text text check (char_length(where_text) <= 1000),
  created_at timestamptz not null default now(),
  read_at    timestamptz
);
create index if not exists notifications_user_created_idx on public.notifications (user_id, created_at desc);
alter table public.notifications enable row level security;

drop policy if exists "Eigen meldingen lezen" on public.notifications;
drop policy if exists "Eigen meldingen als gelezen markeren" on public.notifications;
drop policy if exists "Eigen meldingen verwijderen" on public.notifications;
drop policy if exists "Eigen testmelding aanmaken" on public.notifications;
create policy "Eigen meldingen lezen" on public.notifications
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "Eigen meldingen als gelezen markeren" on public.notifications
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
create policy "Eigen meldingen verwijderen" on public.notifications
  for delete to authenticated using ((select auth.uid()) = user_id);
-- Zelf aanmaken kan alleen een testmelding; echte meldingen maakt enkel de Edge Function.
create policy "Eigen testmelding aanmaken" on public.notifications
  for insert to authenticated
  with check ((select auth.uid()) = user_id and kind = 'test' and media_type is null and tmdb_id is null);

revoke all on public.notifications from anon, authenticated;
grant select, delete on public.notifications to authenticated;
grant update (read_at) on public.notifications to authenticated;
grant insert (kind, title, where_text) on public.notifications to authenticated;

-- Een eerste testmelding voor iedereen die al een account heeft
insert into public.notifications (user_id, kind, title, where_text)
select u.id, 'test', 'Testmelding',
       'Zo ziet een melding eruit. Wordt een titel uit je te-bekijken-lijst beschikbaar, dan verschijnt hij hier. Je kunt deze melding verwijderen.'
from auth.users u
where not exists (select 1 from public.notifications n where n.user_id = u.id and n.kind = 'test');

-- 5. Rechten voor de Edge Function (service role); dit project geeft die niet automatisch
grant select on public.profiles, public.list_items to service_role;
grant select, insert, update, delete on public.notify_state, public.notify_runs, public.notifications to service_role;
grant usage, select on sequence public.notify_runs_id_seq to service_role;

-- 6. Elke nacht om 05:23 UTC (06:23 Belgische wintertijd) de Edge Function starten
create extension if not exists pg_cron;
create extension if not exists pg_net schema extensions;

select cron.unschedule(jobid) from cron.job where jobname = 'notify-availability';
select cron.schedule(
  'notify-availability',
  '23 5 * * *',
  $$ select net.http_post(
       url := 'https://uupevvwiprntxrrjbicv.supabase.co/functions/v1/notify-availability',
       headers := '{"Content-Type": "application/json"}'::jsonb,
       body := '{}'::jsonb,
       timeout_milliseconds := 120000
     ) $$
);
