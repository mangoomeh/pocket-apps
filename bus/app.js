import { keepUnreadable } from '../shared/store.js';
import { holdReady } from '../shared/pwa.js';
import {
  STOPS_URL, parseStops, searchStops, nearestStops, distanceText, parseArrivals, arrivalsUrl,
} from '../src/bus.js';
import { $, esc, toast } from '../shared/ui.js';

// A deliberately quiet layout: a plain list of stops; one stop open at a time; for each
// service a single big "minutes to the next bus", with the two after it small. Crowding shows
// only when a bus is full, and times that aren't tracked live are greyed rather than marked.

const STORAGE_KEY = 'bus-v1';
const STOPS_KEY = 'bus-stops'; // the stop list, kept for a week (and for offline)
const REFRESH_MS = 30000;
const WEEK = 7 * 864e5;

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (s && Array.isArray(s.saved)) return { server: '', open: null, ...s };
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
let picked = null; // a stop opened from search or near me that isn't saved
let nearby = null; // { list } after "near me"
const arrivals = new Map(); // code → { services, at, error, loading }

// ---- Stops -----------------------------------------------------------------------------------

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
const isSaved = (code) => state.saved.some((s) => s.code === code);
const minsTo = (b) => Math.max(0, Math.floor((b.at - Date.now()) / 60000));

// ---- Arrivals --------------------------------------------------------------------------------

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
  renderStop(code);
}

// ---- One stop --------------------------------------------------------------------------------

// The soonest bus at a closed stop, e.g. "10 · 3 min".
function soonest(a) {
  if (!a?.services) return a?.error ? '<span class="bs-soon bs-dim">–</span>' : '';
  const first = a.services.filter((s) => s.buses[0]).sort((x, y) => x.buses[0].at - y.buses[0].at)[0];
  if (!first) return '<span class="bs-soon bs-dim">No buses</span>';
  const m = minsTo(first.buses[0]);
  return `<span class="bs-soon"><b>${esc(first.no)}</b>${m ? `${m} min` : 'Now'}</span>`;
}

function serviceRow(sv) {
  const [next, ...later] = sv.buses;
  const dest = sv.buses.find((b) => b.dest)?.dest;
  const m = next ? minsTo(next) : null;
  const laterText = later.map((b) => `<span class="${b.live ? '' : 'bs-dim'}">${minsTo(b)}</span>`).join(', ');
  return `<li class="bs-svc">
    <span class="bs-svc-no">${esc(sv.no)}</span>
    <span class="bs-svc-dest">${dest ? esc(stopName(dest)) : ''}${next?.load === 'LSD' ? ' <em class="bs-full">Full</em>' : ''}</span>
    <span class="bs-svc-eta${next && !next.live ? ' bs-dim' : ''}">${next ? (m ? `<b>${m}</b><small>min</small>` : '<b class="bs-now">Now</b>') : '<span class="bs-dim">–</span>'}</span>
    <span class="bs-svc-later">${laterText ? `then ${laterText}` : ''}</span>
  </li>`;
}

function stopHtml(code, { distance } = {}) {
  const s = byCode.get(code);
  const a = arrivals.get(code);
  const open = state.open === code;
  const meta = [s?.road, code, distance != null ? distanceText(distance) : ''].filter(Boolean).join(' · ');
  const head = `<button type="button" class="bs-head" data-toggle="${esc(code)}" aria-expanded="${open}">
      <span class="bs-name"><b>${esc(s?.name || `Stop ${code}`)}</b><small>${esc(meta)}</small></span>
      ${open ? '' : soonest(a)}
      <span class="bs-chev" aria-hidden="true"></span>
    </button>`;
  if (!open) return `<div class="bs-stop" data-stop="${esc(code)}">${head}</div>`;
  let body;
  if (!a || (a.loading && !a.services)) body = '<p class="bs-msg">Getting times…</p>';
  else if (a.error && !a.services) {
    body = `<p class="bs-msg">Couldn’t get arrival times. ${state.server ? 'Check your server under Data source.' : 'The free public service may be down; see Data source below.'}</p>`;
  } else if (!a.services.length) body = '<p class="bs-msg">No buses due. Services may have ended for the night.</p>';
  else body = `<ul class="bs-svcs">${a.services.map(serviceRow).join('')}</ul>`;
  const ago = a?.at ? Math.round((Date.now() - a.at) / 1000) : null;
  const status = a?.error && a.services ? 'Couldn’t refresh' : ago != null ? `Updated ${ago < 10 ? 'just now' : ago < 60 ? `${ago}s ago` : `${Math.floor(ago / 60)} min ago`}` : '';
  const action = isSaved(code)
    ? `<button type="button" class="bs-link" data-unsave="${esc(code)}">Remove</button>`
    : `<button type="button" class="bs-link strong" data-save="${esc(code)}">Save stop</button>`;
  return `<div class="bs-stop open" data-stop="${esc(code)}">${head}
    <div class="bs-body">${body}<div class="bs-foot">${action}<span>${status}</span></div></div>
  </div>`;
}

