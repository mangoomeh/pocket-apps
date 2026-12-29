import { keepUnreadable } from '../shared/store.js';
import { holdReady } from '../shared/pwa.js';
import { FEED_URL, IMAGES, LANES, RANKS, readFeed, rankPicks, findHeroes, points } from '../src/mlbb.js';
import { $, esc, toast } from '../shared/ui.js';

// One page, top to bottom: the enemy's heroes, your lane and the heroes you play there, then
// your picks ranked. The ranking updates with every change.

const STORAGE_KEY = 'mlbb-v1';
const FEED_KEY = 'mlbb-feed'; // the last statistics fetched, for offline
const TEAM = 5;
const SHORT = 10; // picks shown before "Show all"

function load() {
  const fresh = { enemies: [], lane: LANES[3], pools: {}, rank: '101', by: 'estimate' };
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (s && s.pools) return { ...fresh, ...s };
  } catch { /* storage unavailable or corrupt: start fresh */ }
  return fresh;
}

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    toast('Could not save — your browser is blocking storage.');
  }
}

keepUnreadable(STORAGE_KEY, (s) => !!s.pools);
const state = load();
let data = null;
let openHero = null; // the pick whose breakdown is open
let showAll = false;
let picking = null; // 'enemy' or 'pool' while the picker is open
let pickerLane = '';

const name = (id) => data.byId.get(id)?.name || 'Unknown hero';
const pool = () => (state.pools[state.lane] || []).filter((id) => data.byId.has(id));
const laneHeroes = () => findHeroes(data.heroes, '', state.lane).map((h) => h.id);

// A hero's picture, over its initial for when the picture can't load.
const face = (id) => {
  const h = data.byId.get(id);
  return `<span class="ml-face" aria-hidden="true">${esc((h?.name || '?')[0])}${h?.img ? `<img src="${esc(IMAGES + h.img)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ''}</span>`;
};

// ---- The page --------------------------------------------------------------------------------------

function renderEnemies() {
  const slots = Array.from({ length: TEAM }, (_, i) => state.enemies[i]);
  $('enemies').innerHTML = slots.map((id) => (id
    ? `<button type="button" class="ml-slot" data-remove="${id}" aria-label="Remove ${esc(name(id))}">${face(id)}<i class="ml-x" aria-hidden="true">×</i><span>${esc(name(id))}</span></button>`
    : '<button type="button" class="ml-slot empty" data-add-enemy aria-label="Add an enemy hero"><span class="ml-face" aria-hidden="true">+</span><span>Add</span></button>')).join('');
  $('new-match').hidden = !state.enemies.length;
}

function renderPool() {
  $('lanes').innerHTML = LANES.map((l) => `<button type="button" class="jb-chip" data-lane="${esc(l)}" aria-pressed="${l === state.lane}">${esc(l.replace(' Lane', ''))}</button>`).join('');
  const mine = pool();
  $('pool-title').textContent = 'Heroes you play here';
  $('edit-pool').textContent = mine.length ? 'Edit' : 'Choose';
  $('pool').innerHTML = mine.map((id) => `<span class="ml-chip">${face(id)}${esc(name(id))}</span>`).join('');
  $('pool').hidden = !mine.length;
  $('pool-hint').textContent = mine.length ? '' : `None chosen, so every ${state.lane.replace(' Lane', '')} hero is ranked below. Choose yours to rank only those.`;
}

