import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { pickSet, type Candidate } from '../server/select.ts';

const candidates: Candidate[] = JSON.parse(readFileSync(new URL('./fixtures/puzzles.json', import.meta.url), 'utf8')).puzzles;
const opts = { seed: 3, count: 40, minRating: 700, maxRating: 2400 };

test('same seed and pool give the same set, whatever the input order', () => {
  const shuffled = [...candidates].reverse();
  assert.deepEqual(pickSet(shuffled, opts).map((p) => p.id), pickSet(candidates, opts).map((p) => p.id));
});

test('different seeds give different sets', () => {
  assert.notDeepEqual(pickSet(candidates, opts).map((p) => p.id), pickSet(candidates, { ...opts, seed: 4 }).map((p) => p.id));
});

test('the set ramps from easy to hard with no repeats', () => {
  const set = pickSet(candidates, opts);
  assert.equal(new Set(set.map((p) => p.id)).size, set.length);
  const firstQuarter = set.slice(0, 10).reduce((s, p) => s + p.rating, 0) / 10;
  const lastQuarter = set.slice(-10).reduce((s, p) => s + p.rating, 0) / 10;
  assert.ok(firstQuarter + 500 < lastQuarter, `${firstQuarter} vs ${lastQuarter}`);
  assert.ok(set[0].rating < 1000);
});

test('a single-puzzle set and an exhausted pool', () => {
  assert.equal(pickSet(candidates, { ...opts, count: 1 }).length, 1);
  assert.throws(() => pickSet(candidates.slice(0, 5), { ...opts, count: 6 }), /No puzzle left/);
  assert.throws(() => pickSet([], opts), /No puzzle left/);
});
