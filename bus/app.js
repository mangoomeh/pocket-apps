import { keepUnreadable } from '../shared/store.js';
import { holdReady } from '../shared/pwa.js';
import {
  STOPS_URL, SERVICES_URL, parseStops, searchStops, nearestStops, distanceText, parseArrivals, arrivalsUrl,
  parseServices, searchServices, routeFrom, isLoop,
} from '../src/bus.js';
import { $, esc, switchTab, toast } from '../shared/ui.js';

// The same layout as the other apps: the header, tabs (My stops, Nearby, Search) and cards.
// Every list works one way: tap a stop to fold it open in place, one at a time. ☆ next to a
// bus makes it a favourite at that stop (saving the stop); a folded saved stop shows its
// favourites with their times, or else its soonest bus.

const STORAGE_KEY = 'bus-v1';
const STOPS_KEY = 'bus-stops'; // the stop list, kept for a week (and for offline)
const SERVICES_KEY = 'bus-services'; // every service's route, kept the same way
const REFRESH_MS = 30000;
const WEEK = 7 * 864e5;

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
let services = []; // loaded when Search or a route is first opened
let tab = 'saved';
let nearby = null; // { list, at }
// The open stop in each list. My stops' is remembered between visits; the others aren't.
const openIn = { saved: state.open, nearby: null, search: null };
const setOpen = (list, code) => { openIn[list] = code; if (list === 'saved') { state.open = code; save(); } };
const arrivals = new Map(); // code → { services, at, error, loading }

// ---- Data ------------------------------------------------------------------------------------

function useStops(data) {
  stops = parseStops(data);
  byCode = new Map(stops.map((s) => [s.code, s]));
}

// Open data that rarely changes: the saved copy straight away, fetched again after a week.
async function loadWeekly(key, url, use) {
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem(key)); } catch { /* fetch it */ }
  if (cached?.data) use(cached.data);
  if (cached?.data && Date.now() - cached.fetchedAt < WEEK) return;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(res.status);
    const data = await res.json();
    use(data);
    try { localStorage.setItem(key, JSON.stringify({ fetchedAt: Date.now(), data })); } catch { /* fetched again next time */ }
  } catch (e) {
    if (!cached?.data) throw e;
  }
}

const loadStops = () => loadWeekly(STOPS_KEY, STOPS_URL, useStops)
  .catch(() => toast('Couldn’t load the list of bus stops. Check your connection.'));

let servicesLoading = null;
function loadServices() {
  servicesLoading ??= loadWeekly(SERVICES_KEY, SERVICES_URL, (d) => { services = parseServices(d); })
    .catch(() => { servicesLoading = null; }); // tried again next time
  return servicesLoading;
}

const stopName = (code) => byCode.get(code)?.name || `Stop ${code}`;
const savedStop = (code) => state.saved.find((s) => s.code === code);
const isSaved = (code) => !!savedStop(code);
const favsAt = (code) => savedStop(code)?.favs || [];
const isFav = (code, no) => favsAt(code).includes(no);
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
  redrawStop(code);
}

// Only what's on screen is fetched and refreshed: every saved stop, every nearby stop, and the
// open search result.
function visibleCodes() {
  if (tab === 'saved') return state.saved.map((s) => s.code);
  if (tab === 'nearby') return (nearby?.list || []).map((s) => s.code);
  return openIn.search && document.querySelector(`#search-list [data-code="${CSS.escape(openIn.search)}"]`) ? [openIn.search] : [];
}
const refreshVisible = () => visibleCodes().forEach(fetchArrivals);

// ---- Saving and favourites ------------------------------------------------------------------------

function saveStop(code) {
  if (!isSaved(code)) state.saved.push({ code, favs: [] });
  save();
}

function removeStop(code) {
  state.saved = state.saved.filter((s) => s.code !== code);
  save();
}

// Stars a bus at a stop (saving the stop if needed), or un-stars it.
function toggleFav(code, no) {
  if (!isSaved(code)) { saveStop(code); toast(`Saved ${stopName(code)} to My stops`); }
  const entry = savedStop(code);
  entry.favs = entry.favs.includes(no) ? entry.favs.filter((n) => n !== no) : [...entry.favs, no];
  save();
}

