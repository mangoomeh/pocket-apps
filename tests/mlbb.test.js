import { test } from 'node:test';
import assert from 'node:assert/strict';
import { heroFrom, rankStats, readFeed, edge, rankPicks, rankBans, ratesOf, teamNeeds, adds, tipsFor, reasons, findHeroes, lanesOf, toggleLane, upgrade, points, IMAGES, EVEN } from '../src/mlbb.js';

const rec = (id, wr, best = [], worst = []) => {
  const list = (xs) => xs.map(([heroid, increase_win_rate]) => ({ heroid, increase_win_rate }));
  return { data: { main_heroid: id, main_hero_win_rate: wr, sub_hero: list(best), sub_hero_last: list(worst) } };
};

test('heroes keep their lanes and roles, and only pictures from the expected place', () => {
  const r = { data: { head: `${IMAGES}gms/image/a1.jpg`, hero: { data: { heroid: 7, name: ' Alucard ', roadsortlabel: ['Jungling', 'Exp Lane', ''], sortlabel: ['Fighter', ''] } } } };
  assert.deepEqual(heroFrom(r), { id: 7, name: 'Alucard', lanes: ['Exp Lane', 'Jungle'], roles: ['Fighter'], dmg: '', cc: false, tips: {}, img: 'gms/image/a1.jpg' });
  assert.equal(heroFrom({ data: { ...r.data, head: 'https://evil.example/x.jpg' } }).img, '');
  assert.equal(heroFrom({ data: { ...r.data, head: `${IMAGES}gms/image/a"onerror=1` } }).img, '');
  assert.equal(heroFrom({}), null);
  const more = heroFrom({ data: { hero: { data: { heroid: 8, name: 'B', speciality: ['Crowd Control'], heroskilllist: [{ skilldesc: 'deals <b>Magic</b> Damage, then Magic Damage' }] } }, relation: { strong: { desc: 'Beats Miya', target_hero_id: [1, 0] }, weak: { desc: '', target_hero_id: [2] } } } });
  assert.deepEqual([more.dmg, more.cc, more.tips], ['M', true, { strong: { ids: [1], text: 'Beats Miya' } }]);
});

test('edges are kept once per pair, from the preferred window first', () => {
  // Hero 3 does 4 points better when it meets hero 1; hero 1's list and hero 3's say the same.
  const s = rankStats([[rec(1, 0.5, [[3, 0.04]]), rec(3, 0.52, [], [[1, -0.04]])], [rec(1, 0.6, [[3, 0.09], [2, 0.01]])]]);
  assert.deepEqual(s.wr, { 1: 0.5, 3: 0.52 });
  const often = rec(1, 0.5);
  Object.assign(often.data, { main_hero_appearance_rate: 0.012, main_hero_ban_rate: 0.4 });
  assert.deepEqual(rankStats([[often]]).rates, { 1: [0.12, 0.4] }, 'picks are shares of ten a match');
  assert.deepEqual(s.edges, [[1, 3, -400], [1, 2, -100]]);
  const t = rankStats([[rec(1, 0.5)]], [[rec(1, 0.9, [[3, 0.04]]), rec(3, 0.9, [[1, 0.04]], [[2, -0.05]])]]);
  assert.deepEqual([t.wr, t.edges, t.mates], [{ 1: 0.5 }, [], [[1, 3, 400], [2, 3, -500]]], 'teammates: the same both ways');
});

const hero = (id, name, lanes = ['Gold Lane']) => ({ id, name, lanes, roles: [], img: '' });
const feed = readFeed({
  heroes: [hero(1, 'Miya'), hero(2, 'Yi Sun-shin', ['Jungle']), hero(3, 'X.Borg', ['Exp Lane']), hero(4, 'Layla')],
  stats: {
    101: { wr: { 1: 0.5, 2: 0.48, 3: 0.55, 4: 0.525 }, edges: [[1, 3, 300]], mates: [[1, 2, 600], [2, 4, -900]] },
    7: { wr: { 1: 0.49 }, edges: [[1, 2, 500], [2, 3, 400]], mates: [[1, 4, -1200]] },
    9: { wr: { 1: 0.45 }, edges: [[2, 3, 600], [1, 3, 700]] },
  },
});

