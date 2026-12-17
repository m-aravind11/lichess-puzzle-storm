#!/usr/bin/env node
// Loads quality-filtered Lichess puzzles into Turso (TURSO_DATABASE_URL / TURSO_AUTH_TOKEN).
// Usage: npm run import-puzzles -- --in data/puzzles-sample.csv   ('--in -' reads stdin)

import { createClient } from '@libsql/client';
import { runMigrations } from '../server/migrations.ts';
import { parseArgs, readPuzzleCsv } from './csv.mjs';

const ROWS_PER_INSERT = 400;
const INSERTS_PER_REQUEST = 5;

const args = parseArgs();
const db = createClient({
  url: process.env.TURSO_DATABASE_URL || 'file:data/local.db',
  authToken: process.env.TURSO_AUTH_TOKEN,
});

// FNV-1a of the id, so re-imports keep each puzzle's rand and storm seeds stay reproducible.
function rand(id) {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193);
  return h >>> 1;
}

const applied = await runMigrations(db);
if (applied.length) console.log(`migrations applied: ${applied.join(', ')}`);

const insert = (rows) => ({
  sql: `INSERT OR REPLACE INTO puzzles (id, fen, moves, rating, rating_deviation, popularity, nb_plays, themes, rand)
        VALUES ${rows.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
  args: rows.flatMap((p) => [p.id, p.fen, p.moves.join(' '), p.rating, p.ratingDeviation, p.popularity, p.plays, p.themes, rand(p.id)]),
});

let rows = [];
let statements = [];
let total = 0;
const flush = async () => {
  if (rows.length) statements.push(insert(rows));
  rows = [];
  if (!statements.length) return;
  await db.batch(statements, 'write');
  statements = [];
  process.stdout.write(`\rimported ${total}`);
};

for await (const p of readPuzzleCsv(args.in ?? 'data/puzzles-sample.csv', args)) {
  rows.push(p);
  total++;
  if (rows.length === ROWS_PER_INSERT) {
    statements.push(insert(rows));
    rows = [];
    if (statements.length === INSERTS_PER_REQUEST) await flush();
  }
}
await flush();
console.log(`\ndone: ${total} puzzles`);
