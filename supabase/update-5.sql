-- Streaming Search – update 5 (13 dec 2026): extra beveiliging.
-- Eén keer uitvoeren (Claude doet dit via de Supabase-connector), NA de deploy van de app
-- die titelgegevens opschoont (cleanMeta in app.js).
--
-- 1. Meldingen: alleen de geplande taak (pg_cron) mag de Edge Function notify-availability
--    starten. Daarvoor staat een willekeurig geheim in Supabase Vault; pg_cron stuurt het mee in
--    de header x-cron-secret en de functie controleert het via notify_secret_ok().
-- 2. list_items.meta: de database aanvaardt alleen titelgegevens met de verwachte velden en
--    formaten (zoals de app ze bewaart), zodat niemand via een gezinslijst code kan binnensmokkelen.

-- ---------- 1. geheim voor de meldingsfunctie ----------
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'notify_cron_secret') then
    perform vault.create_secret(
      encode(extensions.gen_random_bytes(32), 'hex'),
      'notify_cron_secret',
      'Geheim dat pg_cron meestuurt naar de Edge Function notify-availability');
  end if;
end $$;

create or replace function public.notify_secret_ok(s text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(length(s) >= 32, false) and exists (
    select 1 from vault.decrypted_secrets
    where name = 'notify_cron_secret' and decrypted_secret = s);
$$;
revoke all on function public.notify_secret_ok(text) from public, anon, authenticated;
grant execute on function public.notify_secret_ok(text) to service_role;

select cron.unschedule(jobid) from cron.job where jobname = 'notify-availability';
select cron.schedule(
  'notify-availability',
  '23 5 * * *',
  $$ select net.http_post(
       url := 'https://uupevvwiprntxrrjbicv.supabase.co/functions/v1/notify-availability',
       headers := jsonb_build_object(
         'Content-Type', 'application/json',
         'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'notify_cron_secret')),
       body := '{}'::jsonb,
       timeout_milliseconds := 120000
     ) $$
);

-- ---------- 2. controle op titelgegevens ----------
create or replace function public.list_meta_ok(m jsonb, mt text, tid integer)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  k text;
begin
  if m is null then return true; end if;
  if jsonb_typeof(m) <> 'object' or octet_length(m::text) > 16384 then return false; end if;
  if coalesce(m->>'type', '') <> mt then return false; end if;
  if jsonb_typeof(m->'id') is distinct from 'number' or (m->>'id') !~ '^[0-9]{1,10}$'
     or (m->>'id')::bigint <> tid then return false; end if;
  if jsonb_typeof(m->'title') is distinct from 'string' or length(m->>'title') > 300 then return false; end if;
  foreach k in array array['localTitle', 'overview', 'lang', 'poster', 'imdbId'] loop
    if coalesce(jsonb_typeof(m->k), 'null') not in ('null', 'string') then return false; end if;
  end loop;
  if length(coalesce(m->>'localTitle', '')) > 300 or length(coalesce(m->>'overview', '')) > 1000 then return false; end if;
  if jsonb_typeof(m->'lang') = 'string' and (m->>'lang') !~ '^[a-z]{2,3}$' then return false; end if;
  if jsonb_typeof(m->'poster') = 'string' and (m->>'poster') !~* '^/[a-z0-9_-]{1,64}\.(jpe?g|png|webp)$' then return false; end if;
  if jsonb_typeof(m->'imdbId') = 'string' and (m->>'imdbId') !~ '^tt[0-9]{5,10}$' then return false; end if;
  foreach k in array array['year', 'runtime', 'seasons', 'imdb', 'votes', 'popularity'] loop
    if coalesce(jsonb_typeof(m->k), 'null') not in ('null', 'number') then return false; end if;
  end loop;
  foreach k in array array['genres', 'providers', 'services'] loop
    if coalesce(jsonb_typeof(m->k), 'null') not in ('null', 'array') then return false; end if;
  end loop;
  return true;
end;
$$;

alter table public.list_items add constraint list_items_meta_ok
  check (public.list_meta_ok(meta, media_type, tmdb_id));