function pickRow(p, i) {
  const open = openHero === p.id;
  const known = p.versus.filter((v) => v.from !== 'even').sort((a, b) => b.value - a.value);
  const good = known.filter((v) => v.value > 0).map((v) => name(v.id));
  const poor = known.filter((v) => v.value < 0).map((v) => name(v.id)).reverse();
  const why = [good.length && `Good into ${good.slice(0, 2).join(', ')}`, poor.length && `weak to ${poor.slice(0, 2).join(', ')}`].filter(Boolean).join('; ');
  const tone = (v) => (v > 0.0005 ? 'up' : v < -0.0005 ? 'down' : '');
  const main = state.by === 'matchup' ? `<b class="${tone(p.matchup)}">${points(p.matchup)}</b><small>matchup</small>` : `<b>${(p.estimate * 100).toFixed(0)}%</b><small class="${tone(p.matchup)}">${state.enemies.length ? points(p.matchup) : 'win rate'}</small>`;
  return `<li class="${open ? 'open' : ''}">
    <button type="button" class="ml-pick" data-open="${p.id}" aria-expanded="${open}">
      <span class="ml-no">${i + 1}</span>${face(p.id)}
      <span class="ml-name"><b>${esc(name(p.id))}</b><small>${esc(state.enemies.length ? (why ? why[0].toUpperCase() + why.slice(1) : state.enemies.length === 1 ? `About even with ${name(state.enemies[0])}` : 'About even with all of them') : data.byId.get(p.id).roles.join(' · '))}</small></span>
      <span class="ml-score">${main}</span>
    </button>
    ${open ? `<ul class="ml-why">
      <li><span>Usual win rate</span><b>${(p.base * 100).toFixed(1)}%</b></li>
      ${p.versus.map((v) => `<li><span class="ml-vs">${face(v.id)}vs ${esc(name(v.id))}</span><b class="${v.from === 'even' ? 'even' : tone(v.value)}">${v.from === 'even' ? 'about even' : points(v.value)}</b></li>`).join('')}
      ${state.enemies.length ? `<li class="total"><span>Against this team</span><b>${(p.estimate * 100).toFixed(1)}%</b></li>` : ''}
    </ul>` : ''}</li>`;
}

function renderResults() {
  $('rank').value = state.rank;
  document.querySelectorAll('#sort button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.by === state.by)));
  const mine = pool();
  const picks = rankPicks(data, mine.length ? mine : laneHeroes(), state.enemies, { rank: state.rank, by: state.by });
  const n = state.enemies.length;
  $('results-hint').textContent = !n ? 'Add enemy heroes above to rank by matchup. For now, by win rate.'
    : !picks.length ? 'The enemy has all your heroes. Choose more for this lane.'
      : `${mine.length ? 'Your' : 'All'} ${state.lane.replace(' Lane', '')} heroes against ${n === 1 ? name(state.enemies[0]) : `these ${n}`}. Tap one to see why.`;
  const shown = showAll ? picks : picks.slice(0, SHORT);
  $('results').innerHTML = shown.map(pickRow).join('');
  $('more').hidden = picks.length <= SHORT;
  $('more').textContent = showAll ? 'Show fewer' : `Show all ${picks.length}`;
}

function render() {
  renderEnemies();
  renderPool();
  renderResults();
}

function changed() {
  save();
  render();
}

// ---- The picker -------------------------------------------------------------------------------------

const chosen = () => (picking === 'enemy' ? state.enemies : pool());

function openPicker(kind) {
  picking = kind;
  pickerLane = kind === 'pool' ? state.lane : '';
  $('picker-q').value = '';
  renderPicker();
  $('picker').showModal();
  $('picker-grid').scrollTop = 0;
}

function renderPicker() {
  const list = chosen();
  $('picker-title').textContent = picking === 'enemy' ? `Enemy team (${list.length}/${TEAM})` : `Your ${state.lane.replace(' Lane', '')} heroes${list.length ? ` (${list.length})` : ''}`;
  $('picker-lanes').innerHTML = ['', ...LANES].map((l) => `<button type="button" class="jb-chip" data-filter="${esc(l)}" aria-pressed="${l === pickerLane}">${esc(l ? l.replace(' Lane', '') : 'All')}</button>`).join('');
  const q = $('picker-q').value;
  const heroes = findHeroes(data.heroes, q, q.trim() ? '' : pickerLane); // a name search looks at every lane
  $('picker-grid').innerHTML = heroes.length ? heroes.map((h) => `<button type="button" class="ml-hero" data-hero="${h.id}" aria-pressed="${list.includes(h.id)}">${face(h.id)}<span>${esc(h.name)}</span></button>`).join('')
    : '<p class="hint">No hero by that name.</p>';
}

function togglePick(id) {
  if (picking === 'enemy') {
    if (state.enemies.includes(id)) state.enemies = state.enemies.filter((x) => x !== id);
    else if (state.enemies.length >= TEAM) { toast('That’s five already. Tap one to take it off.'); return; }
    else state.enemies = [...state.enemies, id];
  } else {
    const list = pool();
    state.pools[state.lane] = list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
  }
  openHero = null;
  changed();
  if (picking === 'enemy' && state.enemies.length === TEAM) { $('picker').close(); return; }
  // Searching for the next one starts afresh; otherwise only the tapped tile changes.
  if ($('picker-q').value) { $('picker-q').value = ''; renderPicker(); } else {
    const title = chosen().length;
    $('picker-title').textContent = picking === 'enemy' ? `Enemy team (${title}/${TEAM})` : `Your ${state.lane.replace(' Lane', '')} heroes${title ? ` (${title})` : ''}`;
    document.querySelector(`.ml-hero[data-hero="${id}"]`)?.setAttribute('aria-pressed', String(chosen().includes(id)));
  }
}

$('picker-q').addEventListener('input', renderPicker);
$('picker-q').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const first = document.querySelector('.ml-hero[aria-pressed="false"]');
  if ($('picker-q').value.trim() && first) togglePick(Number(first.dataset.hero));
});
$('picker-lanes').addEventListener('click', (e) => {
  const b = e.target.closest('[data-filter]');
  if (!b) return;
  pickerLane = b.dataset.filter;
  $('picker-q').value = '';
  renderPicker();
  $('picker-grid').scrollTop = 0;
});
$('picker-grid').addEventListener('click', (e) => { const b = e.target.closest('[data-hero]'); if (b) togglePick(Number(b.dataset.hero)); });
$('picker-done').addEventListener('click', () => $('picker').close());
$('picker').addEventListener('click', (e) => { if (e.target === $('picker')) $('picker').close(); });