// Favourites first (in the order starred), then the rest by number.
function orderServices(code, services) {
  const favs = favsAt(code);
  return [...services.filter((sv) => favs.includes(sv.no)).sort((a, b) => favs.indexOf(a.no) - favs.indexOf(b.no)),
    ...services.filter((sv) => !favs.includes(sv.no))];
}

// ---- One stop, folded or open ---------------------------------------------------------------------

// The soonest bus, for a folded stop without favourites: "10 Now", "2 3 min".
function soonest(code) {
  const a = arrivals.get(code);
  if (!a) return '';
  if (!a.services) return a.error ? '<span class="bs-soon bs-dim">–</span>' : '<span class="bs-soon bs-dim">…</span>';
  const first = a.services.filter((s) => s.buses[0]).sort((x, y) => x.buses[0].at - y.buses[0].at)[0];
  if (!first) return '<span class="bs-soon bs-dim">No buses</span>';
  const m = minsTo(first.buses[0]);
  return `<span class="bs-soon"><b>${esc(first.no)}</b>${m ? `${m} min` : 'Now'}</span>`;
}

// A favourite on a folded stop: number, where it's going, next bus large, the two after small.
function favLine(code, no) {
  const a = arrivals.get(code);
  const sv = a?.services?.find((x) => x.no === no);
  const [next, ...later] = sv?.buses || [];
  const dest = sv?.buses.find((b) => b.dest)?.dest;
  const m = next ? minsTo(next) : null;
  const time = !a?.services ? '<span class="bs-dim">…</span>'
    : next ? (m ? `<b>${m}</b> min` : '<b class="bs-now">Now</b>') : '<span class="bs-dim">Not running</span>';
  return `<span class="bs-fav">
    <span class="bs-fav-no">${esc(no)}</span>
    <span class="bs-fav-dest">${dest ? esc(stopName(dest)) : ''}</span>
    <span class="bs-fav-eta${next && !next.live ? ' bs-dim' : ''}">${time}${later.length ? `<small>, ${later.map(minsTo).join(', ')}</small>` : ''}</span>
  </span>`;
}

function serviceRow(code, sv) {
  const fav = isFav(code, sv.no);
  const [next, ...later] = sv.buses;
  const dest = sv.buses.find((b) => b.dest)?.dest;
  const m = next ? minsTo(next) : null;
  const laterText = later.map((b) => `<span class="${b.live ? '' : 'bs-dim'}">${minsTo(b)}</span>`).join(', ');
  return `<li class="bs-svc${fav ? ' bs-is-fav' : ''}">
    <button type="button" class="bs-star" data-fav="${esc(sv.no)}" data-stop="${esc(code)}" aria-pressed="${fav}" aria-label="${fav ? 'Unfavourite' : 'Favourite'} bus ${esc(sv.no)}">${fav ? '★' : '☆'}</button>
    <button type="button" class="bs-go" data-route="${esc(sv.no)}" data-from="${esc(code)}" data-dest="${esc(dest || '')}" aria-label="Bus ${esc(sv.no)}${dest ? ` to ${esc(stopName(dest))}` : ''}, ${next ? (m ? `${m} min` : 'now') : 'no time'}. See its stops">
    <span class="bs-svc-no">${esc(sv.no)}</span>
    <span class="bs-svc-dest">${dest ? esc(stopName(dest)) : 'Route'}${next?.load === 'LSD' ? ' <em class="bs-full">Full</em>' : ''}</span>
    <span class="bs-svc-eta${next && !next.live ? ' bs-dim' : ''}">${next ? (m ? `<b>${m}</b><small>min</small>` : '<b class="bs-now">Now</b>') : '<span class="bs-dim">–</span>'}</span>
    <span class="bs-svc-later">${laterText ? `then ${laterText}` : ''}</span>
    </button>
  </li>`;
}

