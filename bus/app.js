import { keepUnreadable } from '../shared/store.js';
import { holdReady } from '../shared/pwa.js';
import {
  STOPS_URL, parseStops, searchStops, nearestStops, distanceText, parseArrivals, arrivalsUrl,
} from '../src/bus.js';
import { $, esc, toast } from '../shared/ui.js';

// Three tabs at the bottom: My stops, Nearby and Search. My stops fold open in place (one at a
// time); each shows its favourite buses even when folded, or else its soonest bus. A stop from
// Nearby or Search opens its own screen (#stop=83139), where Back and the phone's back gesture
// return to the list. On any stop, ☆ next to a bus makes it a favourite (saving the stop).

const STORAGE_KEY = 'bus-v1';
const STOPS_KEY = 'bus-stops'; // the stop list, kept for a week (and for offline)
const REFRESH_MS = 30000;
const WEEK = 7 * 864e5;
const LISTS = ['saved', 'nearby', 'search'];

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (s && Array.isArray(s.saved)) {
      s.saved = s.saved.map((x) => ({ code: x.code, favs: Array.isArray(x.favs) ? x.favs : [] }));
      return { server: '', open: null, ...s };
    }
  } catch { /* storage unavailable or corrupt: start fresh */ }
  return { saved: [], server: '', open: null };
}

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    toast('Could not save — your browser is blocking storage.');
  }
}

keepUnreadable(STORAGE_KEY, (s) => Array.isArray(s.saved));
const state = load();

let stops = [];
let byCode = new Map();
let view = 'saved';
let stopCode = null; // on the stop screen
let lastList = 'saved'; // the list the stop was opened from
let openedInApp = false; // so Back can go back rather than leave
let nearby = null; // { list, at }
const arrivals = new Map(); // code → { services, at, error, loading }

// ---- Data ------------------------------------------------------------------------------------

function useStops(data) {
  stops = parseStops(data);
  byCode = new Map(stops.map((s) => [s.code, s]));
}

async function loadStops() {
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem(STOPS_KEY)); } catch { /* fetch it */ }
  if (cached?.data) useStops(cached.data);
  if (cached?.data && Date.now() - cached.fetchedAt < WEEK) return;
  try {
    const res = await fetch(STOPS_URL);
    if (!res.ok) throw new Error(res.status);
    const data = await res.json();
    useStops(data);
    try { localStorage.setItem(STOPS_KEY, JSON.stringify({ fetchedAt: Date.now(), data })); } catch { /* fetched again next time */ }
  } catch {
    if (!stops.length) toast('Couldn’t load the list of bus stops. Check your connection.');
  }
}

const stopName = (code) => byCode.get(code)?.name || `Stop ${code}`;
const savedStop = (code) => state.saved.find((s) => s.code === code);
const isSaved = (code) => !!savedStop(code);
const favsAt = (code) => savedStop(code)?.favs || [];
const isFav = (code, no) => favsAt(code).includes(no);

// Stars a bus at a stop (saving the stop if needed), or un-stars it.
function toggleFav(code, no) {
  let entry = savedStop(code);
  if (!entry) { entry = { code, favs: [] }; state.saved.push(entry); toast(`Saved ${stopName(code)} to My stops`); }
  entry.favs = entry.favs.includes(no) ? entry.favs.filter((n) => n !== no) : [...entry.favs, no];
  save();
}

// Favourites first (in the order you starred them), then the rest by number.
function orderServices(code, services) {
  const favs = favsAt(code);
  return [...services.filter((sv) => favs.includes(sv.no)).sort((a, b) => favs.indexOf(a.no) - favs.indexOf(b.no)),
    ...services.filter((sv) => !favs.includes(sv.no))];
}
const minsTo = (b) => Math.max(0, Math.floor((b.at - Date.now()) / 60000));

async function fetchArrivals(code) {
  const entry = arrivals.get(code) || {};
  if (entry.loading) return;
  arrivals.set(code, { ...entry, loading: true });
  try {
    const res = await fetch(arrivalsUrl(code, state.server), { cache: 'no-store' });
    const data = await res.json().catch(() => null);
    arrivals.set(code, { services: parseArrivals(data), at: Date.now(), error: null });
  } catch (e) {
    arrivals.set(code, { ...entry, loading: false, error: e.message || 'failed' });
  }
  updateFor(code);
}

// Only what's on screen is fetched and refreshed.
function visibleCodes() {
  if (view === 'stop') return stopCode ? [stopCode] : [];
  if (view === 'saved') return state.saved.map((s) => s.code);
  if (view === 'nearby') return (nearby?.list || []).map((s) => s.code);
  return [];
}
const refreshVisible = () => visibleCodes().forEach(fetchArrivals);

