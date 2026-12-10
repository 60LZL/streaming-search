-- Streaming Search: tabel voor de persoonlijke lijsten (volledige, actuele versie).
-- Voor een nieuwe installatie: één keer uitvoeren in Supabase → SQL Editor → Run.
-- Bestaande installatie? Voer dan update-2.sql en update-3.sql uit.
-- Na deze tabel: voer ook update-3.sql uit (profielen, opgeslagen filters, gezinslijst).

create table if not exists public.list_items (
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  media_type text not null check (media_type in ('movie', 'tv')),
  tmdb_id    integer not null,
  status     text check (status is null or status in ('want', 'seen', 'nointerest')),
  rewatch    boolean not null default false,
  rating     smallint check (rating is null or rating between 1 and 5),
  meta       jsonb,
  updated_at timestamptz not null default now(),
  primary key (user_id, media_type, tmdb_id)
);

alter table public.list_items enable row level security;

-- Iedereen ziet en wijzigt alleen zijn of haar eigen lijst.
drop policy if exists "Eigen lijst lezen" on public.list_items;
drop policy if exists "Eigen lijst toevoegen" on public.list_items;
drop policy if exists "Eigen lijst wijzigen" on public.list_items;
drop policy if exists "Eigen lijst verwijderen" on public.list_items;

create policy "Eigen lijst lezen" on public.list_items
  for select to authenticated using ((select auth.uid()) = user_id);

create policy "Eigen lijst toevoegen" on public.list_items
  for insert to authenticated with check ((select auth.uid()) = user_id);

create policy "Eigen lijst wijzigen" on public.list_items
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "Eigen lijst verwijderen" on public.list_items
  for delete to authenticated using ((select auth.uid()) = user_id);

grant select, insert, update, delete on public.list_items to authenticated;
