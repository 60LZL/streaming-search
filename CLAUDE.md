# Streaming Search – werkafspraken voor Claude

Gezinsapp (PWA) met het Belgische aanbod van Netflix en Prime Video, IMDb-scores,
persoonlijke lijsten en een gedeelde gezinslijst. Eigenaar: Bart (GitHub 60LZL).
Live: https://60lzl.github.io/streaming-search/

## Communicatie
- Antwoord in het **Nederlands** (Vlaams), eenvoudig en stap voor stap; Bart is geen
  ontwikkelaar van beroep, wel ervaren met scripting (JavaScript, Lua).
- **Toon altijd eerst screenshots** (desktop + gsm, met testgegevens) en wacht op akkoord
  voor je iets naar `main` pusht of de database wijzigt.
- Bij de afronding: kort wat er veranderd is, wat Bart eventueel zelf moet doen.

## Architectuur
- `public/` – statische app, zonder build-stap. Modules: `app.js` (alle logica),
  `config.js` (Supabase-URL + publishable key, publiek), `icons.js` (Tabler-icoontjes, MIT),
  `sw.js` (service worker, network-first; **verhoog `CACHE`-versie bij elke wijziging**).
- `scripts/fetch-catalog.mjs` – nachtelijk: TMDB discover (`watch_region=BE`) + IMDb-dataset
  → `public/catalog.json` en `public/ratings.json` (titels met 1.000+ stemmen).
- `.github/workflows/update.yml` – draait om 03:17 UTC, bij elke push naar `main` en handmatig;
  publiceert `public/` op GitHub Pages. Een run duurt ~15–20 minuten.
- Supabase-project `streaming-search` (ref `uupevvwiprntxrrjbicv`, eu-central-1):
  - `list_items` – per gebruiker per titel: `status` (want/seen/nointerest), `rewatch`,
    `rating` (1–5), `meta` (titelgegevens, zodat titels buiten de catalogus zichtbaar blijven)
  - `profiles` – naam, kleur van het icoontje, `share_watchlist`, meldingen
    (`notify_enabled`, `notify_scope` ours/all, `notify_rent`)
  - `notifications` – meldingen in de app (belletje). Gebruiker: eigen lezen, `read_at` zetten,
    verwijderen, en alleen een testmelding aanmaken. Echte meldingen maakt enkel de Edge Function.
  - `notify_state` (laatst gekende beschikbaarheid per gebruiker/titel) en `notify_runs` (logboek
    + rem van 6 uur): RLS aan zonder policies, enkel voor de service role.
  - `saved_filters` – opgeslagen filters per gebruiker
  - Edge Function `tmdb-search` (zoeken buiten Netflix/Prime), Secret `TMDB_TOKEN`. verify_jwt uit:
    de functie controleert zelf de login (`auth.getUser`); CORS alleen voor `https://60lzl.github.io`.
  - Edge Function `notify-availability` (verify_jwt uit, eigen rem): elke nacht om 05:23 UTC via
    pg_cron + pg_net, met het geheim uit Vault (`notify_cron_secret`) in de header `x-cron-secret`;
    de functie controleert het via `notify_secret_ok()`. Body `{"ping": true}` test alleen toegang. Meldt alleen de overgang "niet beschikbaar → beschikbaar"; de eerste run
    of gewijzigde instellingen leggen enkel een nulmeting vast.
  - **Let op:** dit project geeft `service_role` niet automatisch rechten op nieuwe tabellen;
    zet `grant ... to service_role` expliciet als een Edge Function een tabel gebruikt.
    `pg_net` staat in het schema `extensions`.
  - Row Level Security overal aan. Gezinsleden zien elkaars "wil ik zien"/"opnieuw zien"
    als `share_watchlist` aan staat; wijzigen kan alleen de eigenaar.
  - Registratie staat uit; accounts via Authentication → Users → Create new user (Auto Confirm).
  - `list_items.meta` wordt gecontroleerd door de constraint `list_items_meta_ok` (`list_meta_ok()`),
    en in de app opgeschoond door `cleanMeta()`. Nieuwe velden in `meta`? Pas beide aan.
  - Edge Functions lezen sleutels uit `SUPABASE_SECRET_KEYS` / `SUPABASE_PUBLISHABLE_KEYS` (met de oude
    `SUPABASE_SERVICE_ROLE_KEY` / `SUPABASE_ANON_KEY` als terugval); niets gebruikt nog de legacy keys.