// ---- Taps -------------------------------------------------------------------------------------------

$('enemies').addEventListener('click', (e) => {
  const gone = e.target.closest('[data-remove]');
  if (gone) { state.enemies = state.enemies.filter((id) => id !== Number(gone.dataset.remove)); changed(); return; }
  if (e.target.closest('[data-add-enemy]')) openPicker('enemy');
});
$('new-match').addEventListener('click', () => { state.enemies = []; openHero = null; changed(); });
$('lanes').addEventListener('click', (e) => {
  const b = e.target.closest('[data-lane]');
  if (b) { state.lane = b.dataset.lane; openHero = null; showAll = false; changed(); }
});
$('edit-pool').addEventListener('click', () => openPicker('pool'));
$('rank').innerHTML = RANKS.map((r) => `<option value="${r.id}">${esc(r.label)}</option>`).join('');
$('rank').addEventListener('change', (e) => { state.rank = e.target.value; changed(); });
$('sort').addEventListener('click', (e) => { const b = e.target.closest('[data-by]'); if (b) { state.by = b.dataset.by; changed(); } });
$('results').addEventListener('click', (e) => {
  const b = e.target.closest('[data-open]');
  if (b) { const id = Number(b.dataset.open); openHero = openHero === id ? null : id; renderResults(); }
});
$('more').addEventListener('click', () => { showAll = !showAll; renderResults(); });
// A picture that can't load uncovers the hero's initial.
document.addEventListener('error', (e) => { if (e.target.matches?.('.ml-face img')) e.target.remove(); }, true);

// ---- Statistics ---------------------------------------------------------------------------------------

function use(feed) {
  const read = readFeed(feed);
  if (!read) throw new Error('Unreadable statistics');
  data = read;
  state.enemies = state.enemies.filter((id) => data.byId.has(id)).slice(0, TEAM);
  if (!data.stats[state.rank]) state.rank = '101';
  $('updated').textContent = `Statistics from ${new Date(feed.fetchedAt).toLocaleDateString('en-SG', { day: 'numeric', month: 'long', year: 'numeric' })}, ${data.heroes.length} heroes.`;
  $('problem').hidden = true;
  $('app').hidden = false;
  render();
}

// The saved copy shows straight away; a newer one replaces it unless the picker is open.
async function loadFeed() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(FEED_KEY)); use(saved); } catch { saved = null; }
  const latest = (async () => {
    const res = await fetch(FEED_URL, { cache: 'no-cache' });
    if (!res.ok) throw new Error(String(res.status));
    const feed = await res.json();
    if (feed.fetchedAt === saved?.fetchedAt) return;
    if ($('picker').open) await new Promise((done) => $('picker').addEventListener('close', done, { once: true }));
    use(feed);
    try { localStorage.setItem(FEED_KEY, JSON.stringify(feed)); } catch { /* fetched again next time */ }
  })().catch(() => {
    if (data) return;
    $('problem-text').textContent = 'Couldn’t load the hero statistics. Check your connection and try again.';
    $('problem').hidden = false;
  });
  if (!data) await latest;
}

$('retry').addEventListener('click', loadFeed);
loadFeed().finally(holdReady());
