import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { CONFIG } from './config.js';
import { icon } from './icons.js';

// Gele lijn-icoontjes in de knoppen en menu's
for (const el of document.querySelectorAll('[data-icon]')) el.outerHTML = icon(el.dataset.icon, 'y');

// Komt de gebruiker binnen via een herstel- of uitnodigingslink? Dan eerst wachtwoord laten kiezen.
const hash = location.hash || '';
let mustSetPassword = /type=(recovery|invite)/.test(hash);
// Gedeelde link naar een titel: ?t=movie:123
const sharedKey = new URLSearchParams(location.search).get('t');

const sb = createClient(CONFIG.supabaseUrl, CONFIG.supabaseKey, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});

const $ = (sel) => document.querySelector(sel);
const IMG = 'https://image.tmdb.org/t/p/';
const PAGE = 48;
const FILTER_KEY = 'ss-filters-v4';
const DEFAULTS = {
  q: '', service: 'ours', type: 'all', genres: [], genreAll: false, yearFrom: '', yearTo: '',
  score: '0', votes: '1000', runtime: '0', list: 'all', member: '', mine: '', sort: 'imdb', dir: 'desc',
};
// Lijstfilters waarbij het minimum aantal stemmen niet telt (eigen lijsten tonen alles).
const PERSONAL_LISTS = ['want', 'rewatch', 'towatch', 'family', 'seen', 'nointerest'];
const COLORS = ['#e5484d', '#f76b15', '#ffc53d', '#46a758', '#12a594', '#0090ff', '#3e63dd', '#6e56cf', '#ab4aba', '#d6409f'];

let user = null;
let catalog = [];
let catalogLoaded = false;
let byKey = new Map();
// Eigen lijst: "movie:123" -> { status: 'want'|'seen'|'nointerest'|null, rewatch, rating, meta }
let lists = new Map();
// Gezin: "movie:123" -> { users: Set(user_id), meta }  (te bekijken van de andere gezinsleden)
let family = new Map();
let profiles = new Map(); // user_id -> { display_name, color, share_watchlist }
let presets = [];
let filtered = [];
let shown = 0;
let filters = loadFilters();
let ratingsPromise = null;
let ext = { q: '', items: [], state: 'idle', byKey: new Map() };
let sharedHandled = false;

// ---------- hulpfuncties ----------
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const keyOf = (it) => `${it.type}:${it.id}`;

// Titelgegevens die uit de database (eigen lijst of lijst van gezinsleden) of van de zoekfunctie
// komen, worden vóór gebruik opgeschoond: alleen verwachte velden, met het juiste type en formaat.
// Zo kan niemand via de gegevens HTML of code in de pagina van een ander gezinslid krijgen.
function cleanMeta(m, type, id) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const t = type ?? m.type;
  const n = Number(id ?? m.id);
  if ((t !== 'movie' && t !== 'tv') || !Number.isInteger(n) || n < 1 || n > 1e9) return null;
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  const num = (v, min, max, int = false) => {
    const x = typeof v === 'number' ? v : NaN;
    return Number.isFinite(x) && x >= min && x <= max && (!int || Number.isInteger(x)) ? x : null;
  };
  const strList = (v, maxItems, maxLen) => (Array.isArray(v)
    ? v.filter((x) => typeof x === 'string' && x).slice(0, maxItems).map((x) => x.slice(0, maxLen)) : []);
  const pick = (v, re) => (typeof v === 'string' && re.test(v) ? v : null);
  return {
    id: n, type: t,
    title: str(m.title, 300) || str(m.localTitle, 300) || 'Onbekende titel',
    localTitle: str(m.localTitle, 300) || null,
    lang: pick(m.lang, /^[a-z]{2,3}$/),
    year: num(m.year, 1870, 2100, true),
    overview: str(m.overview, 800),
    genres: strList(m.genres, 12, 40),
    runtime: num(m.runtime, 1, 2000, true),
    seasons: num(m.seasons, 1, 500, true),
    poster: pick(m.poster, /^\/[A-Za-z0-9_-]{1,64}\.(jpe?g|png|webp)$/i),
    imdbId: pick(m.imdbId, /^tt\d{5,10}$/),
    imdb: num(m.imdb, 0, 10),
    votes: num(m.votes, 0, 1e8, true) ?? 0,
    popularity: num(m.popularity, 0, 1e7) ?? 0,
    services: [],
    providers: strList(m.providers, 20, 60),
    cast: strList(m.cast, 8, 60),
  };
}
const fmtScore = (n) => (n == null ? '–' : n.toFixed(1).replace('.', ','));
const fmtVotes = (n) => (n ? n.toLocaleString('nl-BE') : '0');
const starText = (n) => '★'.repeat(n) + '☆'.repeat(5 - n);
const randomColor = () => COLORS[Math.floor(Math.random() * COLORS.length)];
function fmtRuntime(min) {
  if (!min) return '';
  const h = Math.floor(min / 60), m = min % 60;
  return h ? `${h} u ${m ? m + ' min' : ''}`.trim() : `${m} min`;
}
function loadFilters() {
  try {
    const saved = JSON.parse(localStorage.getItem(FILTER_KEY) || 'null');
    if (saved) return normalizeFilters(saved);
    // Oudere versies: dienst 'all' heette "Netflix + Prime" maar filterde niet. De huidige
    // weergave krijgt daarom de nieuwe keuze 'ours' (alleen Netflix + Prime). Opgeslagen
    // filters (presets) houden 'all', dat nu "Alles" heet: die tonen dus hetzelfde als voorheen.
    const v3 = JSON.parse(localStorage.getItem('ss-filters-v3') || 'null');
    const old = v3 || (() => {
      const v2 = JSON.parse(localStorage.getItem('ss-filters-v2') || '{}');
      return { ...v2, genres: v2.genre ? [v2.genre] : [] };
    })();
    if (!old.service || old.service === 'all') old.service = 'ours';
    return normalizeFilters(old);
  } catch { return { ...DEFAULTS, genres: [] }; }
}
function normalizeFilters(f) {
  const out = { ...DEFAULTS, ...f };
  out.genres = Array.isArray(out.genres) ? out.genres : [];
  delete out.genre;
  return out;
}
function saveFilters() {
  try { localStorage.setItem(FILTER_KEY, JSON.stringify(filters)); } catch { /* niet erg */ }
}
function showView(name) {
  for (const v of ['login', 'forgot', 'password', 'profile', 'app']) $(`#view-${v}`).hidden = v !== name;
}
function getItem(key) {
  return byKey.get(key) || ext.byKey.get(key) || lists.get(key)?.meta || family.get(key)?.meta || null;
}
const entryOf = (it) => lists.get(keyOf(it)) || { status: null, rewatch: false, rating: null };
const isToWatch = (e) => !!e && (e.status === 'want' || e.rewatch);