function renderStop(code) {
  document.querySelectorAll(`.bs-stop[data-stop="${CSS.escape(code)}"]`).forEach((el) => { el.outerHTML = stopHtml(code); });
}

// ---- The page --------------------------------------------------------------------------------

function renderMine() {
  $('mine').innerHTML = state.saved.map((s) => stopHtml(s.code)).join('');
  $('mine').hidden = !state.saved.length;
  $('mine-empty').hidden = state.saved.length > 0;
}

function renderPicked() {
  const show = picked && !isSaved(picked);
  $('open-group').hidden = !show;
  $('open-stop').innerHTML = show ? stopHtml(picked) : '';
}

function resultRow(s) {
  return `<li><button type="button" class="bs-result" data-pick="${esc(s.code)}">
    <span class="bs-name"><b>${esc(s.name)}</b><small>${esc([s.road, s.code].join(' · '))}</small></span>
    ${isSaved(s.code) ? '<span class="bs-saved">Saved</span>' : ''}${s.metres != null ? `<span class="bs-dist">${distanceText(s.metres)}</span>` : ''}</button></li>`;
}

function showResults(title, list, note = '') {
  $('results-group').hidden = !title;
  $('results-title').textContent = title || '';
  $('find-status').hidden = !note;
  $('find-status').textContent = note;
  $('results').innerHTML = (list || []).map(resultRow).join('');
  $('results').hidden = !(list || []).length;
}

function renderResults() {
  const q = $('q').value;
  if (q.trim()) {
    nearby = null;
    const list = searchStops(stops, q);
    showResults('Results', list, stops.length ? (list.length ? '' : 'No stops match.') : 'Loading bus stops…');
  } else if (nearby) {
    showResults('Near you', nearby.list, nearby.list.length ? '' : 'No bus stops within 1.5 km.');
  } else showResults('');
}

function render() {
  renderPicked();
  renderMine();
  renderResults();
}

function refreshAll() {
  const codes = new Set(state.saved.map((s) => s.code));
  if (picked) codes.add(picked);
  codes.forEach(fetchArrivals);
}

// Opens a stop and closes the rest; tapping the open one closes it.
function toggleStop(code, force) {
  const opening = force ?? state.open !== code;
  state.open = opening ? code : null;
  if (opening && picked && picked !== code) picked = null; // a picked stop goes when you move on
  save();
  renderPicked();
  renderMine();
  if (opening) {
    fetchArrivals(code);
    const el = document.querySelector(`.bs-stop[data-stop="${CSS.escape(code)}"]`);
    el?.classList.add('appear');
    requestAnimationFrame(() => el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  }
}

// ---- Actions ---------------------------------------------------------------------------------

$('q').addEventListener('input', renderResults);

$('near').addEventListener('click', () => {
  if (!navigator.geolocation) { toast('This browser can’t find your location'); return; }
  $('q').value = '';
  showResults('Near you', [], 'Finding where you are…');
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      nearby = { list: nearestStops(stops, { lat: pos.coords.latitude, lng: pos.coords.longitude }) };
      renderResults();
    },
    (err) => showResults('Near you', [], err.code === 1 ? 'Location is off for this site. Allow it, or search instead.' : 'Couldn’t find your location. Try again, or search instead.'),
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 },
  );
});

document.addEventListener('click', (e) => {
  const pick = e.target.closest('[data-pick]');
  if (pick) {
    const code = pick.dataset.pick;
    $('q').value = '';
    nearby = null;
    renderResults();
    $('q').blur();
    if (!isSaved(code)) picked = code;
    toggleStop(code, true);
    return;
  }
  const toggle = e.target.closest('[data-toggle]');
  if (toggle) { toggleStop(toggle.dataset.toggle); return; }
  const add = e.target.closest('[data-save]');
  if (add) {
    const code = add.dataset.save;
    state.saved.push({ code });
    if (picked === code) picked = null; // it moves into My stops, still open
    save();
    render();
    toast(`Saved ${stopName(code)}`);
    return;
  }
  const remove = e.target.closest('[data-unsave]');
  if (remove) {
    const code = remove.dataset.unsave;
    state.saved = state.saved.filter((s) => s.code !== code);
    if (state.open === code) state.open = null;
    save();
    render();
    toast(`Removed ${stopName(code)}`);
  }
});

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
    refreshAll();
  } catch (e) {
    st.className = 'status bad';
    st.textContent = `Not working: ${e.message || 'no answer'}.`;
  }
});

// Times count down every 15 seconds; arrivals refresh every 30 seconds while the app is open.
setInterval(() => {
  if (document.hidden) return;
  arrivals.forEach((_, code) => renderStop(code));
}, 15000);
setInterval(() => { if (!document.hidden) refreshAll(); }, REFRESH_MS);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshAll(); });

const ready = holdReady();
loadStops().finally(() => {
  render();
  refreshAll();
  ready();
});
