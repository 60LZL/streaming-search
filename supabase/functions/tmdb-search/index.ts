// Supabase Edge Function "tmdb-search"
// Zoekt films en series bij TMDB, ook als ze niet op Netflix of Prime staan.
// Lijkt de zoekterm op de naam van een acteur, dan komen ook diens films en series mee.
// Alleen aangemelde gebruikers van de app kunnen deze functie aanroepen: de functie
// controleert zelf het login-token bij Supabase Auth. De publieke (anon/publishable) sleutel
// alleen volstaat niet.
// Nodig: Edge Function Secret TMDB_TOKEN (hetzelfde token als in GitHub).
// SUPABASE_URL en de publishable key (SUPABASE_PUBLISHABLE_KEYS of de oude SUPABASE_ANON_KEY)
// zijn er automatisch. verify_jwt staat uit: de functie controleert de login zelf.

import { createClient } from 'npm:@supabase/supabase-js@2';

const TMDB = 'https://api.themoviedb.org/3';
const REGION = 'BE';
const LANG = 'nl-BE';

const cors = {
  'Access-Control-Allow-Origin': 'https://60lzl.github.io',
  'Vary': 'Origin',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// Bij elke aanvraag opnieuw gelezen, zodat een nieuw of gewijzigd Secret meteen werkt.
let token = '';
let bearer = false;

async function tmdb(path: string, params: Record<string, string> = {}) {
  const url = new URL(TMDB + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  if (!bearer) url.searchParams.set('api_key', token);
  const headers: Record<string, string> = { accept: 'application/json' };
  if (bearer) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`TMDB ${res.status}`);
  return res.json();
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' },
  });
}

const MAX_TITLES = 12;   // titels die op de zoekterm lijken
const MAX_CREDITS = 12;  // films/series van de gevonden acteur
const CAST_MAX = 8;

const norm = (s: unknown) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();

// Hoofdrolspelers (zelfde regels als scripts/fetch-catalog.mjs).
// deno-lint-ignore no-explicit-any
function topCast(d: any, type: string): string[] {
  const list = type === 'tv' ? d?.aggregate_credits?.cast : d?.credits?.cast;
  if (!Array.isArray(list)) return [];
  const sorted = type === 'tv'
    // deno-lint-ignore no-explicit-any
    ? [...list].sort((a: any, b: any) => (b.total_episode_count || 0) - (a.total_episode_count || 0) || (a.order ?? 999) - (b.order ?? 999))
    // deno-lint-ignore no-explicit-any
    : [...list].sort((a: any, b: any) => (a.order ?? 999) - (b.order ?? 999));
  const names: string[] = [];
  for (const c of sorted) {
    const n = String(c?.name || '').trim().slice(0, 60);
    if (n && !names.includes(n)) names.push(n);
    if (names.length >= CAST_MAX) break;
  }
  return names;
}

// Acteur uit de zoekresultaten waarvan de naam de zoekterm bevat (bv. "freeman" → Morgan Freeman).
// deno-lint-ignore no-explicit-any
function findActor(results: any[], q: string) {
  const nq = norm(q);
  return results.find((r) => r.media_type === 'person' && r.known_for_department === 'Acting'
    && nq.length >= 3 && norm(r.name).includes(nq)) ?? null;
}

