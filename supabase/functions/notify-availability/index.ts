// Supabase Edge Function "notify-availability"
// Draait elke nacht (pg_cron, zie supabase/update-4.sql). Kijkt voor elk gezinslid met
// meldingen aan welke titels uit "wil ik zien" / "opnieuw zien" sinds de vorige run
// beschikbaar geworden zijn in België, en zet daarvoor een melding in de app
// (tabel notifications).
//
// Veiligheid: de functie vraagt geen login (pg_cron roept ze aan), maar
//  - draait alleen met het juiste geheim in de header x-cron-secret; het geheim staat in
//    Supabase Vault ('notify_cron_secret') en wordt gecontroleerd met notify_secret_ok()
//    (update-5.sql). Body {"ping": true} controleert alleen geheim en databasetoegang;
//  - draait hoogstens één keer per 6 uur (tabel notify_runs);
//  - meldt alleen titels waarvan de beschikbaarheid echt veranderd is sinds de vorige run,
//    dus een extra aanroep levert geen extra meldingen op;
//  - schrijft alleen meldingen voor de eigenaar van de lijst.
//
// Nodig Secret (Edge Functions → Secrets): TMDB_TOKEN.
// SUPABASE_URL en de secret key (SUPABASE_SECRET_KEYS, of de oude SUPABASE_SERVICE_ROLE_KEY)
// zijn er automatisch.

import { createClient } from 'npm:@supabase/supabase-js@2';

const TMDB = 'https://api.themoviedb.org/3';
const REGION = 'BE';
const MIN_HOURS_BETWEEN_RUNS = 6;

type Kind = 'flatrate' | 'rent' | 'buy';
type Offer = { name: string; kind: Kind };

const env = (k: string) => (Deno.env.get(k) ?? '').trim();