function stopBody(code) {
  const a = arrivals.get(code);
  let body;
  if (!a || (a.loading && !a.services)) body = '<p class="bs-msg">Getting times…</p>';
  else if (a.error && !a.services) {
    body = `<p class="bs-msg">Couldn’t get arrival times. ${state.server ? 'Check your server under My stops › Data source.' : 'The free public service may be down; see My stops › Data source.'}</p>`;
  } else if (!a.services.length) body = '<p class="bs-msg">No buses due. Services may have ended for the night.</p>';
  else body = `<ul class="bs-svcs">${orderServices(code, a.services).map((sv) => serviceRow(code, sv)).join('')}</ul>`;
  const ago = a?.at ? Math.round((Date.now() - a.at) / 1000) : null;
  const status = a?.error && a.services ? 'Couldn’t refresh' : ago != null ? `Updated ${ago < 10 ? 'just now' : ago < 60 ? `${ago}s ago` : `${Math.floor(ago / 60)} min ago`}` : '';
  const action = isSaved(code)
    ? `<button type="button" class="text-btn bs-remove" data-unsave="${esc(code)}">Remove stop</button>`
    : `<button type="button" class="text-btn" data-save="${esc(code)}">☆ Save stop</button>`;
  return `${body}<div class="bs-foot">${action}<span>${status}</span></div>`;
}

function stopItem(code, { metres, list = 'saved' } = {}) {
  const s = byCode.get(code) || { code, name: `Stop ${code}`, road: '' };
  const open = openIn[list] === code;
  const favs = favsAt(code);
  const meta = [s.road, code, metres != null ? distanceText(metres) : ''].filter(Boolean).join(' · ');
  const showFavs = !open && favs.length;
  return `<li class="bs-acc${open ? ' open' : ''}" data-code="${esc(code)}"${metres != null ? ` data-metres="${Math.round(metres)}"` : ''}>
    <button type="button" class="bs-head" data-toggle="${esc(code)}" aria-expanded="${open}">
      <span class="bs-head-top"><span class="bs-name"><b>${esc(s.name)}</b><small>${esc(meta)}</small></span>
        ${!open && !favs.length ? soonest(code) : ''}<span class="bs-chev" aria-hidden="true"></span></span>
      ${showFavs ? `<span class="bs-favs">${favs.map((no) => favLine(code, no)).join('')}</span>` : ''}
    </button>
    ${open ? `<div class="bs-body">${stopBody(code)}</div>` : ''}
  </li>`;
}

// Redraws a stop wherever it's listed (it can be in My stops and in Nearby at once).
function redrawStop(code) {
  document.querySelectorAll(`.bs-acc[data-code="${CSS.escape(code)}"]`).forEach((el) => {
    const metres = el.dataset.metres ? Number(el.dataset.metres) : undefined;
    const list = el.closest('[data-panel]')?.dataset.panel || 'saved';
    const wasNew = el.classList.contains('appear');
    const holder = document.createElement('ul');
    holder.innerHTML = stopItem(code, { metres, list });
    const fresh = holder.firstElementChild;
    if (wasNew) fresh.classList.add('appear');
    el.replaceWith(fresh);
  });
}

