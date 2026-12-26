// Haalt het Belgische aanbod van Netflix en Prime Video op via TMDB,
// koppelt de IMDb-scores eraan en schrijft public/catalog.json.
// Draait elke nacht in GitHub Actions. Vereist: Node 20+ en env TMDB_TOKEN.

import { writeFile, mkdir } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

const TOKEN = (process.env.TMDB_TOKEN || '').trim();
if (!TOKEN) {
  console.error('TMDB_TOKEN ontbreekt. Voeg het toe als GitHub Secret.');
  process.exit(1);
}
// Een "API Read Access Token" is lang (JWT); een gewone "API Key" is 32 tekens.
const USE_BEARER = TOKEN.length > 40;

const REGION = 'BE';
const LANG = 'nl-BE';
const API = 'https://api.themoviedb.org/3';
const CONCURRENCY = 12;
const OUT = new URL('../public/catalog.json', import.meta.url);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tmdb(path, params = {}, attempt = 0) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  if (!USE_BEARER) url.searchParams.set('api_key', TOKEN);
  const headers = { accept: 'application/json' };
  if (USE_BEARER) headers.Authorization = `Bearer ${TOKEN}`;

  let res;
  try {
    res = await fetch(url, { headers });
  } catch (err) {
    if (attempt >= 5) throw err;
    await sleep(1000 * (attempt + 1));
    return tmdb(path, params, attempt + 1);
  }
  if (res.status === 429 || res.status >= 500) {
    if (attempt >= 5) throw new Error(`TMDB ${res.status} op ${path}`);
    await sleep(1500 * (attempt + 1));
    return tmdb(path, params, attempt + 1);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`TMDB ${res.status} op ${path}: ${await res.text()}`);
  return res.json();
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  let done = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
      done++;
      if (done % 500 === 0) console.log(`  ${done}/${items.length} details opgehaald`);
    }
  }
  await Promise.all(Array.from({ length: size }, worker));
  return out;
}

// 1. Welke provider-ID's horen bij Netflix en Prime Video in België?
async function findProviders() {
  const groups = { netflix: new Set(), prime: new Set() };
  for (const type of ['movie', 'tv']) {
    const data = await tmdb(`/watch/providers/${type}`, { watch_region: REGION, language: LANG });
    for (const p of data?.results ?? []) {
      const name = p.provider_name.toLowerCase();
      if (name.startsWith('netflix') && !name.includes('kids')) groups.netflix.add(p.provider_id);
      if (name.includes('amazon prime video')) groups.prime.add(p.provider_id);
    }
  }
  if (!groups.netflix.size) groups.netflix.add(8);
  if (!groups.prime.size) [119, 9].forEach((id) => groups.prime.add(id));
  console.log('Providers:', { netflix: [...groups.netflix], prime: [...groups.prime] });
  return groups;
}

// 2. Alle titels per dienst en type (films/series) ophalen.
async function discoverAll(type, providerIds) {
  const base = {
    watch_region: REGION,
    with_watch_providers: [...providerIds].join('|'),
    with_watch_monetization_types: 'flatrate|ads',
    include_adult: 'false',
    language: LANG,
    sort_by: 'popularity.desc',
  };
  const first = await tmdb(`/discover/${type}`, { ...base, page: 1 });
  if (!first) return [];
  if (first.total_pages <= 500) return pages(type, base, first);

  // TMDB geeft max. 500 pagina's; bij meer resultaten splitsen per periode.
  const field = type === 'movie' ? 'primary_release_date' : 'first_air_date';
  const ranges = [['1900-01-01', '1979-12-31']];
  for (let y = 1980; y <= new Date().getFullYear() + 1; y += 5) ranges.push([`${y}-01-01`, `${y + 4}-12-31`]);
  const all = [];
  for (const [gte, lte] of ranges) {
    const params = { ...base, [`${field}.gte`]: gte, [`${field}.lte`]: lte };
    const f = await tmdb(`/discover/${type}`, { ...params, page: 1 });
    if (f) all.push(...(await pages(type, params, f)));
  }
  return all;
}

async function pages(type, params, first) {
  const results = [...first.results];
  const total = Math.min(first.total_pages, 500);
  const rest = Array.from({ length: Math.max(total - 1, 0) }, (_, i) => i + 2);
  const more = await pool(rest, 6, (page) => tmdb(`/discover/${type}`, { ...params, page }));
  for (const m of more) if (m) results.push(...m.results);
  return results;
}

// Hoofdrolspelers: de eerste CAST_MAX namen. Films: volgorde van de aftiteling.
// Series: aggregate_credits (alle seizoenen), gesorteerd op aantal afleveringen.
const CAST_MAX = 8;
export function topCast(d, type) {
  const list = type === 'tv' ? d?.aggregate_credits?.cast : d?.credits?.cast;
  if (!Array.isArray(list)) return [];
  const sorted = type === 'tv'
    ? [...list].sort((a, b) => (b.total_episode_count || 0) - (a.total_episode_count || 0) || (a.order ?? 999) - (b.order ?? 999))
    : [...list].sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
  const names = [];
  for (const c of sorted) {
    const n = String(c?.name || '').trim().slice(0, 60);
    if (n && !names.includes(n)) names.push(n);
    if (names.length >= CAST_MAX) break;
  }
  return names;
}

