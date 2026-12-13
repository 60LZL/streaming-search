// Supabase Edge Function "tmdb-search"
// Zoekt films en series bij TMDB, ook als ze niet op Netflix of Prime staan.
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

// deno-lint-ignore no-explicit-any
async function details(hit: any) {
  const type = hit.media_type as 'movie' | 'tv';
  const d = await tmdb(`/${type}/${hit.id}`, { language: LANG, append_to_response: 'external_ids,watch/providers' });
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
    // deno-lint-ignore no-explicit-any
    const hits = (search.results ?? []).filter((r: any) => r.media_type === 'movie' || r.media_type === 'tv').slice(0, 12);
    const settled = await Promise.allSettled(hits.map(details));
    const items = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []));
    return json({ items });
  } catch (err) {
    return json({ error: String((err as Error)?.message ?? err) }, 500);
  }
});