// Opens a stop and folds the rest; tapping the open stop folds it.
function toggleOpen(code) {
  setOpen(tab, openIn[tab] === code ? null : code);
  renderList(tab);
  if (openIn[tab]) {
    fetchArrivals(code);
    const el = document.querySelector(`[data-panel="${tab}"] .bs-acc[data-code="${CSS.escape(code)}"]`);
    el?.classList.add('appear');
    requestAnimationFrame(() => el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  }
}

// ---- Tabs ------------------------------------------------------------------------------------------

function renderHeader() {
  const n = state.saved.length;
  $('subline').textContent = n ? `${n} saved stop${n === 1 ? '' : 's'} · updates every 30 s` : 'Live times for the stops you use';
}

function renderList(which) {
  if (which === 'saved') {
    $('saved-list').innerHTML = state.saved.map(({ code }) => stopItem(code)).join('');
    $('saved-card').hidden = !state.saved.length;
    $('saved-empty').hidden = state.saved.length > 0;
  } else if (which === 'nearby') {
    $('nearby-list').innerHTML = (nearby?.list || []).map((s) => stopItem(s.code, { metres: s.metres, list: 'nearby' })).join('');
    $('nearby-card').hidden = !nearby?.list?.length;
  } else {
    const q = $('q').value.trim();
    const buses = searchServices(services, q);
    // One or two digits is a bus number; as a stop code it would match hundreds.
    const list = q && !/^\d{1,2}$/.test(q) ? searchStops(stops, q, 30) : [];
    $('search-note').textContent = !q ? 'Try a bus number like 10, a stop name, or the 5-digit code on the bus stop pole.'
      : !stops.length || (servicesLoading && !services.length) ? 'Loading…' : buses.length || list.length ? '' : 'No buses or stops match.';
    $('bus-list').innerHTML = buses.map((sv) => `<li><button type="button" class="bs-head bs-bus" data-route="${esc(sv.no)}">
      <span class="bs-svc-no">${esc(sv.no)}</span><span class="bs-bus-name">${esc(sv.name)}</span></button></li>`).join('');
    $('bus-results').hidden = !buses.length;
    $('search-list').innerHTML = list.map((s) => stopItem(s.code, { list: 'search' })).join('');
    $('stop-results').hidden = !list.length;
  }
  renderHeader();
}

function findNearby() {
  $('nearby-again-row').hidden = true;
  if (!navigator.geolocation) { $('nearby-note').textContent = 'This browser can’t find your location. Try Search.'; return; }
  $('nearby-note').textContent = 'Finding stops near you…';
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      nearby = { at: Date.now(), list: nearestStops(stops, { lat: pos.coords.latitude, lng: pos.coords.longitude }, 10) };
      $('nearby-note').textContent = nearby.list.length ? 'Stops within 1.5 km, nearest first.' : 'No bus stops within 1.5 km.';
      $('nearby-again-row').hidden = false;
      renderList('nearby');
      if (tab === 'nearby') refreshVisible();
    },
    (err) => {
      $('nearby-note').textContent = err.code === 1 ? 'Location is off for this site. Allow it in your browser settings, or use Search.' : 'Couldn’t find your location. Try again, or use Search.';
      $('nearby-again-row').hidden = false;
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 },
  );
}

// ---- A bus's route ---------------------------------------------------------------------------------

let shownRoute = null; // { sv, route, from, at, earlier }

// Opens a service's stops. From a stop, it starts there: the stops the bus can take you to.
async function openRoute(no, from = '', dest = '') {
  $('route-title').textContent = `Bus ${no}`;
  $('route-body').innerHTML = '<p class="bs-msg">Loading the route…</p>';
  shownRoute = null;
  if (!$('route').open) $('route').showModal();
  await loadServices();
  if (!$('route').open || $('route-title').textContent !== `Bus ${no}`) return; // closed, or another bus, meanwhile
  const sv = services.find((x) => x.no === no);
  if (!sv) {
    $('route-body').innerHTML = `<p class="bs-msg">${services.length ? 'There’s no route on record for this bus.' : 'Couldn’t load bus routes. Check your connection and try again.'}</p>`;
    return;
  }
  shownRoute = { sv, from, ...routeFrom(sv, from, dest), earlier: false };
  renderRoute();
}

function renderRoute() {
  const { sv, route, at, earlier } = shownRoute;
  const codes = sv.routes[route];
  const first = at > 0 && !earlier ? at : 0;
  const ahead = codes.length - 1 - at;
  const directions = sv.routes.length > 1
    ? `<div class="bs-dirs" role="group" aria-label="Direction">${sv.routes.map((r, i) => `<button type="button" data-dir="${i}" aria-pressed="${i === route}">To ${esc(stopName(r[r.length - 1]))}</button>`).join('')}</div>`
    : `<p class="bs-route-name">${esc(sv.name)}${isLoop(codes) ? ' (loop)' : ''}</p>`;
  $('route-body').innerHTML = `${directions}
    <p class="hint bs-route-count">${at >= 0 ? `From ${esc(stopName(codes[at]))}: ${ahead} stop${ahead === 1 ? '' : 's'} ahead` : `${codes.length} stops`} · tap one for its times</p>
    ${first ? `<button type="button" class="text-btn" data-earlier>Show ${first} earlier stop${first === 1 ? '' : 's'}</button>` : ''}
    <ol class="bs-route">${codes.slice(first).map((c, k) => {
    const i = first + k;
    return `<li class="${i === at ? 'here' : i < at ? 'past' : ''}"><button type="button" data-goto="${esc(c)}"${i === at ? ' aria-current="location"' : ''}>
      <b>${esc(stopName(c))}</b><small>${i === at ? 'You’re here · ' : ''}${esc([byCode.get(c)?.road, c].filter(Boolean).join(' · '))}${isSaved(c) ? ' · Saved' : ''}</small></button></li>`;
  }).join('')}</ol>`;
}