// ---------- profielen en icoontjes ----------
function nameOf(uid) {
  const p = profiles.get(uid);
  if (p?.display_name) return p.display_name;
  if (uid === user?.id) return defaultName();
  return 'Gezinslid';
}
function defaultName() {
  const local = (user?.email || '?').split('@')[0].replace(/[._-]+/g, ' ');
  return local.replace(/\b\w/g, (c) => c.toUpperCase()).slice(0, 40);
}
function initials(name) {
  const parts = String(name || '?').trim().split(/[\s._-]+/).filter(Boolean);
  if (!parts.length) return '?';
  const a = parts[0][0];
  const b = parts.length > 1 ? parts[parts.length - 1][0] : (parts[0][1] || '');
  return (a + b).toUpperCase();
}
function textColor(hex) {
  const n = parseInt(String(hex).slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) > 160 ? '#111' : '#fff';
}
function avatarHtml(uid, size = '', override) {
  const name = override?.name ?? nameOf(uid);
  const color = override?.color ?? profiles.get(uid)?.color ?? '#6b7280';
  return `<span class="avatar ${size}" style="background:${esc(color)};color:${textColor(color)}" title="${esc(name)}">${esc(initials(name))}</span>`;
}

async function loadProfiles() {
  // select('*'): werkt met en zonder de meldingskolommen (update-4.sql)
  const { data, error } = await sb.from('profiles').select('*');
  if (error) { console.warn(error); renderUser(); return; }
  profiles = new Map(data.map((p) => [p.user_id, p]));
  if (!profiles.has(user.id)) {
    const mine = { user_id: user.id, display_name: defaultName(), color: randomColor(), share_watchlist: true };
    const { error: e2 } = await sb.from('profiles').insert(mine);
    if (!e2) profiles.set(user.id, mine); else console.warn(e2);
  }
  renderUser();
  fillMembers();
}
function renderUser() {
  $('#user-btn').innerHTML = `${avatarHtml(user.id, 'sm')}<span class="uname">${esc(nameOf(user.id))}</span> ▾`;
  $('#user-email').textContent = user.email ?? '';
}
function fillMembers() {
  const sel = $('#f-member');
  const others = [...profiles.values()].filter((p) => p.user_id !== user.id)
    .sort((a, b) => a.display_name.localeCompare(b.display_name, 'nl'));
  sel.innerHTML = '<option value="">Iedereen</option>' +
    `<option value="${user.id}">Ik (${esc(nameOf(user.id))})</option>` +
    others.map((p) => `<option value="${p.user_id}">${esc(p.display_name)}${p.share_watchlist ? '' : ' (deelt niet)'}</option>`).join('');
  sel.value = profiles.has(filters.member) || filters.member === user.id ? filters.member : '';
  if (sel.value !== filters.member) { filters.member = sel.value; saveFilters(); }
}