// Films en series van een acteur, de bekendste eerst; talkshows en optredens als zichzelf vallen weg.
// deno-lint-ignore no-explicit-any
async function actorCredits(personId: number): Promise<any[]> {
  const c = await tmdb(`/person/${personId}/combined_credits`, { language: LANG });
  // deno-lint-ignore no-explicit-any
  const seen = new Set<string>();
  // deno-lint-ignore no-explicit-any
  return (c.cast ?? []).filter((r: any) => {
    if (r.media_type !== 'movie' && r.media_type !== 'tv') return false;
    if (/\b(self|himself|herself|themselves|narrator)\b/i.test(String(r.character ?? ''))) return false;
    if (r.media_type === 'tv' && (r.genre_ids ?? []).some((g: number) => g === 10767 || g === 10763)) return false; // talk/nieuws
    const k = `${r.media_type}:${r.id}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  // deno-lint-ignore no-explicit-any
  }).sort((a: any, b: any) => (b.vote_count || 0) - (a.vote_count || 0)).slice(0, MAX_CREDITS);
}

// deno-lint-ignore no-explicit-any
async function details(hit: any) {
  const type = hit.media_type as 'movie' | 'tv';
  const credits = type === 'tv' ? 'aggregate_credits' : 'credits';
  const d = await tmdb(`/${type}/${hit.id}`, { language: LANG, append_to_response: `external_ids,watch/providers,${credits}` });
  let overview = String(d.overview ?? '').trim();
  if (!overview) {
    try {
      const en = await tmdb(`/${type}/${hit.id}`, { language: 'en-US' });
      overview = String(en.overview ?? '').trim();
    } catch { /* geen beschrijving */ }
  }
  const isMovie = type === 'movie';
  const date: string | undefined = isMovie ? d.release_date : d.first_air_date;
  const flatrate = d['watch/providers']?.results?.[REGION]?.flatrate ?? [];
  return {
    id: d.id,
    type,
    title: (isMovie ? d.original_title : d.original_name) || (isMovie ? d.title : d.name),
    localTitle: isMovie ? d.title : d.name,
    lang: d.original_language,
    year: date ? Number(date.slice(0, 4)) : null,
    overview,
    // deno-lint-ignore no-explicit-any
    genres: (d.genres ?? []).map((g: any) => g.name),
    runtime: (isMovie ? d.runtime : d.episode_run_time?.[0] ?? d.last_episode_to_air?.runtime) || null,
    seasons: isMovie ? null : d.number_of_seasons ?? null,
    poster: d.poster_path || null,
    imdbId: (isMovie ? d.imdb_id : d.external_ids?.imdb_id) || null,
    popularity: Math.round((d.popularity || 0) * 10) / 10,
    // deno-lint-ignore no-explicit-any
    providers: flatrate.map((p: any) => p.provider_name),
    cast: topCast(d, type),
  };
}

// Nieuwe publishable key ('default') als die er is, anders de oude anon-sleutel.
function publicKey() {
  try {
    const keys = JSON.parse((Deno.env.get('SUPABASE_PUBLISHABLE_KEYS') ?? '').trim() || '{}');
    if (typeof keys?.default === 'string' && keys.default) return keys.default;
  } catch { /* geen nieuwe sleutels */ }
  return (Deno.env.get('SUPABASE_ANON_KEY') ?? '').trim();
}

// Geeft de gebruiker terug als het meegestuurde token een geldige login is, anders null.
async function signedInUser(req: Request) {
  const auth = req.headers.get('Authorization') ?? '';
  const jwt = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!jwt || jwt.startsWith('sb_')) return null;
  const url = (Deno.env.get('SUPABASE_URL') ?? '').trim();
  const key = publicKey();
  if (!url || !key) return null;
  const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await sb.auth.getUser(jwt);
  if (error || !data?.user) return null;
  return data.user;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Alleen POST' }, 405);
  if (!(await signedInUser(req))) return json({ error: 'Niet aangemeld' }, 401);
  token = (Deno.env.get('TMDB_TOKEN') ?? '').trim();
  bearer = token.length > 40;
  if (!token) return json({ error: 'TMDB_TOKEN ontbreekt bij de Edge Function Secrets' }, 500);
  try {
    const { query } = await req.json();
    const q = String(query ?? '').trim().slice(0, 100);
    if (q.length < 2) return json({ items: [] });
    const search = await tmdb('/search/multi', { query: q, language: LANG, include_adult: 'false', page: '1' });
    const results = search.results ?? [];
    // deno-lint-ignore no-explicit-any
    const titleHits = results.filter((r: any) => r.media_type === 'movie' || r.media_type === 'tv').slice(0, MAX_TITLES);
    const actor = findActor(results, q);
    const creditHits = actor ? await actorCredits(actor.id).catch(() => []) : [];
    // Acteur gevonden: eerst diens films en series, daarna titels die op de zoekterm lijken.
    const ordered = actor ? [...creditHits, ...titleHits] : titleHits;
    const seen = new Set<string>();
    // deno-lint-ignore no-explicit-any
    const hits = ordered.filter((r: any) => {
      const k = `${r.media_type}:${r.id}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).slice(0, MAX_TITLES + MAX_CREDITS);
    const settled = await Promise.allSettled(hits.map(details));
    const items = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []));
    return json({ items, person: actor ? String(actor.name).slice(0, 100) : null });
  } catch (err) {
    return json({ error: String((err as Error)?.message ?? err) }, 500);
  }
});