// Nieuwe secret key ('default') als die er is, anders de oude service_role-sleutel.
function serverKey() {
  try {
    const keys = JSON.parse(env('SUPABASE_SECRET_KEYS') || '{}');
    if (typeof keys?.default === 'string' && keys.default) return keys.default;
  } catch { /* geen nieuwe sleutels */ }
  return env('SUPABASE_SERVICE_ROLE_KEY');
}
const keyKind = () => (serverKey().startsWith('sb_secret_') ? 'nieuw' : 'oud');

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function tmdb(path: string) {
  const token = env('TMDB_TOKEN');
  const bearer = token.length > 40;
  const url = new URL(TMDB + path);
  if (!bearer) url.searchParams.set('api_key', token);
  const headers: Record<string, string> = { accept: 'application/json' };
  if (bearer) headers.Authorization = `Bearer ${token}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, { headers });
    if (res.status === 429) { await new Promise((r) => setTimeout(r, 1500)); continue; }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`TMDB ${res.status}`);
    return res.json();
  }
  throw new Error('TMDB 429');
}

const isOurs = (name: string) => {
  const n = name.toLowerCase();
  return (n.startsWith('netflix') && !n.includes('kids')) || n.includes('amazon');
};

async function offers(type: string, id: number): Promise<Offer[]> {
  const d = await tmdb(`/${type}/${id}/watch/providers`);
  const r = d?.results?.[REGION] ?? {};
  const out: Offer[] = [];
  for (const kind of ['flatrate', 'rent', 'buy'] as Kind[]) {
    for (const p of r[kind] ?? []) out.push({ name: String(p.provider_name), kind });
  }
  return out;
}

const KIND_NL: Record<Kind, string> = { flatrate: 'abonnement', rent: 'huren', buy: 'kopen' };

function describe(matched: Offer[]) {
  const by = new Map<string, Set<Kind>>();
  for (const o of matched) {
    if (!by.has(o.name)) by.set(o.name, new Set());
    by.get(o.name)!.add(o.kind);
  }
  return [...by].map(([name, kinds]) => `${name} (${[...kinds].map((k) => KIND_NL[k]).join(', ')})`).join(', ');
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const db = createClient(env('SUPABASE_URL'), serverKey(), {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Alleen de geplande taak kent het geheim.
  const secret = (req.headers.get('x-cron-secret') ?? '').trim();
  if (secret.length < 32 || secret.length > 200) return json({ error: 'Geen toegang' }, 401);
  const { data: ok, error: okErr } = await db.rpc('notify_secret_ok', { s: secret });
  if (okErr) return json({ error: 'Controle mislukt' }, 500);
  if (ok !== true) return json({ error: 'Geen toegang' }, 401);

  let body: { ping?: boolean } = {};
  try { body = await req.json(); } catch { /* lege body */ }
  if (body?.ping === true) {
    const { error: pingErr } = await db.from('notify_runs').select('id').limit(1);
    return json({ ok: !pingErr, ping: true, sleutel: keyKind() }, pingErr ? 500 : 200);
  }

  // Rem: hoogstens één run per 6 uur.
  const { data: last } = await db.from('notify_runs').select('ran_at').order('ran_at', { ascending: false }).limit(1);
  if (last?.length && Date.now() - new Date(last[0].ran_at).getTime() < MIN_HOURS_BETWEEN_RUNS * 3600e3) {
    return new Response(JSON.stringify({ skipped: 'te kort na de vorige run' }), { status: 429 });
  }
  const { data: run, error: runErr } = await db.from('notify_runs').insert({}).select('id').single();
  if (runErr) return new Response(JSON.stringify({ error: 'run' }), { status: 500 });

  let titles = 0, notes = 0;
  try {
    const { data: profs, error: pErr } = await db.from('profiles')
      .select('user_id, display_name, notify_scope, notify_rent').eq('notify_enabled', true);
    if (pErr) throw pErr;
    if (!profs?.length) {
      await db.from('notify_runs').update({ titles: 0, notifications: 0 }).eq('id', run.id);
      return new Response(JSON.stringify({ titles: 0, notifications: 0 }));
    }
    const userIds = profs.map((p) => p.user_id);

    const { data: items, error: iErr } = await db.from('list_items')
      .select('user_id, media_type, tmdb_id, status, rewatch, meta')
      .in('user_id', userIds).or('status.eq.want,rewatch.eq.true');
    if (iErr) throw iErr;
    const { data: states, error: sErr } = await db.from('notify_state')
      .select('user_id, media_type, tmdb_id, settings_key, providers').in('user_id', userIds);
    if (sErr) throw sErr;
    const stateMap = new Map(states!.map((s) => [`${s.user_id}|${s.media_type}:${s.tmdb_id}`, s]));

    // Beschikbaarheid per unieke titel ophalen (8 tegelijk).
    const keys = [...new Set(items!.map((i) => `${i.media_type}:${i.tmdb_id}`))];
    titles = keys.length;
    const avail = new Map<string, Offer[] | null>();
    for (let i = 0; i < keys.length; i += 8) {
      await Promise.all(keys.slice(i, i + 8).map(async (k) => {
        const [type, id] = k.split(':');
        try { avail.set(k, await offers(type, Number(id))); } catch { avail.set(k, null); }
      }));
    }

    for (const p of profs) {
      const settingsKey = `${p.notify_scope}|${p.notify_rent ? 'rent' : 'sub'}`;
      const kinds: Kind[] = p.notify_rent ? ['flatrate', 'rent', 'buy'] : ['flatrate'];
      const mine = items!.filter((i) => i.user_id === p.user_id);
      // deno-lint-ignore no-explicit-any
      const fresh: any[] = [];
      const upserts = [];
      for (const it of mine) {
        const k = `${it.media_type}:${it.tmdb_id}`;
        const all = avail.get(k);
        if (all == null) continue; // TMDB-fout: deze titel volgende nacht opnieuw
        const matched = all.filter((o) => kinds.includes(o.kind) && (p.notify_scope === 'all' || isOurs(o.name)));
        const now = [...new Set(matched.map((o) => o.name))].sort();
        const prev = stateMap.get(`${p.user_id}|${k}`);
        // Alleen melden bij een overgang van "niet beschikbaar" naar "beschikbaar", met dezelfde instellingen.
        // Nieuwe titel in de lijst of gewijzigde instellingen: enkel de huidige toestand onthouden.
        if (prev && prev.settings_key === settingsKey && prev.providers.length === 0 && now.length > 0) {
          fresh.push({
            id: it.tmdb_id, type: it.media_type,
            title: it.meta?.title || `${it.media_type === 'tv' ? 'Serie' : 'Film'} ${it.tmdb_id}`,
            year: it.meta?.year ?? null, where: describe(matched),
          });
        }
        upserts.push({ user_id: p.user_id, media_type: it.media_type, tmdb_id: it.tmdb_id,
          settings_key: settingsKey, providers: now, updated_at: new Date().toISOString() });
      }

      if (fresh.length) {
        const { error } = await db.from('notifications').insert(fresh.map((f) => ({
          user_id: p.user_id, kind: 'available', media_type: f.type, tmdb_id: f.id,
          title: String(f.title).slice(0, 300), year: f.year, where_text: f.where.slice(0, 1000),
        })));
        if (error) throw error;
        notes += fresh.length;
      }
      // Pas na het bewaren van de meldingen de nieuwe toestand bewaren (anders volgende nacht opnieuw).
      if (upserts.length) {
        const { error } = await db.from('notify_state').upsert(upserts, { onConflict: 'user_id,media_type,tmdb_id' });
        if (error) throw error;
      }
      // Titels die niet meer op de lijst staan opruimen.
      const keep = new Set(mine.map((i) => `${i.media_type}:${i.tmdb_id}`));
      const stale = states!.filter((s) => s.user_id === p.user_id && !keep.has(`${s.media_type}:${s.tmdb_id}`));
      for (const s of stale) {
        await db.from('notify_state').delete()
          .match({ user_id: s.user_id, media_type: s.media_type, tmdb_id: s.tmdb_id });
      }
    }
    // Oude meldingen (ouder dan 180 dagen) opruimen.
    await db.from('notifications').delete().lt('created_at', new Date(Date.now() - 180 * 864e5).toISOString());
    await db.from('notify_runs').update({ titles, notifications: notes }).eq('id', run.id);
    return new Response(JSON.stringify({ titles, notifications: notes }), { headers: { 'Content-Type': 'application/json' } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await db.from('notify_runs').update({ titles, notifications: notes, error: msg.slice(0, 500) }).eq('id', run.id);
    console.error(msg);
    return new Response(JSON.stringify({ error: 'mislukt' }), { status: 500 });
  }
});