// Profielscherm
let profileColor = null;
function openProfile() {
  const p = profiles.get(user.id) || { display_name: defaultName(), color: randomColor(), share_watchlist: true };
  const form = $('#profile-form');
  form.elements.name.value = p.display_name;
  form.elements.share.checked = p.share_watchlist !== false;
  // Meldingen: enkel tonen als de database de kolommen al heeft (na update-4.sql).
  const hasNotify = 'notify_enabled' in p;
  $('#notify-box').hidden = !hasNotify;
  if (hasNotify) {
    form.elements.notify.checked = !!p.notify_enabled;
    form.elements.scope.value = p.notify_scope === 'all' ? 'all' : 'ours';
    form.elements.rent.value = p.notify_rent ? '1' : '0';
    syncNotify();
  }
  profileColor = p.color;
  renderSwatches();
  $('#profile-msg').textContent = '';
  showView('profile');
}
function renderSwatches() {
  $('#color-list').innerHTML = COLORS.map((c) =>
    `<button type="button" class="swatch ${c === profileColor ? 'on' : ''}" data-color="${c}" style="background:${c}" aria-label="Kleur ${c}"></button>`).join('');
  const name = $('#profile-form').elements.name.value || '?';
  $('#profile-preview').innerHTML = avatarHtml(user.id, 'lg', { name, color: profileColor });
}
$('#color-list').addEventListener('click', (e) => {
  const b = e.target.closest('[data-color]');
  if (b) { profileColor = b.dataset.color; renderSwatches(); }
});
$('#color-random').addEventListener('click', () => {
  let c;
  do { c = randomColor(); } while (c === profileColor);
  profileColor = c;
  renderSwatches();
});
$('#profile-form').elements.name.addEventListener('input', renderSwatches);
function syncNotify() {
  const on = $('#profile-form').elements.notify.checked;
  $('#notify-opts').classList.toggle('off', !on);
  for (const el of $('#notify-opts').querySelectorAll('input')) el.disabled = !on;
}
$('#profile-form').elements.notify.addEventListener('change', syncNotify);
$('#profile-cancel').addEventListener('click', () => showView('app'));
$('#profile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const row = {
    user_id: user.id,
    display_name: form.elements.name.value.trim().slice(0, 40) || defaultName(),
    color: profileColor,
    share_watchlist: form.elements.share.checked,
    updated_at: new Date().toISOString(),
  };
  const wasNotify = !!profiles.get(user.id)?.notify_enabled;
  if (!$('#notify-box').hidden) {
    row.notify_enabled = form.elements.notify.checked;
    row.notify_scope = form.elements.scope.value === 'all' ? 'all' : 'ours';
    row.notify_rent = form.elements.rent.value === '1';
  }
  $('#profile-msg').textContent = 'Bezig…';
  const { error } = await sb.from('profiles').upsert(row, { onConflict: 'user_id' });
  if (error) { $('#profile-msg').textContent = `Opslaan niet gelukt: ${error.message}`; return; }
  profiles.set(user.id, row);
  if (row.notify_enabled && !wasNotify) addTestNotification();
  renderUser();
  fillMembers();
  showView('app');
  apply();
  flash('Je profiel is opgeslagen.');
});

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
    family = new Map();
    profiles = new Map();
    presets = [];
    showView('login');
    return;
  }
  if (mustSetPassword) {
    showView('password');
    $('#password-cancel').hidden = true;
    return;
  }
  // Alleen naar de app springen vanaf het aanmeldscherm (niet bij het vernieuwen van de sessie).
  const views = ['login', 'forgot', 'password', 'profile', 'app'];
  const onAuthScreen = !$('#view-login').hidden || !$('#view-forgot').hidden || views.every((v) => $(`#view-${v}`).hidden);
  if (onAuthScreen) showView('app');
  if (lastUserId !== user.id) {
    lastUserId = user.id;
    renderUser();
    loadProfiles().then(() => { loadLists(); loadNotifications(); });
    loadPresets();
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
  showView('app');
  const { data } = await sb.auth.getSession();
  handleSession(data.session);
  flash('Je wachtwoord is gewijzigd.');
});

$('#password-cancel').addEventListener('click', () => showView('app'));

$('#user-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  $('#user-menu').hidden = !$('#user-menu').hidden;
});
document.addEventListener('click', (e) => {
  $('#user-menu').hidden = true;
  if (!e.target.closest('#genre-box')) $('#genre-box').open = false;
});
$('#btn-profile').addEventListener('click', openProfile);
$('#btn-change-pw').addEventListener('click', () => {
  $('#password-cancel').hidden = false;
  $('#password-msg').textContent = '';
  showView('password');
});
$('#btn-logout').addEventListener('click', async () => { await sb.auth.signOut(); });

let flashTimer;
function flash(text) {
  const b = $('#banner');
  b.textContent = text;
  b.hidden = false;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { b.hidden = true; }, 3500);
}

// ---------- lijsten (Supabase) ----------
let listsLoadedAt = 0;
async function loadLists() {
  listsLoadedAt = Date.now();
  const [own, fam] = await Promise.all([
    sb.from('list_items').select('media_type, tmdb_id, status, rewatch, rating, meta').eq('user_id', user.id),
    sb.from('list_items').select('user_id, media_type, tmdb_id, status, rewatch, meta').neq('user_id', user.id),
  ]);
  if (own.error) { console.warn(own.error); return; }
  lists = new Map(own.data.map((r) => [`${r.media_type}:${r.tmdb_id}`, {
    status: r.status ?? null, rewatch: !!r.rewatch, rating: r.rating ?? null,
    meta: cleanMeta(r.meta, r.media_type, r.tmdb_id),
  }]));
  family = new Map();
  for (const r of fam.data || []) {
    if (r.status !== 'want' && !r.rewatch) continue;
    const key = `${r.media_type}:${r.tmdb_id}`;
    if (!family.has(key)) family.set(key, { users: new Set(), meta: cleanMeta(r.meta, r.media_type, r.tmdb_id) });
    family.get(key).users.add(r.user_id);
  }
  apply();
  openSharedTitle();
}
// Gezinslijst verversen als de app terug op de voorgrond komt.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && user && Date.now() - listsLoadedAt > 60000) loadLists();
  if (document.visibilityState === 'visible' && user && Date.now() - notesLoadedAt > 30000) loadNotifications();
});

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
  saveEntry(it, { status: entryOf(it).status === status ? null : status });
}
function toggleRewatch(it) {
  const e = entryOf(it);
  if (e.status !== 'seen') saveEntry(it, { status: 'seen', rewatch: true });
  else saveEntry(it, { rewatch: !e.rewatch });
}
function setRating(it, n) {
  saveEntry(it, { rating: entryOf(it).rating === n ? null : n });
}

