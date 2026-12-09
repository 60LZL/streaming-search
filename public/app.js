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
const FILTER_KEY = 'ss-filters-v1';
const DEFAULTS = {
  q: '', service: 'all', type: 'all', genre: '', yearFrom: '', yearTo: '',
  score: '0', votes: '1000', runtime: '0', list: 'all', sort: 'imdb', dir: 'desc',
};

let user = null;
let catalog = [];
let catalogLoaded = false;
let lists = new Map(); // "movie:123" -> 'want' | 'seen'
let filtered = [];
let shown = 0;
let filters = loadFilters();

// ---------- hulpfuncties ----------
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const keyOf = (it) => `${it.type}:${it.id}`;
const fmtScore = (n) => (n == null ? '–' : n.toFixed(1).replace('.', ','));
const fmtVotes = (n) => (n ? n.toLocaleString('nl-BE') : '0');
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
    showView('login');
    return;
  }
  if (mustSetPassword) {
    showView('password');
    $('#password-cancel').hidden = true;
    return;
  }
  showView('app');
  $('#user-btn').textContent = user.email?.split('@')[0] ?? 'Profiel';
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
  const email = $('#login-form').elements.email.value;
  $('#forgot-form').elements.email.value = email;
  $('#forgot-msg').textContent = '';
  showView('forgot');
});
$('#forgot-back').addEventListener('click', () => showView('login'));
$('#forgot-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#forgot-msg');
  const email = new FormData(e.target).get('email').trim();
  msg.textContent = 'Bezig…';
  const { error } = await sb.auth.resetPasswordForEmail(email, {
    redirectTo: location.origin + location.pathname,
  });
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
  if (error) { msg.textContent = `Niet gelukt: ${error.message}`; return; }
  msg.textContent = '';
  e.target.reset();
  mustSetPassword = false;
  history.replaceState(null, '', location.pathname);
  const { data } = await sb.auth.getSession();
  handleSession(data.session);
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
$('#btn-logout').addEventListener('click', async () => {
  await sb.auth.signOut();
  lists = new Map();
});

// ---------- lijsten (Supabase) ----------
async function loadLists() {
  const { data, error } = await sb.from('list_items').select('media_type, tmdb_id, status');
  if (error) { console.warn(error); return; }
  lists = new Map(data.map((r) => [`${r.media_type}:${r.tmdb_id}`, r.status]));
  apply();
}