// ---- Lists ----------------------------------------------------------------------------------

// The soonest bus at a stop, for list rows: "2 · Now", "10 · 3 min".
function soonest(code) {
  const a = arrivals.get(code);
  if (!a?.services) return a?.error ? '<span class="bs-soon bs-dim">–</span>' : '<span class="bs-soon bs-dim">…</span>';
  const first = a.services.filter((s) => s.buses[0]).sort((x, y) => x.buses[0].at - y.buses[0].at)[0];
  if (!first) return '<span class="bs-soon bs-dim">No buses</span>';
  const m = minsTo(first.buses[0]);
  return `<span class="bs-soon"><b>${esc(first.no)}</b>${m ? `${m} min` : 'Now'}</span>`;
}

function stopRow(s, { arrivals: withTimes = true } = {}) {
  const meta = [s.road, s.code, s.metres != null ? distanceText(s.metres) : ''].filter(Boolean).join(' · ');
  return `<li><a class="bs-row" href="#stop=${esc(s.code)}" data-code="${esc(s.code)}">
    <span class="bs-name"><b>${esc(s.name)}</b><small>${esc(meta)}</small></span>
    ${withTimes ? soonest(s.code) : (isSaved(s.code) ? '<span class="bs-soon bs-saved">★</span>' : '')}
    <span class="bs-chev" aria-hidden="true"></span></a></li>`;
}

// A favourite bus on a folded stop: number, where it's going, next bus large, the two after small.
function favLine(code, no) {
  const sv = arrivals.get(code)?.services?.find((x) => x.no === no);
  const [next, ...later] = sv?.buses || [];
  const dest = sv?.buses.find((b) => b.dest)?.dest;
  const m = next ? minsTo(next) : null;
  return `<span class="bs-fav">
    <span class="bs-fav-no">${esc(no)}</span>
    <span class="bs-fav-dest">${dest ? esc(stopName(dest)) : ''}</span>
    <span class="bs-fav-eta${next && !next.live ? ' bs-dim' : ''}">${!arrivals.get(code)?.services ? '<span class="bs-dim">…</span>' : next ? (m ? `<b>${m}</b> min` : '<b class="bs-now">Now</b>') : '<span class="bs-dim">Not running</span>'}${later.length ? `<small>, ${later.map(minsTo).join(', ')}</small>` : ''}</span>
  </span>`;
}

function savedItem(code) {
  const s = byCode.get(code) || { code, name: `Stop ${code}`, road: '' };
  const open = state.open === code;
  const favs = favsAt(code);
  const meta = [s.road, code].filter(Boolean).join(' · ');
  const head = `<button type="button" class="bs-row bs-acc-head" data-toggle="${esc(code)}" aria-expanded="${open}">
      <span class="bs-acc-top"><span class="bs-name"><b>${esc(s.name)}</b><small>${esc(meta)}</small></span>
        ${!open && !favs.length ? soonest(code) : ''}<span class="bs-chev" aria-hidden="true"></span></span>
      ${!open && favs.length ? `<span class="bs-favs">${favs.map((no) => favLine(code, no)).join('')}</span>` : ''}
    </button>`;
  return `<li class="bs-acc${open ? ' open' : ''}" data-code="${esc(code)}">${head}${open ? `<div class="bs-acc-body">${stopBody(code)}
    <div class="bs-acc-foot"><button type="button" class="bs-link" data-unsave="${esc(code)}">Remove stop</button></div></div>` : ''}</li>`;
}

function renderSaved() {
  $('saved-list').innerHTML = state.saved.map(({ code }) => savedItem(code)).join('');
  $('saved-list').hidden = !state.saved.length;
  $('saved-empty').hidden = state.saved.length > 0;
}

function renderSavedItem(code) {
  const el = document.querySelector(`#saved-list .bs-acc[data-code="${CSS.escape(code)}"]`);
  if (el) el.outerHTML = savedItem(code);
}

function toggleOpen(code) {
  state.open = state.open === code ? null : code;
  save();
  renderSaved();
  if (state.open) {
    fetchArrivals(code);
    const el = document.querySelector(`#saved-list .bs-acc[data-code="${CSS.escape(code)}"]`);
    el?.classList.add('appear');
    requestAnimationFrame(() => el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  }
}

function renderNearby() {
  $('nearby-list').innerHTML = (nearby?.list || []).map((s) => stopRow(s)).join('');
  $('nearby-list').hidden = !nearby?.list?.length;
}

function findNearby() {
  if (!navigator.geolocation) { $('nearby-note').textContent = 'This browser can’t find your location. Try Search.'; return; }
  $('nearby-note').textContent = nearby ? '' : 'Finding stops near you…';
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      nearby = { at: Date.now(), list: nearestStops(stops, { lat: pos.coords.latitude, lng: pos.coords.longitude }, 10) };
      $('nearby-note').textContent = nearby.list.length ? '' : 'No bus stops within 1.5 km.';
      renderNearby();
      if (view === 'nearby') refreshVisible();
    },
    (err) => {
      $('nearby-note').textContent = err.code === 1 ? 'Location is off for this site. Allow it in your browser settings, or use Search.' : 'Couldn’t find your location. Try again, or use Search.';
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 },
  );
}