// Na een wijziging: kaart bijwerken, of weghalen als ze niet meer in de filter past.
function afterChange(it) {
  const key = keyOf(it);
  for (const card of document.querySelectorAll(`.card[data-key="${key}"]`)) {
    if (card.closest('#grid') && !matches(it)) {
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

// ---------- opgeslagen filters ----------
async function loadPresets() {
  const { data, error } = await sb.from('saved_filters').select('id, name, filters').order('name');
  if (error) { console.warn(error); return; }
  presets = data;
  renderPresets();
}
function renderPresets(selected = '') {
  $('#preset-select').innerHTML = '<option value="">Opgeslagen filters…</option>' +
    presets.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  $('#preset-select').value = selected;
  $('#preset-delete').hidden = !selected;
}
$('#preset-select').addEventListener('change', (e) => {
  const p = presets.find((x) => x.id === e.target.value);
  $('#preset-delete').hidden = !p;
  if (!p) return;
  filters = normalizeFilters({ ...p.filters, q: filters.q });
  saveFilters();
  syncFilterInputs();
  apply();
});
$('#preset-save').addEventListener('click', async () => {
  const name = (prompt('Geef deze filterselectie een naam (bv. "Komedies voor vrijdagavond"):') || '').trim().slice(0, 60);
  if (!name) return;
  const { q, ...toSave } = filters;
  const existing = presets.find((p) => p.name.toLowerCase() === name.toLowerCase());
  const req = existing
    ? sb.from('saved_filters').update({ filters: toSave }).eq('id', existing.id).select('id, name, filters').single()
    : sb.from('saved_filters').insert({ user_id: user.id, name, filters: toSave }).select('id, name, filters').single();
  const { data, error } = await req;
  if (error) { alert(`Opslaan niet gelukt: ${error.message}`); return; }
  presets = presets.filter((p) => p.id !== data.id).concat(data).sort((a, b) => a.name.localeCompare(b.name, 'nl'));
  renderPresets(data.id);
  flash(`Filters opgeslagen als “${name}”.`);
});
$('#preset-delete').addEventListener('click', async () => {
  const id = $('#preset-select').value;
  const p = presets.find((x) => x.id === id);
  if (!p || !confirm(`Opgeslagen filters “${p.name}” verwijderen?`)) return;
  const { error } = await sb.from('saved_filters').delete().eq('id', id);
  if (error) { alert('Verwijderen niet gelukt.'); return; }
  presets = presets.filter((x) => x.id !== id);
  renderPresets();
});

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
    openSharedTitle();
  } catch (err) {
    catalogLoaded = false;
    $('#status').textContent = 'De catalogus kon niet geladen worden. Probeer het later opnieuw.';
    console.error(err);
  }
}

function fillGenres() {
  const genres = new Set();
  catalog.forEach((it) => it.genres.forEach((g) => genres.add(g)));
  $('#genre-list').innerHTML = [...genres].sort((a, b) => a.localeCompare(b, 'nl'))
    .map((g) => `<label class="check"><input type="checkbox" value="${esc(g)}"> ${esc(g)}</label>`).join('');
}
function syncGenres() {
  for (const cb of $('#genre-list').querySelectorAll('input')) cb.checked = filters.genres.includes(cb.value);
  $('#genre-all-mode').checked = !!filters.genreAll;
  const n = filters.genres.length;
  $('#genre-summary').textContent = !n ? 'Alle genres'
    : n <= 2 ? filters.genres.join(filters.genreAll ? ' + ' : ' of ')
    : `${n} genres (${filters.genreAll ? 'allemaal' : 'één ervan'})`;
}
$('#genre-list').addEventListener('change', () => {
  filters.genres = [...$('#genre-list').querySelectorAll('input:checked')].map((cb) => cb.value);
  saveFilters(); syncGenres(); apply();
});
$('#genre-all-mode').addEventListener('change', (e) => {
  filters.genreAll = e.target.checked;
  saveFilters(); syncGenres(); apply();
});
$('#genre-clear').addEventListener('click', () => {
  filters.genres = [];
  saveFilters(); syncGenres(); apply();
});

// Catalogus + eigen en gezinstitels die niet (meer) op Netflix/Prime staan.
function allItems() {
  const extra = new Map();
  for (const [k, e] of lists) if (e.meta && !byKey.has(k)) extra.set(k, e.meta);
  for (const [k, f] of family) if (f.meta && !byKey.has(k) && !extra.has(k)) extra.set(k, f.meta);
  return extra.size ? catalog.concat([...extra.values()]) : catalog;
}

// ---------- filters ----------
const inputs = {
  q: '#q', service: '#f-service', type: '#f-type', yearFrom: '#f-year-from',
  yearTo: '#f-year-to', score: '#f-score', votes: '#f-votes', runtime: '#f-runtime',
  list: '#f-list', member: '#f-member', mine: '#f-mine', sort: '#f-sort', dir: '#f-dir',
};
function syncFilterInputs() {
  for (const [k, sel] of Object.entries(inputs)) {
    const el = $(sel);
    el.value = filters[k];
    if (el.value !== String(filters[k])) filters[k] = el.value; // optie bestaat (nog) niet
  }
  syncGenres();
  syncClear();
}
let debounce;
// Wisknop in het zoekveld: zichtbaar zodra er tekst staat.
function syncClear() { $('#q-clear').hidden = !$('#q').value; }
$('#q').addEventListener('input', syncClear);
$('#q-clear').addEventListener('click', () => {
  $('#q').value = '';
  filters.q = '';
  syncClear();
  saveFilters();
  apply();
  $('#q').focus();
});
for (const [k, sel] of Object.entries(inputs)) {
  $(sel).addEventListener('input', (e) => {
    filters[k] = e.target.value;
    if (k === 'sort') {
      filters.dir = e.target.value === 'title' ? 'asc' : 'desc';
      $('#f-dir').value = filters.dir;
    }
    if (k !== 'q') $('#preset-select').value = '';
    saveFilters();
    clearTimeout(debounce);
    debounce = setTimeout(apply, k === 'q' || k.startsWith('year') ? 250 : 0);
  });
}
$('#f-reset').addEventListener('click', () => {
  filters = { ...DEFAULTS, genres: [] };
  saveFilters();
  syncFilterInputs();
  renderPresets();
  apply();
});

function normalize(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}

function matches(it) {
  const f = filters;
  const key = keyOf(it);
  if (f.service === 'ours') { if (!it.services.length) return false; }
  else if (f.service === 'other') { if (it.services.length) return false; }
  else if (f.service !== 'all' && !it.services.includes(f.service)) return false;
  if (f.type !== 'all' && it.type !== f.type) return false;
  if (f.genres.length) {
    const g = it.genres || [];
    if (f.genreAll ? !f.genres.every((x) => g.includes(x)) : !f.genres.some((x) => g.includes(x))) return false;
  }
  if (f.yearFrom || f.yearTo) {
    if (!it.year) return false;
    if (it.year < (Number(f.yearFrom) || 0) || it.year > (Number(f.yearTo) || 9999)) return false;
  }
  const minScore = Number(f.score) || 0;
  if (minScore && (it.imdb ?? 0) < minScore) return false;
  const maxRun = Number(f.runtime) || 0;
  if (maxRun && (!it.runtime || it.runtime > maxRun)) return false;

  const e = lists.get(key);
  const st = e?.status;
  switch (f.list) {
    case 'all': if (st === 'nointerest') return false; break;
    case 'unseen': if (st === 'seen' || st === 'nointerest') return false; break;
    case 'towatch': if (!isToWatch(e)) return false; break;
    case 'family': if (!isToWatch(e) && !family.has(key)) return false; break;
    case 'want': if (st !== 'want') return false; break;
    case 'rewatch': if (!e?.rewatch) return false; break;
    case 'seen': if (st !== 'seen') return false; break;
    case 'nointerest': if (st !== 'nointerest') return false; break;
    default: break; // everything
  }
  if (f.member) {
    if (f.member === user?.id ? !isToWatch(e) : !family.get(key)?.users.has(f.member)) return false;
  }
  const r = e?.rating || 0;
  if (f.mine === 'rated' && !r) return false;
  if (f.mine === 'unrated' && r) return false;
  if (['3', '4', '5'].includes(f.mine) && r < Number(f.mine)) return false;

  const personal = PERSONAL_LISTS.includes(f.list) || f.mine || f.member;
  const minVotes = Number(f.votes) || 0;
  if (!personal && minVotes && (it.votes ?? 0) < minVotes) return false;

  const q = normalize(f.q.trim());
  if (q && !titleHit(it, q) && !castHits(it, q).length) return false;
  return true;
}

// Zoektekst per titel één keer klaarzetten (snel bij typen in een catalogus van 9.000+ titels).
function searchKeys(it) {
  if (!it._sk) {
    Object.defineProperty(it, '_sk', { enumerable: false, value: {
      title: normalize(it.title), local: normalize(it.localTitle),
      cast: (Array.isArray(it.cast) ? it.cast : []).map((n) => [n, normalize(n)]),
    } });
  }
  return it._sk;
}
const titleHit = (it, q) => { const k = searchKeys(it); return k.title.includes(q) || k.local.includes(q); };
// Namen van acteurs die bij de zoekterm passen.
const castHits = (it, q) => searchKeys(it).cast.filter(([, n]) => n.includes(q)).map(([n]) => n);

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
// Wie (behalve ikzelf) wil dit zien?
function familyUsers(it) {
  return [...(family.get(keyOf(it))?.users ?? [])];
}
function chip(act, on, label, title, extra = '') {
  return `<button class="chip ${on ? 'on' : ''} ${extra}" data-act="${act}" title="${title}">${label}</button>`;
}
// Lijstknoppen: altijd hetzelfde icoontje per actie; de kleur toont of het aan staat.
function cardActions(it) {
  const e = entryOf(it);
  return chip('want', e.status === 'want', `${icon('bookmark')}${e.status === 'want' ? 'Op lijst' : 'Zien'}`, 'Wil ik zien') +
    chip('seen', e.status === 'seen', `${icon('check')}Gezien`, 'Gezien', 'seen') +
    (e.status === 'seen' ? chip('rewatch', e.rewatch, icon('refresh'), 'Opnieuw zien', 'rewatch icon-only') : '') +
    chip('nointerest', e.status === 'nointerest', icon('eye-off'), 'Geen interesse', 'nointerest icon-only');
}
function detailActions(it) {
  const e = entryOf(it);
  return chip('want', e.status === 'want', `${icon('bookmark')}${e.status === 'want' ? 'Op mijn lijst' : 'Wil ik zien'}`, 'Wil ik zien') +
    chip('seen', e.status === 'seen', `${icon('check')}Gezien`, 'Gezien', 'seen') +
    chip('rewatch', e.rewatch, `${icon('refresh')}Opnieuw zien`, 'Al gezien, maar wil ik opnieuw zien', 'rewatch') +
    chip('nointerest', e.status === 'nointerest', `${icon('eye-off')}Geen interesse`, 'Geen interesse', 'nointerest');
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
  const q = normalize(filters.q.trim());
  const viaCast = q && !titleHit(it, q) ? castHits(it, q) : [];
  const castLine = viaCast.length ? `<p class="cast-hit">${icon('user', 'y')} Met ${esc(viaCast.slice(0, 2).join(', '))}</p>` : '';
  const fam = familyUsers(it);
  const famHtml = fam.length
    ? `<span class="fam" title="Ook op de lijst van ${esc(fam.map(nameOf).join(', '))}">${fam.slice(0, 3).map((u) => avatarHtml(u, 'xs')).join('')}${fam.length > 3 ? `<span class="more">+${fam.length - 3}</span>` : ''}</span>`
    : '';
  return `<article class="card ${e.status === 'seen' ? 'is-seen' : ''} ${e.status === 'nointerest' ? 'is-out' : ''}" data-key="${keyOf(it)}">
    <button class="poster" data-act="open" aria-label="Details ${esc(it.title)}">${poster}
      <span class="score" title="${fmtVotes(it.votes)} stemmen">★ ${fmtScore(it.imdb)}</span>
      <span class="svcs">${badges(it)}</span>
      ${e.rating ? `<span class="mine" title="Mijn score">${starText(e.rating)}</span>` : ''}
      ${famHtml}
    </button>
    <div class="info">
      <h3 data-act="open">${esc(it.title)}</h3>${local}
      <p class="meta">${meta}</p>${castLine}${elsewhere}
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
  } else if (ext.state === 'done') {
    $('#ext-grid').innerHTML = ext.items.map(cardHtml).join('');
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
    $('#ext-status').textContent = 'Zoeken in alle films lukt nu niet. Gebruik intussen de link “Zoek op IMDb”.';
    return;
  }
  ext.items = res.data.items.map((raw) => cleanMeta(raw)).filter(Boolean).map((it) => {
    const key = keyOf(it);
    if (byKey.has(key)) return byKey.get(key); // staat toch op Netflix/Prime
    const r = it.imdbId ? ratings[it.imdbId.slice(2)] : null;
    return { ...it, services: [], imdb: r ? r[0] : null, votes: r ? r[1] : 0 };
  });
  ext.byKey = new Map(ext.items.map((it) => [keyOf(it), it]));
  ext.state = 'done';
  const person = typeof res.data.person === 'string' ? res.data.person.slice(0, 100) : '';
  $('#ext-status').textContent = !ext.items.length
    ? 'Niets gevonden. Probeer de originele titel of zoek op IMDb.'
    : person
      ? `Films en series met ${person}, ook buiten Netflix en Prime. Bewaar een titel met “+ Zien” om ze in je lijst te zetten.`
      : 'Bewaar een titel met “+ Zien” om ze in je lijst te zetten.';
  $('#ext-grid').innerHTML = ext.items.map(cardHtml).join('');
}

// ---------- delen ----------
const appLink = (it) => `${location.origin}${location.pathname}?t=${encodeURIComponent(keyOf(it))}`;
function infoLink(it) {
  return it.imdbId ? `https://www.imdb.com/title/${it.imdbId}/` : `https://www.themoviedb.org/${it.type}/${it.id}`;
}
function whereText(it) {
  if (it.services.length) return 'Op ' + it.services.map((s) => (s === 'netflix' ? 'Netflix' : 'Prime Video')).join(' en ');
  return it.providers?.length ? `Op ${it.providers.join(', ')}` : '';
}
function shareText(it) {
  const head = `🎬 ${it.title}${it.localTitle && it.localTitle !== it.title ? ` (${it.localTitle})` : ''}${it.year ? ` – ${it.year}` : ''}`;
  const line2 = [`⭐ IMDb ${fmtScore(it.imdb)}`, whereText(it)].filter(Boolean).join(' · ');
  return `${head}\n${line2}`;
}
function shareBody(it) {
  return `${shareText(it)}\n${infoLink(it)}\n\nIn Streaming Search: ${appLink(it)}`;
}
function shareHtml(it) {
  const body = encodeURIComponent(shareBody(it));
  const subject = encodeURIComponent(`Tip: ${it.localTitle || it.title}${it.year ? ` (${it.year})` : ''}`);
  return `<span class="muted">Delen:</span>
    ${navigator.share ? `<button class="chip" data-share="native">${icon('share', 'y')}Delen…</button>` : ''}
    <a class="chip" href="https://wa.me/?text=${body}" target="_blank" rel="noopener">${icon('brand-whatsapp', 'y')}WhatsApp</a>
    <a class="chip" href="mailto:?subject=${subject}&body=${body}">${icon('mail', 'y')}E-mail</a>
    <button class="chip" data-share="copy">${icon('link', 'y')}Kopiëren</button>`;
}
async function doShare(kind, it) {
  if (kind === 'native') {
    try { await navigator.share({ title: it.title, text: `${shareText(it)}\n${infoLink(it)}`, url: appLink(it) }); }
    catch { /* geannuleerd */ }
  } else if (kind === 'copy') {
    try {
      await navigator.clipboard.writeText(shareBody(it));
      flash('Gekopieerd. Plak het in een chat of bericht.');
    } catch {
      prompt('Kopieer deze tekst:', shareBody(it));
    }
  }
}
function openSharedTitle() {
  if (sharedHandled || !sharedKey || !catalog.length) return;
  const it = getItem(sharedKey);
  if (!it && !listsLoadedAt) return; // wacht nog op de lijsten
  sharedHandled = true;
  history.replaceState(null, '', location.pathname);
  if (it) openDetail(it);
  else flash('Deze titel staat niet (meer) in de catalogus.');
}

// ---------- meldingen ----------
// Tabel notifications (update-4.sql). Zolang die er niet is, blijft het belletje verborgen.
let notes = [];
let notesLoadedAt = 0;
let popTimer;
const POPPED_KEY = 'ss-notif-popped';
const notifDlg = $('#notif-dlg');
notifDlg.querySelector('[data-close]').innerHTML = icon('x', 'y');
const TEST_TEXT = 'Zo ziet een melding eruit. Wordt een titel uit je te-bekijken-lijst beschikbaar, dan verschijnt hij hier. Je kunt deze melding verwijderen.';

async function loadNotifications() {
  if (!user) return;
  notesLoadedAt = Date.now();
  const { data, error } = await sb.from('notifications')
    .select('id, kind, media_type, tmdb_id, title, year, where_text, created_at, read_at')
    .order('created_at', { ascending: false }).limit(100);
  if (error) { $('#bell-wrap').hidden = true; return; }
  notes = data || [];
  $('#bell-wrap').hidden = false;
  renderBell();
  if (notifDlg.open) renderNotes(); else popNew();
}
async function addTestNotification() {
  const { error } = await sb.from('notifications').insert({ kind: 'test', title: 'Testmelding', where_text: TEST_TEXT });
  if (error) { console.warn(error); return; }
  loadNotifications();
}
function renderBell() {
  const n = notes.filter((x) => !x.read_at).length;
  const b = $('#bell-count');
  b.textContent = n > 9 ? '9+' : String(n);
  b.hidden = n === 0;
  $('#bell-btn').setAttribute('aria-label', n ? `Meldingen (${n} nieuw)` : 'Meldingen');
}
function noteHead(n) {
  return n.kind === 'test' ? 'Testmelding' : `Nu beschikbaar: ${esc(n.title)}`;
}
function popNew() {
  let popped;
  try { popped = new Set(JSON.parse(localStorage.getItem(POPPED_KEY) || '[]')); } catch { popped = new Set(); }
  const fresh = notes.filter((n) => !n.read_at && !popped.has(n.id));
  if (!fresh.length) return;
  fresh.forEach((n) => popped.add(n.id));
  try { localStorage.setItem(POPPED_KEY, JSON.stringify([...popped].slice(-300))); } catch { /* privémodus */ }
  const one = fresh.length === 1 ? fresh[0] : null;
  const pop = $('#notif-pop');
  pop.innerHTML = `${icon('bell', 'y')}
    <div class="np-text"><strong>${one ? noteHead(one) : `${fresh.length} nieuwe meldingen`}</strong>
      ${one?.where_text ? `<span>${one.kind === 'available' ? 'Te zien op: ' : ''}${esc(one.where_text)}</span>` : ''}</div>
    <button type="button" class="chip" data-pop-open>Bekijken</button>
    <button type="button" class="np-close" data-pop-close aria-label="Sluiten">${icon('x', 'y')}</button>`;
  pop.hidden = false;
  clearTimeout(popTimer);
  popTimer = setTimeout(() => { pop.hidden = true; }, 15000);
}
$('#notif-pop').addEventListener('click', (e) => {
  if (e.target.closest('[data-pop-open]')) openNotes();
  else if (e.target.closest('[data-pop-close]')) $('#notif-pop').hidden = true;
});
function fmtWhen(ts) {
  const d = new Date(ts);
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(new Date()) - day(d)) / 864e5);
  if (diff === 0) return `vandaag om ${d.toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit' })}`;
  if (diff === 1) return 'gisteren';
  return d.toLocaleDateString('nl-BE', { day: 'numeric', month: 'long', year: diff > 300 ? 'numeric' : undefined });
}
function renderNotes() {
  const off = profiles.get(user.id)?.notify_enabled === false;
  $('#notif-list').innerHTML = notes.length ? notes.map((n) => `
    <li class="notif ${n.read_at ? '' : 'unread'}" data-id="${esc(n.id)}">
      <div class="nt-main">
        ${n.media_type
          ? `<button type="button" class="nt-title" data-open>${esc(n.title)}${n.year ? ` <span class="muted">(${esc(n.year)})</span>` : ''}</button>`
          : `<strong class="nt-title">${esc(n.title)}</strong>`}
        ${n.where_text ? `<p>${n.kind === 'available' ? 'Nu te zien op: ' : ''}${esc(n.where_text)}</p>` : ''}
        <p class="muted small">${fmtWhen(n.created_at)}</p>
      </div>
      <button type="button" class="nt-del" data-del aria-label="Melding verwijderen">${icon('trash', 'y')}</button>
    </li>`).join('')
    : `<li class="notif-empty muted">Geen meldingen.${off ? ' Meldingen staan uit; zet ze aan via Mijn profiel.' : ''}</li>`;
  $('#notif-clear').hidden = !notes.length;
}
async function openNotes() {
  $('#notif-pop').hidden = true;
  renderNotes();
  if (!notifDlg.open) notifDlg.showModal();
  const unread = notes.filter((n) => !n.read_at).map((n) => n.id);
  if (!unread.length) return;
  const now = new Date().toISOString();
  const { error } = await sb.from('notifications').update({ read_at: now }).in('id', unread);
  if (error) { console.warn(error); return; }
  notes.forEach((n) => { if (!n.read_at) n.read_at = now; }); // markering in de lijst blijft tot het venster sluit
  renderBell();
}
$('#bell-btn').addEventListener('click', openNotes);
notifDlg.addEventListener('close', () => { if (!$('#bell-wrap').hidden) renderNotes(); });
notifDlg.addEventListener('click', async (e) => {
  if (e.target === notifDlg || e.target.closest('[data-close]')) { notifDlg.close(); return; }
  const li = e.target.closest('.notif');
  if (!li) return;
  const n = notes.find((x) => x.id === li.dataset.id);
  if (!n) return;
  if (e.target.closest('[data-del]')) {
    const { error } = await sb.from('notifications').delete().eq('id', n.id);
    if (error) { flash('Verwijderen niet gelukt.'); return; }
    notes = notes.filter((x) => x.id !== n.id);
    renderNotes(); renderBell();
  } else if (e.target.closest('[data-open]')) {
    const it = getItem(`${n.media_type}:${n.tmdb_id}`);
    if (!it) { flash('Deze titel staat niet meer in de catalogus of in je lijst.'); return; }
    notifDlg.close();
    openDetail(it);
  }
});
$('#notif-clear').addEventListener('click', async () => {
  if (!notes.length || !confirm('Alle meldingen verwijderen?')) return;
  const ids = notes.map((n) => n.id);
  const { error } = await sb.from('notifications').delete().in('id', ids);
  if (error) { flash('Verwijderen niet gelukt.'); return; }
  notes = [];
  renderNotes(); renderBell();
});

