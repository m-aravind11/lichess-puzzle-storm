import type { Client } from '@libsql/client';

const MIGRATIONS: { id: string; sql: string[] }[] = [
  {
    id: '001_init',
    sql: [
      `CREATE TABLE puzzles (
        id TEXT PRIMARY KEY,
        fen TEXT NOT NULL,
        moves TEXT NOT NULL,
        rating INTEGER NOT NULL,
        rating_deviation INTEGER NOT NULL,
        popularity INTEGER NOT NULL,
        nb_plays INTEGER NOT NULL,
        themes TEXT NOT NULL,
        rand INTEGER NOT NULL
      )`,
      // Storm creation reads a slice by rand instead of scanning the table.
      `CREATE INDEX puzzles_rand ON puzzles (rand)`,
      `CREATE TABLE storms (
        code TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        seed INTEGER NOT NULL,
        puzzles TEXT NOT NULL,
        duration_sec INTEGER NOT NULL,
        join_window_sec INTEGER NOT NULL,
        starts_at INTEGER,
        created_at INTEGER NOT NULL
      )`,
      `CREATE TABLE players (
        id TEXT PRIMARY KEY,
        storm_code TEXT NOT NULL,
        name TEXT NOT NULL,
        name_key TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        joined_at INTEGER NOT NULL,
        started_at INTEGER,
        next_index INTEGER NOT NULL DEFAULT 0,
        solved INTEGER NOT NULL DEFAULT 0,
        mistakes INTEGER NOT NULL DEFAULT 0,
        skipped INTEGER NOT NULL DEFAULT 0,
        best_rating INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        UNIQUE (storm_code, name_key)
      )`,
    ],
  },
  {
    id: '002_player_identity',
    sql: [
      // Slack user id, or guest:<name> for admin invites; one player per person per storm.
      'ALTER TABLE players ADD COLUMN user_id TEXT',
      'CREATE UNIQUE INDEX players_storm_user ON players (storm_code, user_id)',
    ],
  },
];

export async function runMigrations(db: Client): Promise<string[]> {
  await db.execute('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const done = new Set((await db.execute('SELECT id FROM schema_migrations')).rows.map((r) => String(r.id)));
  const applied: string[] = [];
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    await db.batch(
      [...m.sql, { sql: 'INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)', args: [m.id, Date.now()] }],
      'write',
    );
    applied.push(m.id);
  }
  return applied;
}
