-- Streaming Search – update 2
-- Voegt toe: "geen interesse", "opnieuw zien", eigen sterren (1–5)
-- en het bewaren van titels die niet op Netflix/Prime staan.
-- Eén keer uitvoeren in Supabase → SQL Editor → New query → Run.

alter table public.list_items alter column status drop not null;

alter table public.list_items drop constraint if exists list_items_status_check;
alter table public.list_items add constraint list_items_status_check
  check (status is null or status in ('want', 'seen', 'nointerest'));

alter table public.list_items add column if not exists rewatch boolean not null default false;
alter table public.list_items add column if not exists rating smallint;
alter table public.list_items drop constraint if exists list_items_rating_check;
alter table public.list_items add constraint list_items_rating_check
  check (rating is null or rating between 1 and 5);

-- Titelgegevens, zodat bewaarde titels ook zichtbaar blijven als ze niet
-- (of niet meer) op Netflix of Prime staan.
alter table public.list_items add column if not exists meta jsonb;