test('an edge is mirrored, and gaps are filled from other ranks', () => {
  assert.deepEqual(edge(feed, 1, 3), { value: 0.03, from: 'rank' });
  assert.deepEqual(edge(feed, 3, 1), { value: -0.03, from: 'rank' });
  assert.deepEqual(edge(feed, 1, 3, '7'), { value: 0.03, from: 'other' }, 'all ranks fills in');
  assert.deepEqual(edge(feed, 3, 1, '9'), { value: -0.07, from: 'rank' });
  assert.deepEqual(edge(feed, 3, 2), { value: -EVEN, from: 'other' }, 'other ranks, held to about even');
  assert.deepEqual(edge(feed, 4, 1), { value: 0, from: 'even' });
  assert.equal(readFeed({}), null);
});

test('picks are ranked by win rate against the team, or by matchup alone', () => {
  const none = rankPicks(feed, [1, 3, 4], []);
  assert.deepEqual(none.map((p) => p.id), [3, 4, 1], 'no enemies yet: by win rate');
  assert.ok(Math.abs(none[0].estimate - 0.55) < 1e-9);
  const vs3 = rankPicks(feed, [1, 4, 4, 3, 99], [3]);
  assert.deepEqual(vs3.map((p) => p.id), [1, 4], 'the enemy’s hero, repeats and unknown heroes are dropped');
  assert.ok(Math.abs(vs3[0].estimate - 0.53) < 0.001, `${vs3[0].estimate}`);
  const strong = rankPicks(feed, [1, 4], [3], { rank: '9' });
  assert.deepEqual(strong.map((p) => p.id), [4, 1], '45% + 7 is just under 52.5%');
  assert.deepEqual(rankPicks(feed, [1, 4], [3], { rank: '9', by: 'draft' }).map((p) => p.id), [1, 4]);
});

test('finding heroes, and how points read', () => {
  assert.deepEqual(findHeroes(feed.heroes, 'yisun').map((h) => h.id), [2]);
  assert.deepEqual(findHeroes(feed.heroes, 'x.b').map((h) => h.id), [3]);
  assert.deepEqual(findHeroes(feed.heroes, '', 'Gold Lane').map((h) => h.name), ['Layla', 'Miya']);
  assert.equal(points(0.034), '+3.4');
  assert.equal(points(-0.0125), '−1.3');
});

test('the lanes you play a hero in, and lists from the first version', () => {
  const h = { id: 5, lanes: ['Exp Lane', 'Jungle'] };
  assert.deepEqual(lanesOf(h), ['Exp Lane', 'Jungle']);
  const gold = toggleLane(h, 'Gold Lane', {});
  assert.deepEqual(gold, { 5: ['Exp Lane', 'Jungle', 'Gold Lane'] });
  assert.deepEqual(lanesOf(h, gold), gold[5]);
  assert.deepEqual(toggleLane(h, 'Gold Lane', gold), {}, 'back to the usual lanes');
  assert.deepEqual(toggleLane(h, 'Roam', { 5: ['Roam'] }), { 5: ['Roam'] }, 'the last lane stays');
  // Everyone listed under Mid: they go to their usual lanes, not all to Mid.
  const v2 = { v: 2, rank: '7', heroes: [1, 5], lanes: {}, lane: '' };
  assert.deepEqual(upgrade({ rank: '7', lane: 'Mid Lane', pools: { 'Mid Lane': [1, 5], Roam: [5] } }), v2);
  assert.deepEqual(upgrade({ rank: '7', lane: 'Mid Lane', heroes: [1, 5], lanes: { 1: ['Mid Lane'], 5: ['Mid Lane'] } }), v2, 'already converted wrongly');
  const set = { ...v2, lanes: { 5: ['Roam'] }, lane: 'Roam' };
  assert.deepEqual(upgrade(set), set, 'lanes set since then stay');
});

