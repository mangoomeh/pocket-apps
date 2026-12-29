import { keepUnreadable } from '../shared/store.js';
import { holdReady } from '../shared/pwa.js';
import { FEED_URL, IMAGES, LANES, RANKS, readFeed, rankPicks, rankBans, ratesOf, teamNeeds, adds, tipsFor, reasons, findHeroes, lanesOf, toggleLane, upgrade, points } from '../src/mlbb.js';
import { $, esc, switchTab, toast } from '../shared/ui.js';

// Two tabs, in the order of a draft. Ban: who's banned, and who to ban for the heroes you play.
// Pick: both teams' heroes, the heroes you can play (chosen once and remembered), then your picks
// ranked. The lane and rank chosen apply to both. Everything updates with every change.

const STORAGE_KEY = 'mlbb-v1';
const FEED_KEY = 'mlbb-feed'; // the last statistics fetched, for offline
const TEAMS = { enemies: 5, mates: 4, bans: 10 }; // you're the fifth mate
const SIDES = Object.keys(TEAMS);
const SHORT = 10; // picks shown before "Show all"

function load() {
  const fresh = { v: 2, enemies: [], mates: [], bans: [], tab: 'pick', heroes: [], lanes: {}, lane: '', rank: '101', by: 'estimate' };
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (s?.pools || Array.isArray(s?.heroes)) return { ...fresh, ...upgrade(s), by: s.by === 'estimate' || !s.by ? 'estimate' : 'draft' };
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
let shownTab = 'pick'; // as the page starts
let openHero = null; // the pick or ban whose breakdown is open
let showAll = false;
let picking = null; // one of SIDES, or 'mine', while the picker is open
let pickerLane = '';

const name = (id) => data.byId.get(id)?.name || 'Unknown hero';
const short = (lane) => lane.replace(' Lane', '');
const mine = () => state.heroes.filter((id) => data.byId.has(id));
const playedIn = (id) => lanesOf(data.byId.get(id), state.lanes);
const gone = (except) => SIDES.filter((s) => s !== except).flatMap((s) => state[s]); // heroes no longer free
const drafted = () => state.enemies.length + state.mates.length;
// What's ranked: your heroes (or everyone, until you've chosen), in the lane you're filtering by.
const candidates = () => (mine().length ? mine() : data.heroes.map((h) => h.id)).filter((id) => !state.lane || playedIn(id).includes(state.lane));

// A hero's picture, over its initial for when the picture can't load.
const face = (id) => {
  const h = data.byId.get(id);
  return `<span class="ml-face" aria-hidden="true">${esc((h?.name || '?')[0])}${h?.img ? `<img src="${esc(IMAGES + h.img)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ''}</span>`;
};

// ---- The page --------------------------------------------------------------------------------------

function renderTeam(side) {
  // Bans show only one free slot: how many there are depends on the rank.
  const length = side === 'bans' ? Math.min(state.bans.length + 1, TEAMS.bans) : TEAMS[side];
  const slots = Array.from({ length }, (_, i) => state[side][i]);
  const who = { enemies: 'an enemy', mates: 'a teammate’s', bans: 'a banned' }[side];
  $(side).innerHTML = slots.map((id) => (id
    ? `<button type="button" class="ml-slot" data-side="${side}" data-remove="${id}" aria-label="Remove ${esc(name(id))}">${face(id)}<i class="ml-x" aria-hidden="true">×</i><span>${esc(name(id))}</span></button>`
    : `<button type="button" class="ml-slot empty" data-side="${side}" aria-label="Add ${who} hero"><span class="ml-face" aria-hidden="true">+</span><span>Add</span></button>`)).join('');
}

function renderTeams() {
  SIDES.forEach(renderTeam);
  document.querySelectorAll('.ml-new').forEach((b) => { b.hidden = !gone().length; });
  $('bans-title').textContent = state.bans.length ? `Banned (${state.bans.length})` : 'Banned';
  const needs = teamNeeds(data, state.mates);
  $('needs').hidden = !needs.length;
  $('needs').innerHTML = `Your team has no <b>${needs.map((n) => esc(n.replace(/^a /, ''))).join('</b>, <b>')}</b> yet.`;
}

function renderMine() {
  const list = mine().sort((a, b) => name(a).localeCompare(name(b)));
  $('mine-title').textContent = list.length ? `My heroes (${list.length})` : 'My heroes';
  $('edit-mine').hidden = !list.length;
  $('mine').innerHTML = list.map((id) => `<span title="${esc(name(id))}">${face(id)}<span class="sr-only">${esc(name(id))}</span></span>`).join('');
  $('mine').hidden = !list.length;
  $('mine-empty').hidden = list.length > 0;
}

const tone = (v) => (v > 0.0005 ? 'up' : v < -0.0005 ? 'down' : '');
const percent = (v) => (v > 0 && v < 0.01 ? 'under 1%' : `${Math.round(v * 100)}%`);

// How contested a hero is, for its breakdown.
function ratesLine(id) {
  const r = ratesOf(data, id, state.rank);
  if (!r) return '';
  const note = r.ban >= 0.3 ? 'Often banned, so don’t count on getting it.' : r.pick < 0.01 ? 'Rarely played, so its win rate may be down to a few specialists.' : '';
  return `<li><span>Picked / banned</span><b>${percent(r.pick)} / ${percent(r.ban)}</b></li>${note ? `<li class="ml-note">${note}</li>` : ''}`;
}

const tipList = (tips) => tips.map((t) => `<p class="ml-tip"><b class="${t.good ? 'up' : 'down'}">${esc(name(t.id))}</b> ${esc(t.text)}</p>`).join('');

function pickRow(p, i, needs) {
  const open = openHero === p.id;
  const why = reasons(p, name);
  const fills = adds(data.byId.get(p.id), needs);
  const main = state.by === 'draft' ? `<b class="${tone(p.draft)}">${points(p.draft)}</b><small>draft</small>`
    : `<b>${(p.estimate * 100).toFixed(0)}%</b><small class="${drafted() ? tone(p.draft) : ''}">${drafted() ? points(p.draft) : 'win rate'}</small>`;
  const line = (word) => (v) => `<li><span class="ml-vs">${face(v.id)}${word} ${esc(name(v.id))}</span><b class="${v.from === 'even' ? 'even' : tone(v.value)}">${v.from === 'even' ? 'about even' : points(v.value)}</b></li>`;
  return `<li class="${open ? 'open' : ''}">
    <button type="button" class="ml-pick" data-open="${p.id}" aria-expanded="${open}">
      <span class="ml-no">${i + 1}</span>${face(p.id)}
      <span class="ml-name"><b>${esc(name(p.id))}${state.lane ? '' : ` <i>${esc(playedIn(p.id).map(short).join(', '))}</i>`}</b><small>${esc(drafted() ? why || 'About even in this draft' : data.byId.get(p.id).roles.join(' · '))}</small>${fills.length ? `<small class="ml-adds">Adds ${esc(fills.join(', '))}</small>` : ''}</span>
      <span class="ml-score">${main}</span>
    </button>
    ${open ? `<ul class="ml-why">
      <li><span>Usual win rate</span><b>${(p.base * 100).toFixed(1)}%</b></li>
      ${p.versus.map(line('vs')).join('')}${p.together.map(line('with')).join('')}
      ${drafted() ? `<li class="total"><span>In this draft</span><b>${(p.estimate * 100).toFixed(1)}%</b></li>` : ''}
      ${ratesLine(p.id)}
    </ul>${tipList(tipsFor(data, p.id, state.enemies, state.mates, state.rank))}${state.heroes.includes(p.id) ? `<div class="ml-played"><p>Lanes you play ${esc(name(p.id))} in</p><div class="ml-lanes" role="group" aria-label="Lanes you play ${esc(name(p.id))} in">${LANES.map((l) => `<button type="button" class="jb-chip" data-play="${esc(l)}" data-id="${p.id}" aria-pressed="${playedIn(p.id).includes(l)}">${esc(short(l))}</button>`).join('')}</div></div>` : ''}` : ''}</li>`;
}

// Someone to ban: why, and a button that marks them banned.
function banRow(b) {
  const open = openHero === b.id;
  const hurt = b.against.filter((v) => v.value <= -0.005);
  const strong = `wins ${(b.base * 100).toFixed(0)}%`;
  const why = hurt.length ? `Hurts ${hurt.slice(0, 2).map((v) => name(v.id)).join(', ')}${hurt.length > 2 ? ` and ${hurt.length - 2} more` : ''}; ${strong}` : `Strong in general: ${strong}`;
  const listed = b.against.filter((v) => v.from !== 'even');
  const rest = b.against.length - listed.length;
  return `<li class="${open ? 'open' : ''}"><div class="ml-ban-row">
    <button type="button" class="ml-pick" data-open="${b.id}" aria-expanded="${open}">
      ${face(b.id)}<span class="ml-name"><b>${esc(name(b.id))}</b><small>${esc(why)}</small></span>
    </button><button type="button" class="secondary ml-ban" data-ban="${b.id}" aria-label="Mark ${esc(name(b.id))} as banned">Ban</button></div>
    ${open ? `<ul class="ml-why">
      <li><span>Its usual win rate</span><b>${(b.base * 100).toFixed(1)}%</b></li>
      ${listed.map((v) => `<li><span class="ml-vs">${face(v.id)}Your ${esc(name(v.id))}</span><b class="${tone(v.value)}">${points(v.value)}</b></li>`).join('')}
      ${rest ? `<li><span>${listed.length ? `Your other ${rest === 1 ? 'hero' : `${rest} heroes`}` : 'Your heroes'}</span><b class="even">about even</b></li>` : ''}
      ${b.rates ? `<li><span>Picked / banned</span><b>${percent(b.rates.pick)} / ${percent(b.rates.ban)}</b></li>` : ''}
    </ul>` : ''}</li>`;
}

function renderBans() {
  const pool = mine().length ? candidates() : [];
  const bans = rankBans(data, mine(), { gone: gone(), rank: state.rank, protect: pool }).slice(0, SHORT);
  const lane = state.lane ? `${short(state.lane)} ` : '';
  $('ban-hint').textContent = !mine().length ? 'The strongest heroes around. Choose your own under Pick, and this ranks who hurts them.'
    : !pool.length ? `None of your heroes are in ${short(state.lane)}, so these are the strongest heroes around.`
      : `Who costs your ${pool.length === 1 ? name(pool[0]) : `${pool.length} ${lane}heroes`} the most. Tap Ban once a hero is gone.`;
  $('ban-list').innerHTML = bans.map(banRow).join('');
}

function renderResults() {
  document.querySelectorAll('.ml-rank').forEach((el) => { el.value = state.rank; });
  document.querySelectorAll('#sort button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.by === state.by)));
  const chips = ['', ...LANES].map((l) => `<button type="button" class="jb-chip" data-lane="${esc(l)}" aria-pressed="${l === state.lane}">${esc(l ? short(l) : 'All')}</button>`).join('');
  document.querySelectorAll('.ml-lane-filter').forEach((el) => { el.innerHTML = chips; });
  const pool = candidates().filter((id) => !state.bans.includes(id));
  const picks = rankPicks(data, pool, state.enemies, { mates: state.mates, rank: state.rank, by: state.by });
  const whose = `${mine().length ? 'Your' : 'All'} ${state.lane ? `${short(state.lane)} ` : ''}heroes`;
  $('results-hint').textContent = !candidates().length ? `None of your heroes are in ${short(state.lane)}. Add one under My heroes, or open a hero below “All” to change its lanes.`
    : !picks.length ? 'All of these heroes are taken or banned.'
      : !drafted() ? `${whose} by win rate. Add heroes above to rank them for your draft.`
        : `${whose} for this draft. Tap one to see why.`;
  const shown = showAll ? picks : picks.slice(0, SHORT);
  const needs = teamNeeds(data, state.mates);
  $('results').innerHTML = shown.map((p, i) => pickRow(p, i, needs)).join('');
  $('more').hidden = picks.length <= SHORT;
  $('more').textContent = showAll ? 'Show fewer' : `Show all ${picks.length}`;
}

function render() {
  renderTeams();
  renderMine();
  renderResults();
  renderBans();
}

function changed() {
  save();
  render();
}

// ---- The picker -------------------------------------------------------------------------------------

const chosen = () => (picking === 'mine' ? mine() : state[picking]);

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
  $('picker-title').textContent = picking === 'mine' ? `My heroes${n ? ` (${n})` : ''}` : `${{ enemies: 'Enemy team', mates: 'Your teammates', bans: 'Banned' }[picking]} (${picking === 'bans' ? n : `${n}/${TEAMS[picking]}`})`;
}

function renderPicker() {
  const list = chosen();
  renderPickerTitle();
  $('picker-lanes').innerHTML = ['', ...LANES].map((l) => `<button type="button" class="jb-chip" data-filter="${esc(l)}" aria-pressed="${l === pickerLane}">${esc(l ? short(l) : 'All')}</button>`).join('');
  const taken = picking === 'mine' ? [] : gone(picking); // a hero is on one side, or banned
  const q = $('picker-q').value;
  const heroes = findHeroes(data.heroes, q, q.trim() ? '' : pickerLane); // a name search looks at every lane
  $('picker-grid').innerHTML = heroes.length ? heroes.map((h) => `<button type="button" class="ml-hero" data-hero="${h.id}" aria-pressed="${list.includes(h.id)}"${taken.includes(h.id) ? ' disabled' : ''}>${face(h.id)}<span>${esc(h.name)}</span></button>`).join('')
    : '<p class="hint">No hero by that name.</p>';
}

function togglePick(id) {
  const key = picking === 'mine' ? 'heroes' : picking;
  const list = state[key];
  if (list.includes(id)) state[key] = list.filter((x) => x !== id);
  else if (list.length >= TEAMS[key]) { toast(`That’s ${{ enemies: 'five', mates: 'four', bans: 'ten' }[key]} already. Tap one to take it off.`); return; }
  else state[key] = [...list, id];
  openHero = null;
  changed();
  if (picking !== 'mine' && state[picking].length === TEAMS[picking]) { $('picker').close(); return; }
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
  const first = document.querySelector('.ml-hero[aria-pressed="false"]:not(:disabled)');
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

for (const side of SIDES) {
  $(side).addEventListener('click', (e) => {
    const b = e.target.closest('[data-side]');
    if (!b) return;
    if (!b.dataset.remove) { openPicker(side); return; }
    state[side] = state[side].filter((id) => id !== Number(b.dataset.remove));
    changed();
  });
}
document.querySelectorAll('.ml-new').forEach((el) => el.addEventListener('click', () => { for (const side of SIDES) state[side] = []; openHero = null; changed(); }));
document.querySelectorAll('.ml-lane-filter').forEach((el) => el.addEventListener('click', (e) => {
  const b = e.target.closest('[data-lane]');
  if (b) { state.lane = b.dataset.lane; openHero = null; showAll = false; changed(); }
}));
document.querySelector('.tabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (b) { state.tab = b.dataset.tab; shownTab = state.tab; openHero = null; changed(); switchTab(state.tab); }
});
$('ban-list').addEventListener('click', (e) => {
  const ban = e.target.closest('[data-ban]');
  if (ban) {
    if (state.bans.length >= TEAMS.bans) { toast('That’s ten already. Tap one above to take it off.'); return; }
    state.bans = [...state.bans, Number(ban.dataset.ban)];
    openHero = null;
    changed();
    return;
  }
  const b = e.target.closest('[data-open]');
  if (b) { const id = Number(b.dataset.open); openHero = openHero === id ? null : id; renderBans(); }
});
$('edit-mine').addEventListener('click', () => openPicker('mine'));
$('choose-mine').addEventListener('click', () => openPicker('mine'));
document.querySelectorAll('.ml-rank').forEach((el) => {
  el.innerHTML = RANKS.map((r) => `<option value="${r.id}">${esc(r.label)}</option>`).join('');
  el.addEventListener('change', () => { state.rank = el.value; changed(); });
});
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
  for (const side of SIDES) state[side] = state[side].filter((id) => data.byId.has(id)).slice(0, TEAMS[side]);
  if (!data.stats[state.rank]) state.rank = '101';
  $('updated').textContent = `Statistics from ${new Date(feed.fetchedAt).toLocaleDateString('en-SG', { day: 'numeric', month: 'long', year: 'numeric' })}, ${data.heroes.length} heroes.`;
  $('problem').hidden = true;
  $('app').hidden = false;
  if (state.tab !== shownTab) { switchTab(state.tab); shownTab = state.tab; }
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
