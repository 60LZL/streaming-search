# Streaming Search

Gezinsapp met het Belgische aanbod van Netflix en Prime Video, met IMDb-scores, filters en persoonlijke lijsten.

App: https://60lzl.github.io/streaming-search/

## Hoe het werkt
- `scripts/fetch-catalog.mjs` haalt elke nacht het aanbod op via TMDB (data van JustWatch) en koppelt de IMDb-scores (IMDb non-commercial datasets). Het resultaat is `public/catalog.json`.
- `.github/workflows/update.yml` draait dat script elke nacht, bij elke wijziging en handmatig (tabblad Actions → Run workflow), en publiceert de map `public` op GitHub Pages.
- Logins en lijsten ("wil ik zien" en "gezien") staan in Supabase. De tabel maak je aan met `supabase/setup.sql`.

## Instellingen
- GitHub Secret `TMDB_TOKEN`: het TMDB API Read Access Token (of de API Key)
- Supabase URL en publishable key: `public/config.js`

## Gezinslid toevoegen
Supabase → Authentication → Users → Add user → Create new user: e-mail + wachtwoord, "Auto Confirm User" aan.
Daarna kan het gezinslid zelf een ander wachtwoord kiezen via het menu rechtsboven in de app.

Deze app gebruikt de TMDB API maar is niet goedgekeurd of gecertificeerd door TMDB. IMDb-data enkel voor persoonlijk, niet-commercieel gebruik.