// ---------- detailvenster ----------
const dlg = $('#detail');
let detailItem = null;
function familyLine(it) {
  const users = familyUsers(it);
  if (isToWatch(lists.get(keyOf(it)))) users.unshift(user.id);
  if (!users.length) return '';
  return `<p class="famline"><span class="muted">Op de lijst van:</span> ${users.map((u) =>
    `<span class="who">${avatarHtml(u, 'xs')} ${esc(u === user.id ? 'ik' : nameOf(u))}</span>`).join('')}</p>`;
}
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
  return `<button type="button" class="close" aria-label="Sluiten">${icon('x', 'y')}</button>
  <div class="dscroll"><form method="dialog" class="detail ${it.poster ? '' : 'noimg'}">
    ${it.poster ? `<img class="dposter" src="${IMG}w500${it.poster}" alt="">` : ''}
    <div class="dbody">
      <h2>${esc(it.title)}</h2>
      ${it.localTitle && it.localTitle !== it.title ? `<p class="local">${esc(it.localTitle)}</p>` : ''}
      <p class="meta">${meta}</p>
      <p class="dscore"><strong>★ ${fmtScore(it.imdb)}</strong> IMDb <span class="muted">(${fmtVotes(it.votes)} stemmen)</span> ${badges(it)}</p>
      ${where}
      <p class="genres">${(it.genres || []).map((g) => `<span>${esc(g)}</span>`).join('')}</p>
      ${it.cast?.length ? `<p class="cast"><span class="muted">Met:</span> ${it.cast.map((n) => `<button type="button" class="cast-link" data-actor="${esc(n)}" title="Zoek alles met ${esc(n)}">${esc(n)}</button>`).join('')}</p>` : ''}
      <p class="overview">${esc(it.overview) || '<span class="muted">Geen beschrijving beschikbaar.</span>'}</p>
      <div data-detail-family>${familyLine(it)}</div>
      <div class="myscore"><span class="muted">Mijn score:</span> <span class="stars" data-detail-stars>${starsInput(it)}</span></div>
      <div class="actions big" data-detail-actions>${detailActions(it)}</div>
      <div class="share">${shareHtml(it)}</div>
      <p class="links">${links}</p>
    </div>
  </form></div>`;
}
// Klik op een acteur in het detailvenster: zoek op die naam.
function searchActor(name) {
  filters.q = String(name || '').slice(0, 100);
  $('#q').value = filters.q;
  syncClear();
  saveFilters();
  dlg.close();
  apply();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
function openDetail(it) {
  detailItem = it;
  dlg.innerHTML = detailHtml(it);
  if (!dlg.open) dlg.showModal();
}
function refreshDetail(it) {
  if (dlg.open && detailItem && keyOf(detailItem) === keyOf(it)) {
    dlg.querySelector('[data-detail-actions]').innerHTML = detailActions(it);
    dlg.querySelector('[data-detail-stars]').innerHTML = starsInput(it);
    dlg.querySelector('[data-detail-family]').innerHTML = familyLine(it);
  }
}
dlg.addEventListener('click', (e) => {
  if (e.target === dlg || e.target.closest('.close')) { dlg.close(); return; }
  const actor = e.target.closest('[data-actor]');
  if (actor) { e.preventDefault(); searchActor(actor.dataset.actor); return; }
  const share = e.target.closest('[data-share]');
  if (share && detailItem) { e.preventDefault(); doShare(share.dataset.share, detailItem); return; }
  const btn = e.target.closest('[data-act]');
  if (btn && detailItem) { e.preventDefault(); handleAction(btn.dataset.act, detailItem, btn); }
});

// Filters standaard dichtklappen op kleine schermen
if (window.matchMedia('(max-width: 700px)').matches) $('#filters').open = false;

init();
