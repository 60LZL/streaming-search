-- Streaming Search – update 3
-- Profielen met icoontje, opgeslagen filters en een gedeelde gezinslijst.

-- 1. Profielen (naam, kleur van het icoontje, lijst delen met het gezin)
create table if not exists public.profiles (
  user_id         uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  display_name    text not null check (char_length(display_name) between 1 and 40),
  color           text not null check (color ~ '^#[0-9a-fA-F]{6}$'),
  share_watchlist boolean not null default true,
  updated_at      timestamptz not null default now()
);
alter table public.profiles enable row level security;

drop policy if exists "Gezin ziet profielen" on public.profiles;
drop policy if exists "Eigen profiel aanmaken" on public.profiles;
drop policy if exists "Eigen profiel wijzigen" on public.profiles;
-- Alle accounts zijn gezinsleden (vrije registratie staat uit), dus iedereen ziet elkaars naam en icoontje.
create policy "Gezin ziet profielen" on public.profiles
  for select to authenticated using (true);
create policy "Eigen profiel aanmaken" on public.profiles
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "Eigen profiel wijzigen" on public.profiles
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
grant select, insert, update on public.profiles to authenticated;

-- Profiel voor bestaande gebruikers: naam uit het e-mailadres, willekeurige kleur.
insert into public.profiles (user_id, display_name, color)
select u.id,
       left(initcap(regexp_replace(split_part(u.email, '@', 1), '[._-]+', ' ', 'g')), 40),
       (array['#e5484d','#f76b15','#ffc53d','#46a758','#12a594','#0090ff','#3e63dd','#6e56cf','#ab4aba','#d6409f'])[1 + floor(random() * 10)::int]
from auth.users u
where u.email is not null
on conflict (user_id) do nothing;

-- 2. Opgeslagen filters (per gebruiker)
create table if not exists public.saved_filters (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name       text not null check (char_length(name) between 1 and 60),
  filters    jsonb not null,
  created_at timestamptz not null default now()
);
create index if not exists saved_filters_user_id_idx on public.saved_filters (user_id);
alter table public.saved_filters enable row level security;

drop policy if exists "Eigen filters lezen" on public.saved_filters;
drop policy if exists "Eigen filters toevoegen" on public.saved_filters;
drop policy if exists "Eigen filters wijzigen" on public.saved_filters;
drop policy if exists "Eigen filters verwijderen" on public.saved_filters;
create policy "Eigen filters lezen" on public.saved_filters
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "Eigen filters toevoegen" on public.saved_filters
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "Eigen filters wijzigen" on public.saved_filters
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
create policy "Eigen filters verwijderen" on public.saved_filters
  for delete to authenticated using ((select auth.uid()) = user_id);
grant select, insert, update, delete on public.saved_filters to authenticated;

-- 3. Gezinslijst: gezinsleden zien elkaars "wil ik zien" en "opnieuw zien",
--    als de eigenaar delen aan heeft staan in zijn profiel. Wijzigen blijft alleen voor de eigenaar.
drop policy if exists "Gezin ziet gedeelde te-bekijken-lijst" on public.list_items;
create policy "Gezin ziet gedeelde te-bekijken-lijst" on public.list_items
  for select to authenticated
  using (
    (status = 'want' or rewatch)
    and exists (
      select 1 from public.profiles p
      where p.user_id = list_items.user_id and p.share_watchlist
    )
  );
