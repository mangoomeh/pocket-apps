// Fetches hero win rates and matchups from Moonton's statistics service (the one behind the
// hero rankings on mobilelegends.com) and writes the feed the Hero Picks app reads:
//   node tools/fetch-mlbb.mjs out/mlbb.json
// About 40 requests a day, one at a time with a pause between them.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { RANKS, heroFrom, rankStats } from '../src/mlbb.js';

const API = 'https://api.gms.moontontech.com/api/gms/source/2669606/';
const HEROES = 2756564;
const WINDOWS = [2756569, 2756565, 2756570]; // the past 7, 15 and 30 days
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function records(source, filters = []) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(API + source, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'pocket-apps hero feed (github.com/mangoomeh/pocket-apps)' },
        body: JSON.stringify({ pageSize: 300, pageIndex: 1, filters, sorts: [] }),
        signal: AbortSignal.timeout(30000),
      });
      const list = (await res.json())?.data?.records;
      if (!res.ok || !list?.length) throw new Error(`${res.status}, no records`);
      return list;
    } catch (e) {
      if (attempt === 3) throw new Error(`${source}: ${e.message}`);
      await pause(3000 * attempt);
    } finally {
      await pause(500);
    }
  }
}

const out = process.argv[2] || 'out/mlbb.json';
const heroes = (await records(HEROES)).map(heroFrom).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
const stats = {};
for (const { id } of RANKS) {
  const sides = [[], []]; // match_type 0 is opponents, 1 is teammates
  for (const type of [0, 1]) for (const w of WINDOWS) sides[type].push(await records(w, [{ field: 'bigrank', operator: 'eq', value: id }, { field: 'match_type', operator: 'eq', value: type }]));
  stats[id] = rankStats(...sides);
}
// Don't replace a good feed with a broken one.
if (heroes.length < 120 || Object.values(stats).some((s) => s.edges.length < 500 || s.mates.length < 500 || Object.keys(s.wr).length < 100)) {
  console.error('The data looks incomplete; not writing the feed.');
  process.exit(1);
}
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ source: 'Moonton', fetchedAt: new Date().toISOString(), heroes, stats }));
console.log(`Wrote ${heroes.length} heroes, ${Object.values(stats).map((s) => s.edges.length).join('/')} matchups, ${Object.values(stats).map((s) => s.mates.length).join('/')} pairings to ${out}`);
