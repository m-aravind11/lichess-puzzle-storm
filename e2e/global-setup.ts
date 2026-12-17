import { readFileSync, rmSync } from 'node:fs';
import { createClient } from '@libsql/client';
import { runMigrations } from '../server/migrations.js';
import type { PuzzleData } from '../src/puzzle.js';
import { E2E_DB } from '../playwright.config.js';

export default async function globalSetup() {
  for (const suffix of ['', '-wal', '-shm']) rmSync(E2E_DB + suffix, { force: true });
  const db = createClient({ url: `file:${E2E_DB}` });
  await runMigrations(db);
  const { puzzles }: { puzzles: PuzzleData[] } = JSON.parse(
    readFileSync(new URL('../test/fixtures/puzzles.json', import.meta.url), 'utf8'),
  );
  // Three copies so a narrowed rating range still has enough puzzles for a full storm.
  const rows = [0, 1, 2].flatMap((copy) => puzzles.map((p) => ({ ...p, id: `${p.id}-${copy}` })));
  await db.batch(
    rows.map((p, i) => ({
      sql: `INSERT INTO puzzles (id, fen, moves, rating, rating_deviation, popularity, nb_plays, themes, rand)
            VALUES (?, ?, ?, ?, 80, 90, 1000, '', ?)`,
      args: [p.id, p.fen, p.moves.join(' '), p.rating, i * 1000],
    })),
    'write',
  );
  db.close();
}