// Shows a stop from a route in Search, open with its times.
function goToStop(code) {
  $('route').close();
  $('q').value = code;
  setOpen('search', code);
  showTab('search', { focus: false });
}

$('route-close').addEventListener('click', () => $('route').close());
$('route').addEventListener('click', (e) => {
  if (e.target === $('route')) { $('route').close(); return; } // outside the sheet
  const dir = e.target.closest('[data-dir]');
  if (dir && shownRoute) {
    const route = Number(dir.dataset.dir);
    const codes = shownRoute.sv.routes[route];
    const i = codes.indexOf(shownRoute.from);
    Object.assign(shownRoute, { route, at: i < codes.length - 1 ? i : -1, earlier: false });
    renderRoute();
    $('route-body').scrollTop = 0;
  } else if (e.target.closest('[data-earlier]')) {
    shownRoute.earlier = true;
    renderRoute();
    $('route-body').querySelector('.here')?.scrollIntoView({ block: 'center' });
  } else if (e.target.closest('[data-goto]')) goToStop(e.target.closest('[data-goto]').dataset.goto);
});

// ---- Switching tabs -----------------------------------------------------------------------------

function showTab(name, { focus = true } = {}) {
  tab = name;
  switchTab(name);
  renderList(name);
  if (name === 'nearby' && (!nearby || Date.now() - nearby.at > 120000)) findNearby();
  if (name === 'search') {
    loadServices().then(() => { if (tab === 'search') renderList('search'); });
    renderList('search');
    if (focus) setTimeout(() => $('q').focus(), 50);
  }
  refreshVisible();
}

document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

// ---- Taps ------------------------------------------------------------------------------------------

document.addEventListener('click', (e) => {
  const star = e.target.closest('[data-fav]');
  if (star) {
    toggleFav(star.dataset.stop, star.dataset.fav);
    redrawStop(star.dataset.stop);
    return;
  }
  const bus = e.target.closest('[data-route]');
  if (bus) { openRoute(bus.dataset.route, bus.dataset.from, bus.dataset.dest); return; }
  const toggle = e.target.closest('[data-toggle]');
  if (toggle) { toggleOpen(toggle.dataset.toggle); return; }
  const add = e.target.closest('[data-save]');
  if (add) {
    saveStop(add.dataset.save);
    redrawStop(add.dataset.save);
    renderHeader();
    toast(`Saved ${stopName(add.dataset.save)} to My stops`);
    return;
  }
  const remove = e.target.closest('[data-unsave]');
  if (remove) {
    const code = remove.dataset.unsave;
    removeStop(code);
    if (tab === 'saved' && openIn.saved === code) setOpen('saved', null);
    renderList(tab);
    toast(`Removed ${stopName(code)}`);
  }
});

$('q').addEventListener('input', () => renderList('search'));
$('q').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
$('nearby-again').addEventListener('click', findNearby);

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

// Times count down every 15 seconds; what's on screen refreshes every 30 seconds.
setInterval(() => {
  if (document.hidden) return;
  visibleCodes().forEach(redrawStop);
}, 15000);
setInterval(() => { if (!document.hidden) refreshVisible(); }, REFRESH_MS);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshVisible(); });

const ready = holdReady();
loadStops().finally(() => {
  showTab('saved');
  ready();
});
