import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { CONFIG } from './config.js';

// Komt de gebruiker binnen via een herstel- of uitnodigingslink? Dan eerst wachtwoord laten kiezen.
const hash = location.hash || '';
let mustSetPassword = /type=(recovery|invite)/.test(hash);

const sb = createClient(CONFIG.supabaseUrl, CONFIG.supabaseKey, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});

const $ = (sel) => document.querySelector(sel);
const IMG = 'https://image.tmdb.org/t/p/';
const PAGE = 48;
const FILTER_KEY = 'ss-filters-v2';
const DEFAULTS = {
  q: '', service: 'all', type: 'all', genre: '', yearFrom: '', yearTo: '',
  score: '0', votes: '1000', runtime: '0', list: 'all', mine: '', sort: 'imdb', dir: 'desc',
};
// Lijstfilters waarbij het minimum aantal stemmen niet telt (eigen lijsten tonen alles).
const PERSONAL_LISTS = ['want', 'rewatch', 'towatch', 'seen', 'nointerest'];

let user = null;
let catalog = [];
let catalogLoaded = false;
let byKey = new Map();
// "movie:123" -> { status: 'want'|'seen'|'nointerest'|null, rewatch, rating, meta }
let lists = new Map();
let dbOutdated = false;
let filtered = [];
let shown = 0;
let filters = loadFilters();
let ratingsPromise = null;
let ext = { q: '', items: [], state: 'idle', byKey: new Map() };

// ---------- hulpfuncties ----------
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const keyOf = (it) => `${it.type}:${it.id}`;
const fmtScore = (n) => (n == null ? '–' : n.toFixed(1).replace('.', ','));
const fmtVotes = (n) => (n ? n.toLocaleString('nl-BE') : '0');
const starText = (n) => '★'.repeat(n) + '☆'.repeat(5 - n);
function fmtRuntime(min) {
  if (!min) return '';
  const h = Math.floor(min / 60), m = min % 60;
  return h ? `${h} u ${m ? m + ' min' : ''}`.trim() : `${m} min`;
}
function loadFilters() {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(FILTER_KEY) || '{}') }; }
  catch { return { ...DEFAULTS }; }
}
function saveFilters() {
  try { localStorage.setItem(FILTER_KEY, JSON.stringify(filters)); } catch { /* niet erg */ }
}
function showView(name) {
  for (const v of ['login', 'forgot', 'password', 'app']) $(`#view-${v}`).hidden = v !== name;
}
function getItem(key) {
  return byKey.get(key) || ext.byKey.get(key) || lists.get(key)?.meta || null;
}
const entryOf = (it) => lists.get(keyOf(it)) || { status: null, rewatch: false, rating: null };

// ---------- authenticatie ----------
async function init() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  sb.auth.onAuthStateChange((event, session) => {
    if (event === 'PASSWORD_RECOVERY') mustSetPassword = true;
    handleSession(session);
  });
  const { data } = await sb.auth.getSession();
  handleSession(data.session);
}

let lastUserId = null;
function handleSession(session) {
  user = session?.user ?? null;
  if (!user) {
    lastUserId = null;
    lists = new Map();
    showView('login');
    return;
  }
  if (mustSetPassword) {
    showView('password');
    $('#password-cancel').hidden = true;
    return;
  }
  showView('app');
  $('#user-btn').textContent = `👤 ${user.email?.split('@')[0] ?? 'Profiel'} ▾`;
  $('#user-email').textContent = user.email ?? '';
  if (lastUserId !== user.id) {
    lastUserId = user.id;
    loadLists();
  }
  if (!catalogLoaded) loadCatalog();
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const msg = $('#login-msg');
  msg.textContent = 'Bezig…';
  const { error } = await sb.auth.signInWithPassword({ email: f.get('email').trim(), password: f.get('password') });
  msg.textContent = error ? 'Aanmelden mislukt. Controleer je e-mail en wachtwoord.' : '';
});

