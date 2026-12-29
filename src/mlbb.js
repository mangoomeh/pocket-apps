// Hero picks for Mobile Legends: ranks the heroes you play by how they do against the enemy's.
// The numbers are Moonton's own ranked statistics (the ones behind the hero rankings on
// mobilelegends.com), fetched daily by .github/workflows/data.yml (tools/fetch-mlbb.mjs) to
// the `data` branch.
//
// For every hero Moonton gives its win rate, and for the five opponents that trouble it most
// and least, how many points their win rate moves when they meet. An edge of one hero over
// another is exactly minus the edge the other way round. It gives the same for teammates, where
// the lift from playing together is the same for both.

export const FEED_URL = 'https://raw.githubusercontent.com/mangoomeh/pocket-apps/data/mlbb.json';
export const IMAGES = 'https://akmweb.youngjoygame.com/web/';
const IMAGE_PATH = /^(gms\/image|svnres\/img\/mlbb\/community)\/[\w.-]+$/; // the two folders heroes' pictures are in

export const LANES = ['Exp Lane', 'Jungle', 'Mid Lane', 'Gold Lane', 'Roam'];
// Moonton's rank codes.
export const RANKS = [
  { id: '101', label: 'All ranks' }, { id: '5', label: 'Epic' }, { id: '6', label: 'Legend' },
  { id: '7', label: 'Mythic' }, { id: '8', label: 'Mythical Honor' }, { id: '9', label: 'Mythical Glory+' },
];
const ALL = '101';
// A pair on neither hero's list at a rank sits inside both lists' cut-offs, about 2 points.
export const EVEN = 0.02;
// The same for teammates, whose bad pairings (two junglers, say) run deeper than the good ones.
const LIMITS = { edges: [-EVEN, EVEN], mates: [-0.035, EVEN] };

// ---- Building the feed (tools/fetch-mlbb.mjs) -----------------------------------------------------

const LANE_NAMES = { Jungling: 'Jungle', Roaming: 'Roam' };
const text = (s, max = 40) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export function heroFrom(record) {
  const d = record?.data;
  const h = d?.hero?.data;
  if (!Number.isInteger(h?.heroid) || !h.name) return null;
  const img = String(d.head || '');
  const lanes = (h.roadsortlabel || []).map((l) => LANE_NAMES[l] || l);
  return {
    id: h.heroid,
    name: text(h.name),
    lanes: LANES.filter((l) => lanes.includes(l)),
    roles: (h.sortlabel || []).map((r) => text(r, 20)).filter(Boolean),
    img: img.startsWith(IMAGES) && IMAGE_PATH.test(img.slice(IMAGES.length)) ? img.slice(IMAGES.length) : '',
  };
}

// One rank's statistics from several time windows, the preferred one first (later ones only add
// what it lacks), for opponents and for teammates: win rates { id: 0.51 }, and pairs
// [[a, b, points × 100]] with a < b. In `edges` the number is how much meeting b lifts a (and
// lowers b); in `mates`, how much playing together lifts them both.
export function rankStats(opponents, teammates = []) {
  const wr = {};
  for (const { data: d } of opponents.flat()) if (!(d.main_heroid in wr) && d.main_hero_win_rate > 0) wr[d.main_heroid] = Math.round(d.main_hero_win_rate * 1e4) / 1e4;
  return { wr, edges: pairs(opponents, -1), mates: pairs(teammates, 1) };
}

// `mirror` is what a pair's number is multiplied by when seen from the other hero.
function pairs(windows, mirror) {
  const found = new Map();
  for (const { data: d } of windows.flat()) {
    for (const s of [...(d.sub_hero || []), ...(d.sub_hero_last || [])]) {
      const v = Math.round(s.increase_win_rate * 1e4);
      if (!Number.isFinite(v) || s.heroid === d.main_heroid) continue;
      const [a, b, e] = s.heroid < d.main_heroid ? [s.heroid, d.main_heroid, v] : [d.main_heroid, s.heroid, mirror * v];
      if (!found.has(`${a}-${b}`)) found.set(`${a}-${b}`, [a, b, e]);
    }
  }
  return [...found.values()];
}

// ---- In the app -----------------------------------------------------------------------------------

// The feed with quick lookups, or null if it isn't one.
export function readFeed(feed) {
  if (!Array.isArray(feed?.heroes) || !feed.stats?.[ALL]) return null;
  const index = (kind) => Object.fromEntries(Object.entries(feed.stats).map(([rank, s]) => [rank, new Map((s[kind] || []).map(([a, b, e]) => [`${a}-${b}`, e / 1e4]))]));
  return { ...feed, maps: { edges: index('edges'), mates: index('mates') }, byId: new Map(feed.heroes.map((h) => [h.id, h])) };
}