async function toggleList(item, status) {
  const key = keyOf(item);
  const current = lists.get(key);
  const next = current === status ? null : status;
  // meteen tonen, daarna opslaan
  if (next) lists.set(key, next); else lists.delete(key);
  refreshCard(key);
  refreshDetail(item);

  const req = next
    ? sb.from('list_items').upsert(
        { user_id: user.id, media_type: item.type, tmdb_id: item.id, status: next, updated_at: new Date().toISOString() },
        { onConflict: 'user_id,media_type,tmdb_id' })
    : sb.from('list_items').delete().match({ user_id: user.id, media_type: item.type, tmdb_id: item.id });
  const { error } = await req;
  if (error) {
    console.warn(error);
    if (current) lists.set(key, current); else lists.delete(key);
    refreshCard(key);
    refreshDetail(item);
    alert('Opslaan is niet gelukt. Probeer het opnieuw.');
  } else if (filters.list !== 'all') {
    apply();
  }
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
let byKey = new Map();

function fillGenres() {
  const genres = new Set();
  catalog.forEach((it) => it.genres.forEach((g) => genres.add(g)));
  const sel = $('#f-genre');
  sel.innerHTML = '<option value="">Alle genres</option>' +
    [...genres].sort((a, b) => a.localeCompare(b, 'nl')).map((g) => `<option>${esc(g)}</option>`).join('');
}

// ---------- filters ----------
const inputs = {
  q: '#q', service: '#f-service', type: '#f-type', genre: '#f-genre', yearFrom: '#f-year-from',
  yearTo: '#f-year-to', score: '#f-score', votes: '#f-votes', runtime: '#f-runtime',
  list: '#f-list', sort: '#f-sort', dir: '#f-dir',
};
function syncFilterInputs() {
  for (const [k, sel] of Object.entries(inputs)) $(sel).value = filters[k];
}
let debounce;
for (const [k, sel] of Object.entries(inputs)) {
  $(sel).addEventListener('input', (e) => {
    filters[k] = e.target.value;
    if (k === 'sort') {
      filters.dir = k === 'sort' && e.target.value === 'title' ? 'asc' : 'desc';
      $('#f-dir').value = filters.dir;
    }
    saveFilters();
    clearTimeout(debounce);
    debounce = setTimeout(apply, k === 'q' || k.startsWith('year') ? 200 : 0);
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

function apply() {
  if (!catalog.length) return;
  const q = normalize(filters.q.trim());
  const yFrom = Number(filters.yearFrom) || 0;
  const yTo = Number(filters.yearTo) || 9999;
  const minScore = Number(filters.score) || 0;
  const minVotes = Number(filters.votes) || 0;
  const maxRun = Number(filters.runtime) || 0;

  filtered = catalog.filter((it) => {
    if (filters.service !== 'all' && !it.services.includes(filters.service)) return false;
    if (filters.type !== 'all' && it.type !== filters.type) return false;
    if (filters.genre && !it.genres.includes(filters.genre)) return false;
    if (it.year && (it.year < yFrom || it.year > yTo)) return false;
    if (!it.year && (filters.yearFrom || filters.yearTo)) return false;
    if (minScore && (it.imdb ?? 0) < minScore) return false;
    if (minVotes && (it.votes ?? 0) < minVotes) return false;
    if (maxRun && (!it.runtime || it.runtime > maxRun)) return false;
    const st = lists.get(keyOf(it));
    if (filters.list === 'want' && st !== 'want') return false;
    if (filters.list === 'seen' && st !== 'seen') return false;
    if (filters.list === 'unseen' && st === 'seen') return false;
    if (q && !normalize(it.title).includes(q) && !normalize(it.localTitle).includes(q)) return false;
    return true;
  });

  const dir = filters.dir === 'asc' ? 1 : -1;
  const field = filters.sort;
  filtered.sort((a, b) => {
    if (field === 'title') return dir * a.title.localeCompare(b.title, 'nl', { sensitivity: 'base' });
    const va = a[field], vb = b[field];
    const na = va == null || va === 0, nb = vb == null || vb === 0;
    if (na && nb) return (b.votes || 0) - (a.votes || 0);
    if (na) return 1; // lege waarden altijd achteraan
    if (nb) return -1;
    if (va !== vb) return dir * (va - vb);
    return (b.votes || 0) - (a.votes || 0);
  });

  $('#count').textContent = `· ${filtered.length.toLocaleString('nl-BE')} titels`;
  $('#status').textContent = filtered.length ? '' : 'Geen titels gevonden met deze filters.';
  $('#grid').innerHTML = '';
  shown = 0;
  renderMore();
}

// ---------- weergave ----------
function badges(it) {
  return it.services.map((s) => s === 'netflix'
    ? '<span class="svc netflix" title="Netflix">N</span>'
    : '<span class="svc prime" title="Prime Video">prime</span>').join('');
}
function listButtons(it) {
  const st = lists.get(keyOf(it));
  return `<button class="chip ${st === 'want' ? 'on' : ''}" data-act="want">${st === 'want' ? '★ Op mijn lijst' : '+ Wil ik zien'}</button>
          <button class="chip ${st === 'seen' ? 'on seen' : ''}" data-act="seen">${st === 'seen' ? '✓ Gezien' : 'Gezien?'}</button>`;
}
function cardHtml(it) {
  const local = it.localTitle && it.localTitle !== it.title ? `<span class="local">${esc(it.localTitle)}</span>` : '';
  const poster = it.poster
    ? `<img loading="lazy" src="${IMG}w342${it.poster}" alt="">`
    : `<div class="noposter">${esc(it.title)}</div>`;
  const meta = [it.year, it.type === 'tv' ? 'Serie' : 'Film', it.type === 'tv' && it.seasons ? `${it.seasons} seiz.` : fmtRuntime(it.runtime)]
    .filter(Boolean).join(' · ');
  return `<article class="card ${lists.get(keyOf(it)) === 'seen' ? 'is-seen' : ''}" data-key="${keyOf(it)}">
    <button class="poster" data-act="open" aria-label="Details ${esc(it.title)}">${poster}
      <span class="score" title="${fmtVotes(it.votes)} stemmen">★ ${fmtScore(it.imdb)}</span>
      <span class="svcs">${badges(it)}</span>
    </button>
    <div class="info">
      <h3 data-act="open">${esc(it.title)}</h3>${local}
      <p class="meta">${meta}</p>
      <div class="actions">${listButtons(it)}</div>
    </div>
  </article>`;
}
function renderMore() {
  const slice = filtered.slice(shown, shown + PAGE);
  $('#grid').insertAdjacentHTML('beforeend', slice.map(cardHtml).join(''));
  shown += slice.length;
}
function refreshCard(key) {
  const card = document.querySelector(`.card[data-key="${key}"]`);
  const it = byKey.get(key);
  if (card && it) {
    card.querySelector('.actions').innerHTML = listButtons(it);
    card.classList.toggle('is-seen', lists.get(key) === 'seen');
  }
}

new IntersectionObserver((entries) => {
  if (entries[0].isIntersecting && shown < filtered.length) renderMore();
}, { rootMargin: '800px' }).observe($('#sentinel'));

$('#grid').addEventListener('click', (e) => {
  const actEl = e.target.closest('[data-act]');
  const card = e.target.closest('.card');
  if (!actEl || !card) return;
  const it = byKey.get(card.dataset.key);
  if (!it) return;
  const act = actEl.dataset.act;
  if (act === 'open') openDetail(it);
  else toggleList(it, act);
});

// ---------- detailvenster ----------
const dlg = $('#detail');
let detailItem = null;
function detailHtml(it) {
  const q = encodeURIComponent(it.localTitle || it.title);
  const links = [
    it.imdbId ? `<a href="https://www.imdb.com/title/${it.imdbId}/" target="_blank" rel="noopener">IMDb</a>` : '',
    it.services.includes('netflix') ? `<a href="https://www.netflix.com/search?q=${q}" target="_blank" rel="noopener">Zoek op Netflix</a>` : '',
    it.services.includes('prime') ? `<a href="https://www.primevideo.com/search/ref=atv_nb_sug?phrase=${q}" target="_blank" rel="noopener">Zoek op Prime Video</a>` : '',
    `<a href="https://www.themoviedb.org/${it.type}/${it.id}" target="_blank" rel="noopener">TMDB</a>`,
  ].filter(Boolean).join('');
  const meta = [it.year, it.type === 'tv' ? 'Serie' : 'Film',
    it.type === 'tv' && it.seasons ? `${it.seasons} seizoen${it.seasons > 1 ? 'en' : ''}` : '',
    fmtRuntime(it.runtime) + (it.type === 'tv' && it.runtime ? ' per aflevering' : ''),
    it.lang ? it.lang.toUpperCase() : ''].filter(Boolean).join(' · ');
  return `<form method="dialog" class="detail ${it.poster ? '' : 'noimg'}">
    <button class="close" aria-label="Sluiten">✕</button>
    ${it.poster ? `<img class="dposter" src="${IMG}w500${it.poster}" alt="">` : ''}
    <div class="dbody">
      <h2>${esc(it.title)}</h2>
      ${it.localTitle && it.localTitle !== it.title ? `<p class="local">${esc(it.localTitle)}</p>` : ''}
      <p class="meta">${meta}</p>
      <p class="dscore"><strong>★ ${fmtScore(it.imdb)}</strong> IMDb <span class="muted">(${fmtVotes(it.votes)} stemmen)</span> ${badges(it)}</p>
      <p class="genres">${it.genres.map((g) => `<span>${esc(g)}</span>`).join('')}</p>
      <p class="overview">${esc(it.overview) || '<span class="muted">Geen beschrijving beschikbaar.</span>'}</p>
      <div class="actions big" data-detail-actions>${listButtons(it)}</div>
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
    dlg.querySelector('[data-detail-actions]').innerHTML = listButtons(it);
  }
}
dlg.addEventListener('click', (e) => {
  if (e.target === dlg) { dlg.close(); return; }
  const btn = e.target.closest('[data-act]');
  if (btn && detailItem) { e.preventDefault(); toggleList(detailItem, btn.dataset.act); }
});

// Filters standaard dichtklappen op kleine schermen
if (window.matchMedia('(max-width: 700px)').matches) $('#filters').open = false;

init();