// Wachtwoord vergeten: Supabase stuurt een mail met een herstellink naar deze app.
$('#forgot-link').addEventListener('click', () => {
  $('#forgot-form').elements.email.value = $('#login-form').elements.email.value;
  $('#forgot-msg').textContent = '';
  showView('forgot');
});
$('#forgot-back').addEventListener('click', () => showView('login'));
$('#forgot-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#forgot-msg');
  const email = new FormData(e.target).get('email').trim();
  msg.textContent = 'Bezig…';
  const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
  if (error && /rate limit/i.test(error.message)) {
    msg.textContent = 'Er zijn net te veel mails verstuurd. Probeer het over een uur opnieuw.';
  } else if (error) {
    msg.textContent = 'Versturen is niet gelukt. Probeer het later opnieuw.';
  } else {
    msg.textContent = 'Als dit adres een account heeft, is er een mail onderweg. Kijk ook bij spam.';
  }
});

$('#password-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const msg = $('#password-msg');
  if (f.get('pw1') !== f.get('pw2')) { msg.textContent = 'De wachtwoorden zijn niet gelijk.'; return; }
  msg.textContent = 'Bezig…';
  const { error } = await sb.auth.updateUser({ password: f.get('pw1') });
  if (error) {
    msg.textContent = /different from the old/i.test(error.message)
      ? 'Kies een ander wachtwoord dan je huidige.'
      : `Niet gelukt: ${error.message}`;
    return;
  }
  e.target.reset();
  mustSetPassword = false;
  history.replaceState(null, '', location.pathname);
  const { data } = await sb.auth.getSession();
  handleSession(data.session);
  flash('Je wachtwoord is gewijzigd.');
});

$('#password-cancel').addEventListener('click', () => showView('app'));

$('#user-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  $('#user-menu').hidden = !$('#user-menu').hidden;
});
document.addEventListener('click', () => { $('#user-menu').hidden = true; });
$('#btn-change-pw').addEventListener('click', () => {
  $('#password-cancel').hidden = false;
  $('#password-msg').textContent = '';
  showView('password');
});
$('#btn-logout').addEventListener('click', async () => { await sb.auth.signOut(); });

let flashTimer;
function flash(text) {
  const b = $('#banner');
  if (dbOutdated) return;
  b.textContent = text;
  b.hidden = false;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { b.hidden = true; }, 4000);
}

// ---------- lijsten (Supabase) ----------
async function loadLists() {
  let { data, error } = await sb.from('list_items').select('media_type, tmdb_id, status, rewatch, rating, meta');
  if (error && /column/i.test(error.message)) {
    // Database nog niet bijgewerkt met update-2.sql: oude kolommen lezen.
    dbOutdated = true;
    const b = $('#banner');
    b.textContent = 'De database moet nog bijgewerkt worden (update-2.sql). Tot dan kun je alleen bestaande lijsten bekijken.';
    b.hidden = false;
    ({ data, error } = await sb.from('list_items').select('media_type, tmdb_id, status'));
  }
  if (error) { console.warn(error); return; }
  lists = new Map(data.map((r) => [`${r.media_type}:${r.tmdb_id}`, {
    status: r.status ?? null, rewatch: !!r.rewatch, rating: r.rating ?? null, meta: r.meta ?? null,
  }]));
  apply();
}

function compactMeta(it) {
  return {
    id: it.id, type: it.type, title: it.title, localTitle: it.localTitle, lang: it.lang, year: it.year,
    overview: (it.overview || '').slice(0, 800), genres: it.genres || [], runtime: it.runtime ?? null,
    seasons: it.seasons ?? null, poster: it.poster ?? null, imdbId: it.imdbId ?? null,
    imdb: it.imdb ?? null, votes: it.votes ?? 0, popularity: it.popularity ?? 0,
    services: [], providers: it.providers || [],
  };
}