// How much another hero moves `hero`'s win rate at a rank: { value, from }, as an enemy
// ('edges') or a teammate ('mates'). Pairs barely differ in direction between ranks, so a gap is
// filled from all ranks, then from the others' average (kept within LIMITS, as it would be
// listed otherwise). `from` is 'rank', 'other' or 'even' (not listed anywhere, counted as 0).
export function edge(data, hero, other, rank = ALL, kind = 'edges') {
  if (hero === other) return { value: 0, from: 'even' };
  const maps = data.maps[kind];
  const [key, sign] = hero < other ? [`${hero}-${other}`, 1] : [`${other}-${hero}`, kind === 'mates' ? 1 : -1];
  const own = maps[rank]?.get(key);
  if (own !== undefined) return { value: sign * own, from: 'rank' };
  const all = maps[ALL].get(key);
  if (all !== undefined) return { value: sign * all, from: 'other' };
  const rest = Object.values(maps).map((m) => m.get(key)).filter((v) => v !== undefined);
  if (!rest.length) return { value: 0, from: 'even' };
  const [low, high] = LIMITS[kind];
  return { value: sign * Math.max(low, Math.min(high, rest.reduce((a, b) => a + b, 0) / rest.length)), from: 'other' };
}

const logit = (p) => Math.log(p / (1 - p));

// The heroes ranked for a draft, best first. `matchup` is the sum of the edges against the
// enemies, `synergy` the same with the teammates, `draft` both; `estimate` is the hero's own win
// rate moved by them (added as odds, so it stays sensible). `by`: 'estimate', or 'draft' to leave
// out how strong the hero is by itself. Heroes already picked by either side are left out.
export function rankPicks(data, heroes, enemies, { mates = [], rank = ALL, by = 'estimate' } = {}) {
  const wrs = data.stats[rank]?.wr || {};
  const sum = (list) => list.reduce((t, v) => t + v.value, 0);
  return [...new Set(heroes)].filter((id) => data.byId.has(id) && !enemies.includes(id) && !mates.includes(id)).map((id) => {
    const base = wrs[id] ?? data.stats[ALL].wr[id] ?? 0.5;
    const versus = enemies.map((e) => ({ id: e, ...edge(data, id, e, rank) }));
    const together = mates.map((m) => ({ id: m, ...edge(data, id, m, rank, 'mates') }));
    const matchup = sum(versus);
    const synergy = sum(together);
    const draft = matchup + synergy;
    const odds = logit(base) + draft / (base * (1 - base));
    return { id, base, versus, together, matchup, synergy, draft, estimate: 1 / (1 + Math.exp(-odds)) };
  }).sort((a, b) => b[by] - a[by] || b.estimate - a.estimate || a.id - b.id);
}

// Why a pick is where it is, in a few words: its biggest reasons for and against.
export function reasons(pick, nameOf) {
  const strongest = (list, sign) => list.filter((v) => v.value * sign >= 0.005).sort((a, b) => sign * (b.value - a.value)).map((v) => nameOf(v.id));
  const say = (words, names, max) => (names.length ? `${words} ${names.slice(0, max).join(', ')}` : '');
  const max = pick.versus.length && pick.together.length ? 1 : 2;
  const text = [
    say('good into', strongest(pick.versus, 1), max), say('good with', strongest(pick.together, 1), max),
    say('weak to', strongest(pick.versus, -1), max), say('poor with', strongest(pick.together, -1), max),
  ].filter(Boolean).join('; ');
  return text && text[0].toUpperCase() + text.slice(1);
}

// The lanes someone plays a hero in: the ones they set, or else the hero's usual ones.
export const lanesOf = (hero, mine = {}) => (mine[hero.id]?.length ? mine[hero.id] : hero.lanes);

// Turns a lane on or off for a hero, keeping lane order and at least one lane.
export function toggleLane(hero, lane, mine = {}) {
  const now = lanesOf(hero, mine);
  const next = LANES.filter((l) => (l === lane ? !now.includes(l) : now.includes(l)));
  if (!next.length) return mine;
  const { [hero.id]: _, ...rest } = mine;
  return next.join() === hero.lanes.join() ? rest : { ...rest, [hero.id]: next };
}

// Brings saved choices up to date. The first version kept a list of heroes per lane; now there's
// one list, and heroes start in their usual lanes. The lane a hero was listed under isn't kept:
// people put everyone they play under a single lane. The version after that did keep it, so
// lanes saved without `v: 2` are dropped, once.
export function upgrade(saved) {
  if (saved.v === 2) return saved;
  const { pools, ...rest } = saved;
  const heroes = Array.isArray(rest.heroes) ? rest.heroes : [...new Set(Object.values(pools || {}).flat())];
  return { ...rest, v: 2, heroes, lanes: {}, lane: '' };
}

const norm = (s) => s.toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '');

// Heroes by name ("lapu", "yisun", "xborg") and lane, in name order; names that start with it first.
export function findHeroes(heroes, query = '', lane = '') {
  const q = norm(query);
  return heroes.filter((h) => (!lane || h.lanes.includes(lane)) && norm(h.name).includes(q))
    .sort((a, b) => (norm(b.name).startsWith(q) ? 1 : 0) - (norm(a.name).startsWith(q) ? 1 : 0) || a.name.localeCompare(b.name));
}

export const points = (v) => `${v < 0 ? '−' : '+'}${Math.abs(v * 100).toFixed(1)}`;
