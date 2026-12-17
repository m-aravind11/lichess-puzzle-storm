import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
// @ts-expect-error plain JS module
import { readPuzzleCsv } from '../scripts/csv.mjs';

const HEADER = 'PuzzleId,FEN,Moves,Rating,RatingDeviation,Popularity,NbPlays,Themes,GameUrl,OpeningTags';
const row = (id: string, moves: string, rd = 75, popularity = 95, plays = 1000) =>
  `${id},6k1/8/8/8/8/8/8/R5K1 b - - 0 1,${moves},1500,${rd},${popularity},${plays},mate mateIn1,https://lichess.org/x,`;

async function read(rows: string[], args = {}) {
  const path = join(mkdtempSync(join(tmpdir(), 'csv-')), 'p.csv');
  writeFileSync(path, [HEADER, ...rows].join('\n'));
  const out = [];
  for await (const p of readPuzzleCsv(path, args)) out.push(p);
  return out;
}

test('parses kept rows into puzzles', async () => {
  const [p] = await read([row('aaaaa', 'g8h8 a1a8')]);
  assert.deepEqual(p, {
    id: 'aaaaa',
    fen: '6k1/8/8/8/8/8/8/R5K1 b - - 0 1',
    moves: ['g8h8', 'a1a8'],
    rating: 1500,
    ratingDeviation: 75,
    popularity: 95,
    plays: 1000,
    themes: 'mate mateIn1',
  });
});

test('drops long, unpopular, rarely played and uncertain puzzles', async () => {
  const kept = await read([
    row('keep1', 'a b c d e f g'),
    row('long1', 'a b c d e f g h i'),
    row('unpop', 'a b', 75, 79),
    row('rare1', 'a b', 75, 95, 299),
    row('unsur', 'a b', 91),
  ]);
  assert.deepEqual(kept.map((p) => p.id), ['keep1']);
});

test('filters are adjustable', async () => {
  const kept = await read([row('long1', 'a b c d e f g h i')], { 'max-player-moves': '4' });
  assert.equal(kept.length, 1);
});