async function saveEntry(it, patch) {
  if (dbOutdated) { alert('Voer eerst update-2.sql uit in Supabase.'); return; }
  const key = keyOf(it);
  const prev = lists.get(key);
  const next = { status: null, rewatch: false, rating: null, ...(prev || {}), ...patch };
  if (next.status !== 'seen') next.rewatch = false;
  next.meta = compactMeta(it);
  const empty = !next.status && !next.rewatch && !next.rating;
  if (empty) lists.delete(key); else lists.set(key, next);
  afterChange(it);

  const req = empty
    ? sb.from('list_items').delete().match({ user_id: user.id, media_type: it.type, tmdb_id: it.id })
    : sb.from('list_items').upsert({
        user_id: user.id, media_type: it.type, tmdb_id: it.id, status: next.status,
        rewatch: next.rewatch, rating: next.rating, meta: next.meta, updated_at: new Date().toISOString(),
      }, { onConflict: 'user_id,media_type,tmdb_id' });
  const { error } = await req;
  if (error) {
    console.warn(error);
    if (prev) lists.set(key, prev); else lists.delete(key);
    afterChange(it);
    alert('Opslaan is niet gelukt. Probeer het opnieuw.');
  }
}

function toggleStatus(it, status) {
  const e = entryOf(it);
  saveEntry(it, { status: e.status === status ? null : status });
}
function toggleRewatch(it) {
  const e = entryOf(it);
  if (e.status !== 'seen') saveEntry(it, { status: 'seen', rewatch: true });
  else saveEntry(it, { rewatch: !e.rewatch });
}
function setRating(it, n) {
  const e = entryOf(it);
  saveEntry(it, { rating: e.rating === n ? null : n });
}

// Na een wijziging: kaart bijwerken, of weghalen als ze niet meer in de filter past.
function afterChange(it) {
  const key = keyOf(it);
  for (const card of document.querySelectorAll(`.card[data-key="${key}"]`)) {
    const inMain = card.closest('#grid');
    if (inMain && !matches(it)) {
      card.remove();
      const i = filtered.findIndex((x) => keyOf(x) === key);
      if (i >= 0) { filtered.splice(i, 1); if (i < shown) shown--; }
      updateCount();
    } else {
      card.outerHTML = cardHtml(it);
    }
  }
  refreshDetail(it);
}