function renderSearch() {
  const q = $('q').value;
  const list = q.trim() ? searchStops(stops, q, 30) : [];
  $('search-note').textContent = !q.trim() ? '' : !stops.length ? 'Loading bus stops…' : list.length ? '' : 'No stops match.';
  $('search-list').innerHTML = list.map((s) => stopRow(s, { arrivals: false })).join('');
  $('search-list').hidden = !list.length;
}

// ---- A stop's screen ---------------------------------------------------------------------------

function serviceRow(code, sv) {
  const fav = isFav(code, sv.no);
  const [next, ...later] = sv.buses;
  const dest = sv.buses.find((b) => b.dest)?.dest;
  const m = next ? minsTo(next) : null;
  const laterText = later.map((b) => `<span class="${b.live ? '' : 'bs-dim'}">${minsTo(b)}</span>`).join(', ');
  return `<li class="bs-svc${fav ? ' bs-is-fav' : ''}">
    <button type="button" class="bs-star" data-fav="${esc(sv.no)}" data-stop="${esc(code)}" aria-pressed="${fav}" aria-label="${fav ? `Unfavourite ${esc(sv.no)}` : `Favourite ${esc(sv.no)}`}">${fav ? '★' : '☆'}</button>
    <span class="bs-svc-no">${esc(sv.no)}</span>
    <span class="bs-svc-dest">${dest ? esc(stopName(dest)) : ''}${next?.load === 'LSD' ? ' <em class="bs-full">Full</em>' : ''}</span>
    <span class="bs-svc-eta${next && !next.live ? ' bs-dim' : ''}">${next ? (m ? `<b>${m}</b><small>min</small>` : '<b class="bs-now">Now</b>') : '<span class="bs-dim">–</span>'}</span>
    <span class="bs-svc-later">${laterText ? `then ${laterText}` : ''}</span>
  </li>`;
}

function stopBody(code) {
  const a = arrivals.get(code);
  let body;
  if (!a || (a.loading && !a.services)) body = '<p class="bs-note">Getting times…</p>';
  else if (a.error && !a.services) {
    body = `<p class="bs-note">Couldn’t get arrival times. ${state.server ? 'Check your server under My stops › Data source.' : 'The free public service may be down; see My stops › Data source.'}</p>`;
  } else if (!a.services.length) body = '<p class="bs-note">No buses due. Services may have ended for the night.</p>';
  else body = `<ul class="bs-svcs">${orderServices(code, a.services).map((sv) => serviceRow(code, sv)).join('')}</ul>`;
  const ago = a?.at ? Math.round((Date.now() - a.at) / 1000) : null;
  const status = a?.error && a.services ? 'Couldn’t refresh' : ago != null ? `Updated ${ago < 10 ? 'just now' : ago < 60 ? `${ago}s ago` : `${Math.floor(ago / 60)} min ago`} · refreshes every 30 s` : '';
  return `${body}${status ? `<p class="bs-updated">${status}</p>` : ''}`;
}

function renderStop() {
  $('stop-body').innerHTML = `<div class="bs-list bs-stop-card">${stopBody(stopCode)}</div>`;
}

function renderSaveButton() {
  const saved = isSaved(stopCode);
  $('save').textContent = saved ? '★' : '☆';
  $('save').setAttribute('aria-pressed', String(saved));
  $('save').setAttribute('aria-label', saved ? 'Remove from my stops' : 'Save to my stops');
}

// After new arrivals: redraw whatever shows that stop.
function updateFor(code) {
  if (view === 'stop' && code === stopCode) renderStop();
  if (view === 'saved') renderSavedItem(code);
  if (view === 'nearby') {
    document.querySelectorAll(`.bs-row[data-code="${CSS.escape(code)}"] .bs-soon`).forEach((el) => { el.outerHTML = soonest(code); });
  }
}

// ---- Screens -------------------------------------------------------------------------------------

const TITLES = { saved: 'My stops', nearby: 'Nearby', search: 'Search' };