// 3. Details per titel: IMDb-ID, duur, genres, Nederlandse beschrijving, hoofdrolspelers.
async function details(type, id) {
  const extra = type === 'tv' ? 'external_ids,aggregate_credits' : 'external_ids,credits';
  const d = await tmdb(`/${type}/${id}`, { language: LANG, append_to_response: extra });
  if (!d) return null;
  let overview = (d.overview || '').trim();
  if (!overview) {
    const en = await tmdb(`/${type}/${id}`, { language: 'en-US' });
    overview = (en?.overview || '').trim();
  }
  const isMovie = type === 'movie';
  const date = isMovie ? d.release_date : d.first_air_date;
  const runtime = isMovie ? d.runtime : (d.episode_run_time?.[0] ?? d.last_episode_to_air?.runtime ?? null);
  return {
    id: d.id,
    type,
    title: (isMovie ? d.original_title : d.original_name) || (isMovie ? d.title : d.name),
    localTitle: isMovie ? d.title : d.name,
    lang: d.original_language,
    year: date ? Number(date.slice(0, 4)) : null,
    overview,
    genres: (d.genres || []).map((g) => g.name),
    runtime: runtime || null,
    seasons: isMovie ? null : d.number_of_seasons ?? null,
    poster: d.poster_path || null,
    imdbId: (isMovie ? d.imdb_id : d.external_ids?.imdb_id) || null,
    popularity: Math.round((d.popularity || 0) * 10) / 10,
    cast: topCast(d, type),
  };
}

// 4. IMDb-ratings (officiële non-commercial dataset).
// Geeft de scores voor de catalogus terug, plus een compacte lijst van alle titels
// met minstens RATINGS_MIN_VOTES stemmen (voor zoekresultaten buiten de catalogus).
const RATINGS_MIN_VOTES = 1000;
async function imdbRatings(needed) {
  console.log('IMDb-ratings downloaden…');
  const res = await fetch('https://datasets.imdbws.com/title.ratings.tsv.gz');
  if (!res.ok) throw new Error(`IMDb-download mislukt: ${res.status}`);
  const text = gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8');
  const map = new Map();
  const compact = {};
  for (const line of text.split('\n')) {
    if (!line.startsWith('tt')) continue;
    const [id, rating, votes] = line.split('\t');
    const r = Number(rating);
    const v = Number(votes);
    if (needed.has(id)) map.set(id, { rating: r, votes: v });
    if (v >= RATINGS_MIN_VOTES) compact[id.slice(2)] = [r, v];
  }
  return { map, compact };
}

async function main() {
  const t0 = Date.now();
  const providers = await findProviders();

  const titles = new Map(); // key "movie:123" -> { type, id, services:Set }
  for (const [service, ids] of Object.entries(providers)) {
    for (const type of ['movie', 'tv']) {
      const found = await discoverAll(type, ids);
      console.log(`${service} ${type}: ${found.length} titels`);
      for (const r of found) {
        const key = `${type}:${r.id}`;
        if (!titles.has(key)) titles.set(key, { type, id: r.id, services: new Set() });
        titles.get(key).services.add(service);
      }
    }
  }
  console.log(`Totaal unieke titels: ${titles.size}`);
  if (titles.size < 100) throw new Error('Verdacht weinig titels gevonden; catalogus niet bijgewerkt.');

  const list = [...titles.values()];
  const detailed = await pool(list, CONCURRENCY, (t) => details(t.type, t.id).catch((e) => {
    console.warn(`Details mislukt voor ${t.type} ${t.id}: ${e.message}`);
    return null;
  }));

  const items = [];
  detailed.forEach((d, i) => {
    if (d) items.push({ ...d, services: [...list[i].services].sort() });
  });

  const { map: ratings, compact } = await imdbRatings(new Set(items.map((i) => i.imdbId).filter(Boolean)));
  for (const item of items) {
    const r = item.imdbId ? ratings.get(item.imdbId) : null;
    item.imdb = r ? r.rating : null;
    item.votes = r ? r.votes : 0;
  }

  const catalog = {
    generated: new Date().toISOString(),
    region: REGION,
    count: items.length,
    items,
  };
  await mkdir(new URL('.', OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(catalog));
  await writeFile(new URL('../public/ratings.json', import.meta.url), JSON.stringify(compact));
  console.log(`ratings.json: ${Object.keys(compact).length} titels met ${RATINGS_MIN_VOTES}+ stemmen`);
  const withScore = items.filter((i) => i.imdb != null).length;
  console.log(`Klaar: ${items.length} titels (${withScore} met IMDb-score) in ${Math.round((Date.now() - t0) / 1000)} s`);
}

// Alleen starten als het script zelf uitgevoerd wordt (niet bij import in een test).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