// ---------- catalogus ----------
async function loadCatalog() {
  catalogLoaded = true;
  try {
    const res = await fetch('catalog.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(res.status);
    const data = await res.json();
    catalog = data.items;
    byKey = new Map(catalog.map((it) => [keyOf(it), it]));
    const d = new Date(data.generated);
    $('#updated').textContent = `Catalogus bijgewerkt op ${d.toLocaleDateString('nl-BE')} om ${d.toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit' })} · ${data.count.toLocaleString('nl-BE')} titels`;
    fillGenres();
    syncFilterInputs();
    apply();
  } catch (err) {
    catalogLoaded = false;
    $('#status').textContent = 'De catalogus kon niet geladen worden. Probeer het later opnieuw.';
    console.error(err);
  }
}

function fillGenres() {
  const genres = new Set();
  catalog.forEach((it) => it.genres.forEach((g) => genres.add(g)));
  $('#f-genre').innerHTML = '<option value="">Alle genres</option>' +
    [...genres].sort((a, b) => a.localeCompare(b, 'nl')).map((g) => `<option>${esc(g)}</option>`).join('');
}

// Catalogus + eigen bewaarde titels die niet (meer) op Netflix/Prime staan.
function allItems() {
  const extra = [];
  for (const [k, e] of lists) if (e.meta && !byKey.has(k)) extra.push(e.meta);
  return extra.length ? catalog.concat(extra) : catalog;
}

// ---------- filters ----------
const inputs = {
  q: '#q', service: '#f-service', type: '#f-type', genre: '#f-genre', yearFrom: '#f-year-from',
  yearTo: '#f-year-to', score: '#f-score', votes: '#f-votes', runtime: '#f-runtime',
  list: '#f-list', mine: '#f-mine', sort: '#f-sort', dir: '#f-dir',
};
function syncFilterInputs() {
  for (const [k, sel] of Object.entries(inputs)) $(sel).value = filters[k];
}
let debounce;
for (const [k, sel] of Object.entries(inputs)) {
  $(sel).addEventListener('input', (e) => {
    filters[k] = e.target.value;
    if (k === 'sort') {
      filters.dir = e.target.value === 'title' ? 'asc' : 'desc';
      $('#f-dir').value = filters.dir;
    }
    saveFilters();
    clearTimeout(debounce);
    debounce = setTimeout(apply, k === 'q' || k.startsWith('year') ? 250 : 0);
  });
}
$('#f-reset').addEventListener('click', () => {
  filters = { ...DEFAULTS };
  saveFilters();
  syncFilterInputs();
  apply();
});

function normalize(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}

function matches(it) {
  const f = filters;
  if (f.service === 'other' ? it.services.length > 0 : f.service !== 'all' && !it.services.includes(f.service)) return false;
  if (f.type !== 'all' && it.type !== f.type) return false;
  if (f.genre && !(it.genres || []).includes(f.genre)) return false;
  if (f.yearFrom || f.yearTo) {
    if (!it.year) return false;
    if (it.year < (Number(f.yearFrom) || 0) || it.year > (Number(f.yearTo) || 9999)) return false;
  }
  const minScore = Number(f.score) || 0;
  if (minScore && (it.imdb ?? 0) < minScore) return false;
  const maxRun = Number(f.runtime) || 0;
  if (maxRun && (!it.runtime || it.runtime > maxRun)) return false;

  const e = lists.get(keyOf(it));
  const st = e?.status;
  switch (f.list) {
    case 'all': if (st === 'nointerest') return false; break;
    case 'unseen': if (st === 'seen' || st === 'nointerest') return false; break;
    case 'towatch': if (st !== 'want' && !e?.rewatch) return false; break;
    case 'want': if (st !== 'want') return false; break;
    case 'rewatch': if (!e?.rewatch) return false; break;
    case 'seen': if (st !== 'seen') return false; break;
    case 'nointerest': if (st !== 'nointerest') return false; break;
    default: break; // everything
  }
  const r = e?.rating || 0;
  if (f.mine === 'rated' && !r) return false;
  if (f.mine === 'unrated' && r) return false;
  if (['3', '4', '5'].includes(f.mine) && r < Number(f.mine)) return false;

  const personal = PERSONAL_LISTS.includes(f.list) || f.mine;
  const minVotes = Number(f.votes) || 0;
  if (!personal && minVotes && (it.votes ?? 0) < minVotes) return false;

  const q = normalize(f.q.trim());
  if (q && !normalize(it.title).includes(q) && !normalize(it.localTitle).includes(q)) return false;
  return true;
}

function sortValue(it, field) {
  return field === 'mine' ? lists.get(keyOf(it))?.rating ?? null : it[field];
}

function apply() {
  if (!catalog.length) return;
  filtered = allItems().filter(matches);
  const dir = filters.dir === 'asc' ? 1 : -1;
  const field = filters.sort;
  filtered.sort((a, b) => {
    if (field === 'title') return dir * a.title.localeCompare(b.title, 'nl', { sensitivity: 'base' });
    const va = sortValue(a, field), vb = sortValue(b, field);
    const na = va == null || va === 0, nb = vb == null || vb === 0;
    if (na && nb) return (b.votes || 0) - (a.votes || 0);
    if (na) return 1; // lege waarden altijd achteraan
    if (nb) return -1;
    if (va !== vb) return dir * (va - vb);
    return (b.votes || 0) - (a.votes || 0);
  });
  updateCount();
  $('#grid').innerHTML = '';
  shown = 0;
  renderMore();
  updateExt();
}

function updateCount() {
  $('#count').textContent = `· ${filtered.length.toLocaleString('nl-BE')} titels`;
  $('#status').textContent = filtered.length ? '' : 'Geen titels gevonden met deze filters.';
}

// ---------- weergave ----------
function badges(it) {
  if (!it.services.length) return '<span class="svc other" title="Niet op Netflix of Prime">elders</span>';
  return it.services.map((s) => s === 'netflix'
    ? '<span class="svc netflix" title="Netflix">N</span>'
    : '<span class="svc prime" title="Prime Video">prime</span>').join('');
}
function chip(act, on, label, title, extra = '') {
  return `<button class="chip ${on ? 'on' : ''} ${extra}" data-act="${act}" title="${title}">${label}</button>`;
}
function cardActions(it) {
  const e = entryOf(it);
  return chip('want', e.status === 'want', e.status === 'want' ? '★ Lijst' : '+ Zien', 'Wil ik zien') +
    chip('seen', e.status === 'seen', e.status === 'seen' ? '✓ Gezien' : 'Gezien?', 'Gezien', 'seen') +
    (e.status === 'seen' ? chip('rewatch', e.rewatch, e.rewatch ? '↻ Opnieuw' : '↻', 'Opnieuw zien', 'rewatch') : '') +
    chip('nointerest', e.status === 'nointerest', '✕', 'Geen interesse', 'nointerest');
}
function detailActions(it) {
  const e = entryOf(it);
  return chip('want', e.status === 'want', e.status === 'want' ? '★ Op mijn lijst' : '+ Wil ik zien', 'Wil ik zien') +
    chip('seen', e.status === 'seen', '✓ Gezien', 'Gezien', 'seen') +
    chip('rewatch', e.rewatch, '↻ Opnieuw zien', 'Al gezien, maar wil ik opnieuw zien', 'rewatch') +
    chip('nointerest', e.status === 'nointerest', '✕ Geen interesse', 'Geen interesse', 'nointerest');
}
function starsInput(it) {
  const r = entryOf(it).rating || 0;
  return Array.from({ length: 5 }, (_, i) =>
    `<button class="star ${i < r ? 'on' : ''}" data-act="rate" data-n="${i + 1}" title="${i + 1} ster${i ? 'ren' : ''}">★</button>`).join('');
}
function cardHtml(it) {
  const e = entryOf(it);
  const local = it.localTitle && it.localTitle !== it.title ? `<span class="local">${esc(it.localTitle)}</span>` : '';
  const poster = it.poster
    ? `<img loading="lazy" src="${IMG}w342${it.poster}" alt="">`
    : `<div class="noposter">${esc(it.title)}</div>`;
  const meta = [it.year, it.type === 'tv' ? 'Serie' : 'Film', it.type === 'tv' && it.seasons ? `${it.seasons} seiz.` : fmtRuntime(it.runtime)]
    .filter(Boolean).join(' · ');
  const elsewhere = !it.services.length
    ? `<p class="where">${it.providers?.length ? `Op ${esc(it.providers.slice(0, 2).join(', '))}` : 'Niet op streaming in BE'}</p>` : '';
  return `<article class="card ${e.status === 'seen' ? 'is-seen' : ''} ${e.status === 'nointerest' ? 'is-out' : ''}" data-key="${keyOf(it)}">
    <button class="poster" data-act="open" aria-label="Details ${esc(it.title)}">${poster}
      <span class="score" title="${fmtVotes(it.votes)} stemmen">★ ${fmtScore(it.imdb)}</span>
      <span class="svcs">${badges(it)}</span>
      ${e.rating ? `<span class="mine" title="Mijn score">${starText(e.rating)}</span>` : ''}
    </button>
    <div class="info">
      <h3 data-act="open">${esc(it.title)}</h3>${local}
      <p class="meta">${meta}</p>${elsewhere}
      <div class="actions">${cardActions(it)}</div>
    </div>
  </article>`;
}
function renderMore() {
  const slice = filtered.slice(shown, shown + PAGE);
  $('#grid').insertAdjacentHTML('beforeend', slice.map(cardHtml).join(''));
  shown += slice.length;
}

new IntersectionObserver((entries) => {
  if (entries[0].isIntersecting && shown < filtered.length) renderMore();
}, { rootMargin: '800px' }).observe($('#sentinel'));

function handleAction(act, it, el) {
  if (act === 'open') openDetail(it);
  else if (act === 'rewatch') toggleRewatch(it);
  else if (act === 'rate') setRating(it, Number(el.dataset.n));
  else toggleStatus(it, act);
}
for (const grid of ['#grid', '#ext-grid']) {
  $(grid).addEventListener('click', (e) => {
    const actEl = e.target.closest('[data-act]');
    const card = e.target.closest('.card');
    if (!actEl || !card) return;
    const it = getItem(card.dataset.key);
    if (it) handleAction(actEl.dataset.act, it, actEl);
  });
}

// ---------- zoeken buiten Netflix/Prime ----------
function loadRatings() {
  if (!ratingsPromise) {
    ratingsPromise = fetch('ratings.json').then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  }
  return ratingsPromise;
}

let extTimer;
function updateExt() {
  const q = filters.q.trim();
  const box = $('#ext');
  if (q.length < 2) { box.hidden = true; return; }
  box.hidden = false;
  $('#ext-imdb').href = `https://www.imdb.com/find/?q=${encodeURIComponent(q)}`;
  $('#ext-btn').textContent = `Zoek “${q}” bij alle films en series`;
  if (ext.q !== q) {
    ext = { q, items: [], state: 'idle', byKey: new Map() };
    $('#ext-grid').innerHTML = '';
    $('#ext-status').textContent = filtered.length
      ? 'Staat de titel er niet bij? Zoek dan in alle films en series.'
      : 'Niet gevonden op Netflix of Prime. Even zoeken in alle films en series…';
    clearTimeout(extTimer);
    if (!filtered.length) extTimer = setTimeout(runExtSearch, 500);
  }
}
$('#ext-btn').addEventListener('click', () => runExtSearch());

async function runExtSearch() {
  const q = filters.q.trim();
  if (q.length < 2) return;
  ext = { q, items: [], state: 'loading', byKey: new Map() };
  $('#ext-status').textContent = 'Zoeken…';
  $('#ext-grid').innerHTML = '';
  const [res, ratings] = await Promise.all([
    sb.functions.invoke('tmdb-search', { body: { query: q } }),
    loadRatings(),
  ]);
  if (ext.q !== q) return; // intussen iets anders gezocht
  if (res.error || !res.data?.items) {
    console.warn(res.error || res.data);
    ext.state = 'error';
    $('#ext-status').innerHTML = 'Zoeken in alle films is nog niet ingesteld of lukt nu niet. Gebruik intussen de link “Zoek op IMDb”.';
    return;
  }
  ext.items = res.data.items.map((it) => {
    const key = keyOf(it);
    if (byKey.has(key)) return byKey.get(key); // staat toch op Netflix/Prime
    const r = it.imdbId ? ratings[it.imdbId.slice(2)] : null;
    return { ...it, services: [], imdb: r ? r[0] : null, votes: r ? r[1] : 0 };
  });
  ext.byKey = new Map(ext.items.map((it) => [keyOf(it), it]));
  ext.state = 'done';
  $('#ext-status').textContent = ext.items.length
    ? 'Bewaar een titel met “+ Zien” om ze in je lijst te zetten.'
    : 'Niets gevonden. Probeer de originele titel of zoek op IMDb.';
  $('#ext-grid').innerHTML = ext.items.map(cardHtml).join('');
}

// ---------- detailvenster ----------
const dlg = $('#detail');
let detailItem = null;
function detailHtml(it) {
  const q = encodeURIComponent(it.localTitle || it.title);
  const links = [
    it.imdbId
      ? `<a href="https://www.imdb.com/title/${it.imdbId}/" target="_blank" rel="noopener">IMDb</a>`
      : `<a href="https://www.imdb.com/find/?q=${encodeURIComponent(it.title)}" target="_blank" rel="noopener">Zoek op IMDb</a>`,
    it.services.includes('netflix') ? `<a href="https://www.netflix.com/search?q=${q}" target="_blank" rel="noopener">Zoek op Netflix</a>` : '',
    it.services.includes('prime') ? `<a href="https://www.primevideo.com/search/ref=atv_nb_sug?phrase=${q}" target="_blank" rel="noopener">Zoek op Prime Video</a>` : '',
    `<a href="https://www.themoviedb.org/${it.type}/${it.id}" target="_blank" rel="noopener">TMDB</a>`,
  ].filter(Boolean).join('');
  const meta = [it.year, it.type === 'tv' ? 'Serie' : 'Film',
    it.type === 'tv' && it.seasons ? `${it.seasons} seizoen${it.seasons > 1 ? 'en' : ''}` : '',
    it.runtime ? fmtRuntime(it.runtime) + (it.type === 'tv' ? ' per aflevering' : '') : '',
    it.lang ? it.lang.toUpperCase() : ''].filter(Boolean).join(' · ');
  const where = it.services.length ? '' : `<p class="where">${it.providers?.length
    ? `In België te zien op: ${esc(it.providers.join(', '))}`
    : 'Niet beschikbaar op een streamingabonnement in België (volgens JustWatch).'}</p>`;
  return `<form method="dialog" class="detail ${it.poster ? '' : 'noimg'}">
    <button class="close" aria-label="Sluiten">✕</button>
    ${it.poster ? `<img class="dposter" src="${IMG}w500${it.poster}" alt="">` : ''}
    <div class="dbody">
      <h2>${esc(it.title)}</h2>
      ${it.localTitle && it.localTitle !== it.title ? `<p class="local">${esc(it.localTitle)}</p>` : ''}
      <p class="meta">${meta}</p>
      <p class="dscore"><strong>★ ${fmtScore(it.imdb)}</strong> IMDb <span class="muted">(${fmtVotes(it.votes)} stemmen)</span> ${badges(it)}</p>
      ${where}
      <p class="genres">${(it.genres || []).map((g) => `<span>${esc(g)}</span>`).join('')}</p>
      <p class="overview">${esc(it.overview) || '<span class="muted">Geen beschrijving beschikbaar.</span>'}</p>
      <div class="myscore"><span class="muted">Mijn score:</span> <span class="stars" data-detail-stars>${starsInput(it)}</span></div>
      <div class="actions big" data-detail-actions>${detailActions(it)}</div>
      <p class="links">${links}</p>
    </div>
  </form>`;
}
function openDetail(it) {
  detailItem = it;
  dlg.innerHTML = detailHtml(it);
  dlg.showModal();
}
function refreshDetail(it) {
  if (dlg.open && detailItem && keyOf(detailItem) === keyOf(it)) {
    dlg.querySelector('[data-detail-actions]').innerHTML = detailActions(it);
    dlg.querySelector('[data-detail-stars]').innerHTML = starsInput(it);
  }
}
dlg.addEventListener('click', (e) => {
  if (e.target === dlg) { dlg.close(); return; }
  const btn = e.target.closest('[data-act]');
  if (btn && detailItem) { e.preventDefault(); handleAction(btn.dataset.act, detailItem, btn); }
});

// Filters standaard dichtklappen op kleine schermen
if (window.matchMedia('(max-width: 700px)').matches) $('#filters').open = false;

init();