function route() {
  const h = location.hash.slice(1);
  const m = h.match(/^stop=(\d{5})$/);
  if (m) { view = 'stop'; stopCode = m[1]; } else { view = LISTS.includes(h) ? h : 'saved'; stopCode = null; lastList = view; }
  for (const v of [...LISTS, 'stop']) $(`view-${v}`).hidden = v !== view;
  document.querySelectorAll('#tabs a').forEach((a) => a.setAttribute('aria-current', String(a.dataset.view === (view === 'stop' ? lastList : view))));
  const s = stopCode && byCode.get(stopCode);
  $('title').textContent = view === 'stop' ? (s?.name || `Stop ${stopCode}`) : TITLES[view];
  $('subtitle').hidden = view !== 'stop';
  $('subtitle').textContent = view === 'stop' ? [s?.road, stopCode].filter(Boolean).join(' · ') : '';
  $('save').hidden = view !== 'stop';
  const back = $('back');
  back.href = view === 'stop' ? `#${lastList}` : '../';
  back.setAttribute('aria-label', view === 'stop' ? `Back to ${TITLES[lastList]}` : 'Back to apps');
  document.title = view === 'stop' ? `${s?.name || stopCode} · Bus` : 'Bus';
  if (view === 'saved') renderSaved();
  if (view === 'nearby') { renderNearby(); if (!nearby || Date.now() - nearby.at > 120000) findNearby(); }
  if (view === 'search') { renderSearch(); setTimeout(() => $('q').focus(), 50); }
  if (view === 'stop') { renderSaveButton(); renderStop(); }
  window.scrollTo(0, 0);
  refreshVisible();
}

// Tabs swap lists in place (no history steps); opening a stop is a step Back returns from.
$('tabs').addEventListener('click', (e) => {
  const a = e.target.closest('a[data-view]');
  if (!a) return;
  e.preventDefault();
  history.replaceState(null, '', `#${a.dataset.view}`);
  route();
});

document.addEventListener('click', (e) => {
  const star = e.target.closest('[data-fav]');
  if (star) {
    toggleFav(star.dataset.stop, star.dataset.fav);
    if (view === 'saved') renderSavedItem(star.dataset.stop);
    else { renderStop(); renderSaveButton(); }
    return;
  }
  const toggle = e.target.closest('[data-toggle]');
  if (toggle) { toggleOpen(toggle.dataset.toggle); return; }
  const unsave = e.target.closest('[data-unsave]');
  if (unsave) {
    const code = unsave.dataset.unsave;
    state.saved = state.saved.filter((x) => x.code !== code);
    if (state.open === code) state.open = null;
    save();
    renderSaved();
    toast(`Removed ${stopName(code)}`);
    return;
  }
  const row = e.target.closest('a.bs-row');
  if (row) { openedInApp = true; return; } // the link changes the hash; hashchange routes
  if (e.target.closest('#back') && view === 'stop') {
    e.preventDefault();
    if (openedInApp) history.back();
    else { history.replaceState(null, '', `#${lastList}`); route(); }
  }
});

$('save').addEventListener('click', () => {
  if (!stopCode) return;
  if (isSaved(stopCode)) {
    state.saved = state.saved.filter((s) => s.code !== stopCode);
    toast('Removed from My stops');
  } else {
    state.saved.push({ code: stopCode, favs: [] });
    toast('Saved to My stops');
  }
  save();
  renderSaveButton();
});

$('q').addEventListener('input', renderSearch);
$('q').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });

$('server').value = state.server;
$('server-test').addEventListener('click', async () => {
  const v = $('server').value.trim();
  const st = $('server-status');
  if (v && !/^https:\/\/[^\s/]+/.test(v)) { st.hidden = false; st.className = 'status bad'; st.textContent = 'Use the https:// address of your server.'; return; }
  state.server = v;
  save();
  st.hidden = false;
  st.className = 'status neutral';
  st.textContent = 'Testing…';
  try {
    const res = await fetch(arrivalsUrl('83139', state.server), { cache: 'no-store' });
    const services = parseArrivals(await res.json());
    st.className = 'status ok';
    st.textContent = `Working: ${services.length} services at a test stop.${v ? '' : ' (Using the public service.)'}`;
    arrivals.clear();
    refreshVisible();
  } catch (e) {
    st.className = 'status bad';
    st.textContent = `Not working: ${e.message || 'no answer'}.`;
  }
});

window.addEventListener('hashchange', route);

// Times count down every 15 seconds; what's on screen refreshes every 30 seconds.
setInterval(() => {
  if (document.hidden) return;
  visibleCodes().forEach(updateFor);
}, 15000);
setInterval(() => { if (!document.hidden) refreshVisible(); }, REFRESH_MS);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshVisible(); });

const ready = holdReady();
loadStops().finally(() => {
  route();
  ready();
});