test('teammates count too', () => {
  assert.deepEqual(edge(feed, 2, 1, '101', 'mates'), { value: 0.06, from: 'rank' });
  assert.deepEqual(edge(feed, 1, 2, '9', 'mates'), { value: 0.06, from: 'other' }, 'the same from both sides');
  assert.deepEqual(edge(feed, 4, 1, '101', 'mates'), { value: -0.035, from: 'other' });
  const picks = rankPicks(feed, [1, 2, 4], [3], { mates: [2] });
  assert.deepEqual(picks.map((p) => p.id), [1, 4], 'a teammate’s hero is taken');
  assert.ok(Math.abs(picks[0].draft - 0.09) < 1e-9 && Math.abs(picks[0].synergy - 0.06) < 1e-9);
  assert.ok(Math.abs(picks[0].estimate - 0.589) < 0.001, `${picks[0].estimate}`);
  const nameOf = (id) => feed.byId.get(id).name;
  assert.equal(reasons(picks[0], nameOf), 'Good into X.Borg; good with Yi Sun-shin');
  assert.equal(reasons(picks[1], nameOf), 'Poor with Yi Sun-shin');
  assert.equal(reasons(rankPicks(feed, [4], [3])[0], nameOf), '');
});

test('bans: who hurts your heroes, is strong and gets picked', () => {
  const f = readFeed({ heroes: [1, 2, 3, 4, 5].map((id) => hero(id, `H${id}`)), stats: { 101: {
    wr: { 1: 0.5, 2: 0.5, 3: 0.55, 4: 0.55, 5: 0.45 }, rates: { 2: [0.1, 0], 3: [0.1, 0], 4: [0.1, 0.5], 5: [0.3, 0] }, edges: [[1, 2, -800], [1, 5, 300]], mates: [] } } });
  const ids = (list) => list.map((b) => b.id);
  assert.deepEqual(ids(rankBans(f, [])), [4, 3], 'nobody chosen: strong heroes, a banned one being picked more when open');
  const mine = rankBans(f, [1]);
  assert.deepEqual(ids(mine), [4, 2, 3], 'the one that takes 8 points off yours comes in');
  assert.ok(Math.abs(mine[1].harm - 0.08) < 1e-9);
  assert.deepEqual(ids(rankBans(f, [1, 3], { gone: [4], protect: [1] })), [2], 'your own heroes and gone ones are left out');
  assert.deepEqual(ratesOf(f, 4, '9'), { pick: 0.1, ban: 0.5 });
  assert.equal(ratesOf(feed, 1), null, 'feeds from before there were rates');
});

test('what the team lacks, and tips the numbers agree with', () => {
  const h = (id, roles, dmg, cc, tips = {}) => ({ ...hero(id, `H${id}`), roles, dmg, cc, tips });
  const f = readFeed({ heroes: [h(1, ['Mage'], 'M', false, { strong: { ids: [3, 4], text: 'one beats three and four' } }), h(2, ['Marksman'], 'P', false), h(3, ['Tank'], 'MP', true), h(4, ['Mage'], 'M', false, { weak: { ids: [2], text: 'two beats four' } })],
    stats: { 101: { wr: {}, edges: [[1, 3, 400], [1, 4, -400], [2, 4, 300]], mates: [] } } });
  assert.deepEqual(teamNeeds(f, [2]), [], 'too early to say');
  const needs = teamNeeds(f, [1, 4]);
  assert.deepEqual(needs, ['a tank', 'crowd control', 'physical damage']);
  assert.deepEqual(adds(f.byId.get(3), needs), ['a tank', 'crowd control'], 'a tank isn’t the team’s damage');
  assert.deepEqual(adds(f.byId.get(2), needs), ['physical damage']);
  assert.deepEqual(teamNeeds(feed, [1, 2]), [], 'feeds from before there were damage types');
  assert.deepEqual(tipsFor(f, 1, [3, 4]), [{ id: 3, good: true, text: 'one beats three and four' }], 'not the one the numbers contradict');
  assert.deepEqual(tipsFor(f, 3, [1]), [{ id: 1, good: false, text: 'one beats three and four' }]);
  assert.deepEqual(tipsFor(f, 2, [4]), [{ id: 4, good: true, text: 'two beats four' }], 'from the other hero’s page');
});
