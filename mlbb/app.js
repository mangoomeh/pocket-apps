import { keepUnreadable } from '../shared/store.js';
import { holdReady } from '../shared/pwa.js';
import { FEED_URL, IMAGES, LANES, RANKS, readFeed, rankPicks, findHeroes, lanesOf, toggleLane, fromPools, points } from '../src/mlbb.js';
import { $, esc, toast } from '../shared/ui.js';

// One page, top to bottom: the enemy's heroes, the heroes you can play (chosen once and
// remembered), then your picks ranked, for every lane or one. It updates with every change.

const STORAGE_KEY = 'mlbb-v1';
const FEED_KEY = 'mlbb-feed'; // the last statistics fetched, for offline
const TEAM = 5;
const SHORT = 10; // picks shown before "Show all"

function load() {
  const fresh = { enemies: [], heroes: [], lanes: {}, lane: '', rank: '101', by: 'estimate' };
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (s?.pools && !s.heroes) { // the first version's list per lane
      const { pools, ...rest } = s;
      return { ...fresh, ...rest, ...fromPools(pools), lane: '' };
    }
    if (Array.isArray(s?.heroes)) return { ...fresh, ...s };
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

keepUnreadable(STORAGE_KEY, (s) => !!s.pools || Array.isArray(s.heroes));
const state = load();
let data = null;
let openHero = null; // the pick whose breakdown is open
let showAll = false;
let picking = null; // 'enemy' or 'mine' while the picker is open
let pickerLane = '';

const name = (id) => data.byId.get(id)?.name || 'Unknown hero';
const short = (lane) => lane.replace(' Lane', '');
const mine = () => state.heroes.filter((id) => data.byId.has(id));
const playedIn = (id) => lanesOf(data.byId.get(id), state.lanes);
// What's ranked: your heroes (or everyone, until you've chosen), in the lane you're filtering by.
const candidates = () => (mine().length ? mine() : data.heroes.map((h) => h.id)).filter((id) => !state.lane || playedIn(id).includes(state.lane));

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

function renderMine() {
  const list = mine().sort((a, b) => name(a).localeCompare(name(b)));
  $('mine-title').textContent = list.length ? `My heroes (${list.length})` : 'My heroes';
  $('edit-mine').hidden = !list.length;
  $('mine').innerHTML = list.map((id) => `<span title="${esc(name(id))}">${face(id)}<span class="sr-only">${esc(name(id))}</span></span>`).join('');
  $('mine').hidden = !list.length;
  $('mine-empty').hidden = list.length > 0;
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
      <span class="ml-name"><b>${esc(name(p.id))}${state.lane ? '' : ` <i>${esc(playedIn(p.id).map(short).join(', '))}</i>`}</b><small>${esc(state.enemies.length ? (why ? why[0].toUpperCase() + why.slice(1) : state.enemies.length === 1 ? `About even with ${name(state.enemies[0])}` : 'About even with all of them') : data.byId.get(p.id).roles.join(' · '))}</small></span>
      <span class="ml-score">${main}</span>
    </button>
    ${open ? `<ul class="ml-why">
      <li><span>Usual win rate</span><b>${(p.base * 100).toFixed(1)}%</b></li>
      ${p.versus.map((v) => `<li><span class="ml-vs">${face(v.id)}vs ${esc(name(v.id))}</span><b class="${v.from === 'even' ? 'even' : tone(v.value)}">${v.from === 'even' ? 'about even' : points(v.value)}</b></li>`).join('')}
      ${state.enemies.length ? `<li class="total"><span>Against this team</span><b>${(p.estimate * 100).toFixed(1)}%</b></li>` : ''}
    </ul>${state.heroes.includes(p.id) ? `<div class="ml-played"><p>Lanes you play ${esc(name(p.id))} in</p><div class="ml-lanes" role="group" aria-label="Lanes you play ${esc(name(p.id))} in">${LANES.map((l) => `<button type="button" class="jb-chip" data-play="${esc(l)}" data-id="${p.id}" aria-pressed="${playedIn(p.id).includes(l)}">${esc(short(l))}</button>`).join('')}</div></div>` : ''}` : ''}</li>`;
}

function renderResults() {
  $('rank').value = state.rank;
  document.querySelectorAll('#sort button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.by === state.by)));
  $('lanes').innerHTML = ['', ...LANES].map((l) => `<button type="button" class="jb-chip" data-lane="${esc(l)}" aria-pressed="${l === state.lane}">${esc(l ? short(l) : 'All')}</button>`).join('');
  const pool = candidates();
  const picks = rankPicks(data, pool, state.enemies, { rank: state.rank, by: state.by });
  const n = state.enemies.length;
  const whose = `${mine().length ? 'Your' : 'All'} ${state.lane ? `${short(state.lane)} ` : ''}heroes`;
  $('results-hint').textContent = !pool.length ? `None of your heroes are in ${short(state.lane)}. Add one under My heroes, or open a hero below “All” to change its lanes.`
    : !picks.length ? 'The enemy has all of these heroes.'
      : !n ? `${whose} by win rate. Add enemy heroes above to rank by matchup.`
        : `${whose} against ${n === 1 ? name(state.enemies[0]) : `these ${n}`}. Tap one to see why.`;
  const shown = showAll ? picks : picks.slice(0, SHORT);
  $('results').innerHTML = shown.map(pickRow).join('');
  $('more').hidden = picks.length <= SHORT;
  $('more').textContent = showAll ? 'Show fewer' : `Show all ${picks.length}`;
}

function render() {
  renderEnemies();
  renderMine();
  renderResults();
}

function changed() {
  save();
  render();
}

// ---- The picker -------------------------------------------------------------------------------------

const chosen = () => (picking === 'enemy' ? state.enemies : mine());

function openPicker(kind) {
  picking = kind;
  pickerLane = '';
  $('picker-q').value = '';
  renderPicker();
  $('picker').showModal();
  $('picker-grid').scrollTop = 0;
}

function renderPickerTitle() {
  const n = chosen().length;
  $('picker-title').textContent = picking === 'enemy' ? `Enemy team (${n}/${TEAM})` : `My heroes${n ? ` (${n})` : ''}`;
}

function renderPicker() {
  const list = chosen();
  renderPickerTitle();
  $('picker-lanes').innerHTML = ['', ...LANES].map((l) => `<button type="button" class="jb-chip" data-filter="${esc(l)}" aria-pressed="${l === pickerLane}">${esc(l ? short(l) : 'All')}</button>`).join('');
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
    state.heroes = state.heroes.includes(id) ? state.heroes.filter((x) => x !== id) : [...state.heroes, id];
  }
  openHero = null;
  changed();
  if (picking === 'enemy' && state.enemies.length === TEAM) { $('picker').close(); return; }
  // Searching for the next one starts afresh; otherwise only the tapped tile changes.
  if ($('picker-q').value) { $('picker-q').value = ''; renderPicker(); } else {
    renderPickerTitle();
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
$('edit-mine').addEventListener('click', () => openPicker('mine'));
$('choose-mine').addEventListener('click', () => openPicker('mine'));
$('rank').innerHTML = RANKS.map((r) => `<option value="${r.id}">${esc(r.label)}</option>`).join('');
$('rank').addEventListener('change', (e) => { state.rank = e.target.value; changed(); });
$('sort').addEventListener('click', (e) => { const b = e.target.closest('[data-by]'); if (b) { state.by = b.dataset.by; changed(); } });
$('results').addEventListener('click', (e) => {
  const play = e.target.closest('[data-play]');
  if (play) {
    const hero = data.byId.get(Number(play.dataset.id));
    const before = playedIn(hero.id).length;
    state.lanes = toggleLane(hero, play.dataset.play, state.lanes);
    if (before === 1 && playedIn(hero.id).length === 1) toast('A hero needs at least one lane. Add another first.');
    changed();
    return;
  }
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