- Zoeken op acteur: `catalog.json` bevat per titel `cast` (eerste 8 namen; films via `credits`, series via
  `aggregate_credits`, zie `topCast()` in `fetch-catalog.mjs` en `tmdb-search`). Zoekveld zoekt in titel en cast;
  `tmdb-search` geeft bij een acteur ook `person` + diens films/series terug. `cast` wordt niet in `meta` bewaard.
- Zoekveld heeft een eigen wisknop `#q-clear` (het kruisje van de browser is verborgen; iPhone toont er geen).
- Filter Dienst: `ours` = Netflix + Prime (standaard), `all` = Alles, `netflix`, `prime`, `other`.
  Filters staan in localStorage `ss-filters-v4`; v3 met `all` wordt bij het laden `ours`.
- `public/index.html` heeft een Content-Security-Policy: nieuwe externe bronnen (scripts, afbeeldingen,
  verbindingen) moeten daar eerst toegevoegd worden.
- SQL-bestanden in `supabase/`: `setup.sql`, `update-2.sql` t.e.m. `update-5.sql` (allemaal uitgevoerd).
  Nieuwe databasewijzigingen: als nieuw bestand `update-N.sql` én via de Supabase-connector.

## Werkwijze
1. Lees de code in de repo; ga niet uit van herinneringen uit eerdere chats.
2. Test lokaal met Playwright: serveer `public/` met `python3 -m http.server`, onderschep
   `https://cdn.jsdelivr.net/**` met een nagebootste Supabase-client en gebruik een kleine
   `catalog.json` met testdata (de sandbox kan TMDB, IMDb en jsDelivr niet bereiken).
   Controleer op `pageerror`s en maak screenshots op 1280×900 en 390×844.
3. Na akkoord: commit en push naar `main`, en volg de run met `gh run list/view`.
4. **Volgorde bij databasewijzigingen:** eerst de app pushen die met zowel de oude als de
   nieuwe database werkt, wachten tot de deploy klaar is, pas daarna migreren.
   Reden: oude app-versies laden anders gegevens verkeerd (bv. lijsten van gezinsleden).
5. Supabase vraagt bij migraties met `drop`-regels om bevestiging; die moet Bart **binnen
   2 minuten** goedkeuren. Verwittig hem vooraf zodat hij het venster in de gaten houdt.
6. Na een databasewijziging: `get_advisors` (security) draaien. De melding over
   "leaked password protection" mag genegeerd worden (betalend plan).
7. Houd het projectdocument `plan-streaming-app.md` in het claude.ai-project bij.

## Stijl
- Donker thema; accentkleur geel (`--accent: #f5c518`).
- Icoontjes in menu's en knoppen: **gele lijn-icoontjes** (Tabler, via `icon(name, 'y')`).
  Ontbrekend icoontje? Haal de SVG uit het npm-pakket `@tabler/icons` en voeg het toe aan `icons.js`.
- Lijstknoppen: vast icoontje per actie; kleur toont de status
  (wil ik zien = geel, gezien = groen, opnieuw zien = paars, geen interesse = rood).
- **Profielicoontjes blijven in kleur** (initialen in een gekleurd rondje).
- IMDb-sterren geel; Netflix- (rood) en Prime-logo's (blauw) blijven in kleur.
- Titels in de originele taal, beschrijvingen in het Nederlands (Engels als terugval).

## Licenties en bronnen
- TMDB: vermelding "Deze app gebruikt de TMDB API maar is niet goedgekeurd of gecertificeerd
  door TMDB" in de footer; beschikbaarheid via JustWatch (bronvermelding verplicht).
- IMDb-datasets: enkel persoonlijk, niet-commercieel gebruik – de app niet publiek promoten.
