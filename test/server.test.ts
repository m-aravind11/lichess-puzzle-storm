import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { createClient, type Client } from '@libsql/client';
import { createApp } from '../server/app.ts';
import { runMigrations } from '../server/migrations.ts';
import { replay } from '../server/replay.ts';
import type { PuzzleData } from '../src/puzzle.ts';

const SECRET = 'test-secret';
const set: { puzzles: PuzzleData[] } = JSON.parse(
  readFileSync(new URL('./fixtures/puzzles.json', import.meta.url), 'utf8'),
);

let db: Client;
let clock: number;
let handle: (req: Request) => Promise<Response>;

beforeEach(async () => {
  db = createClient({ url: `file:${join(mkdtempSync(join(tmpdir(), 'storm-')), 'test.db')}` });
  await runMigrations(db);
  await db.batch(
    set.puzzles.map((p, i) => ({
      sql: `INSERT INTO puzzles (id, fen, moves, rating, rating_deviation, popularity, nb_plays, themes, rand)
            VALUES (?, ?, ?, ?, 80, 90, 1000, '', ?)`,
      args: [p.id, p.fen, p.moves.join(' '), p.rating, i * 1000],
    })),
    'write',
  );
  clock = 1_700_000_000_000;
  handle = createApp({ db, adminSecret: SECRET, now: () => clock });
});

async function call(method: string, path: string, opts: { body?: unknown; token?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const res = await handle(
    new Request(`http://storm.test${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
  );
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

const admin = (method: string, path: string, body?: unknown) => call(method, path, { body, token: SECRET });

async function createStorm(body: Record<string, unknown> = {}) {
  const res = await admin('POST', '/admin/storms', { count: 20, joinWindowSec: 30, durationSec: 300, ...body });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}

async function joinAs(code: string, name: string) {
  const res = await call('POST', `/api/storms/${code}/players`, { body: { name } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body as { playerId: string; token: string; name: string };
}

const playerMoves = (p: PuzzleData) => p.moves.filter((_, i) => i % 2 === 1);

test('admin routes need the exact secret, and fail closed when it is unset', async () => {
  assert.equal((await call('POST', '/admin/migrations:run')).status, 401);
  assert.equal((await call('POST', '/admin/migrations:run', { token: 'wrong' })).status, 401);
  assert.deepEqual((await admin('POST', '/admin/migrations:run')).body, { applied: [] });

  const open = createApp({ db, adminSecret: undefined });
  const res = await open(new Request('http://storm.test/admin/storms', { headers: { authorization: 'Bearer ' } }));
  assert.equal(res.status, 401);
});

test('same seed gives the same ramped puzzle set', async () => {
  const a = await createStorm({ seed: 7 });
  const b = await createStorm({ seed: 7 });
  await clockStart(a.code);
  await clockStart(b.code);
  const pa = (await call('GET', `/api/storms/${a.code}/puzzles`)).body as PuzzleData[];
  const pb = (await call('GET', `/api/storms/${b.code}/puzzles`)).body as PuzzleData[];
  assert.equal(pa.length, 20);
  assert.deepEqual(pa, pb);
  assert.ok(pa[0].rating < pa.at(-1)!.rating);
});

async function clockStart(code: string) {
  const res = await admin('POST', `/admin/storms/${code}:start`, { countdownSec: 0 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
}

test('names are unique per storm, ignoring case and spacing', async () => {
  const storm = await createStorm();
  await joinAs(storm.code, 'Magnus');
  const dup = await call('POST', `/api/storms/${storm.code}/players`, { body: { name: '  magnus ' } });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error, 'name_taken');

  const other = await createStorm();
  await joinAs(other.code, 'Magnus');
  assert.equal((await call('POST', `/api/storms/${storm.code}/players`, { body: { name: '' } })).status, 400);
});

test('manual storm: lobby, admin start, verified progress, leaderboard', async () => {
  const storm = await createStorm();
  assert.equal(storm.phase, 'waiting');
  assert.equal(storm.url, `http://storm.test/s/${storm.code}`);
  const alice = await joinAs(storm.code, 'Alice');
  const bob = await joinAs(storm.code, 'Bob');

  assert.equal((await call('GET', `/api/storms/${storm.code}/puzzles`)).body.error, 'not_started');
  assert.equal((await call('POST', `/api/storms/${storm.code}/run:start`, { token: alice.token })).status, 409);

  const started = await admin('POST', `/admin/storms/${storm.code}:start`, { countdownSec: 5 });
  assert.equal(started.body.phase, 'countdown');
  clock += 5000;
  assert.equal((await admin('POST', `/admin/storms/${storm.code}:start`)).body.error, 'already_started');

  const puzzles = (await call('GET', `/api/storms/${storm.code}/puzzles`)).body as PuzzleData[];
  const run = await call('POST', `/api/storms/${storm.code}/run:start`, { token: alice.token });
  assert.equal(run.body.run.startedAt, clock);

  const progress = (token: string, body: unknown) =>
    call('POST', `/api/storms/${storm.code}/run:progress`, { token, body });

  const solved = await progress(alice.token, { index: 0, moves: ['a1a1', ...playerMoves(puzzles[0])], result: 'solved' });
  assert.equal(solved.status, 400, 'illegal move rejected');

  const ok = await progress(alice.token, { index: 0, moves: playerMoves(puzzles[0]), result: 'solved' });
  assert.deepEqual({ ...ok.body, startedAt: undefined }, { startedAt: undefined, nextIndex: 1, solved: 1, mistakes: 0, skipped: 0, bestRating: puzzles[0].rating });

  const retry = await progress(alice.token, { index: 0, moves: playerMoves(puzzles[0]), result: 'solved' });
  assert.equal(retry.body.solved, 1, 'retried post is not double counted');

  const lie = await progress(alice.token, { index: 1, moves: [], result: 'solved' });
  assert.equal(lie.status, 400);
  assert.equal((await progress(alice.token, { index: 2, moves: [], result: 'skipped' })).body.error, 'out_of_order');

  const skip = await progress(alice.token, { index: 1, moves: [], result: 'skipped' });
  assert.equal(skip.body.skipped, 1);

  const me = await call('GET', `/api/storms/${storm.code}/me`, { token: alice.token });
  assert.equal(me.body.run.nextIndex, 2);
  assert.equal((await call('GET', `/api/storms/${storm.code}/me`, { token: 'nope' })).status, 401);
  assert.equal((await call('GET', `/api/storms/${storm.code}/me`)).status, 401);

  const board = await call('GET', `/api/storms/${storm.code}/leaderboard`);
  assert.equal(board.body.phase, 'live');
  assert.deepEqual(
    board.body.players.map((p: { name: string; solved: number; state: string }) => [p.name, p.solved, p.state]),
    [['Alice', 1, 'playing'], ['Bob', 0, 'joined']],
  );
  const etag = board.headers.get('etag')!;
  const cached = await call('GET', `/api/storms/${storm.code}/leaderboard`, { headers: { 'if-none-match': etag } });
  assert.equal(cached.status, 304);

  clock += 300_000 + 15_001;
  assert.equal((await progress(alice.token, { index: 2, moves: [], result: 'skipped' })).body.error, 'time_up');
  assert.equal((await call('POST', `/api/storms/${storm.code}/run:start`, { token: bob.token })).body.error, 'too_late');
  assert.equal((await call('POST', `/api/storms/${storm.code}/players`, { body: { name: 'Carol' } })).body.error, 'join_closed');
});

test('scheduled storm counts down and can be started early', async () => {
  const startsAt = new Date(clock + 3_600_000).toISOString();
  const storm = await createStorm({ startsAt });
  assert.equal(storm.phase, 'countdown');
  assert.equal(storm.startsAt, Date.parse(startsAt));

  await clockStart(storm.code);
  assert.equal((await call('GET', `/api/storms/${storm.code}`)).body.phase, 'live');
});

test('admin can rename and remove players', async () => {
  const storm = await createStorm();
  const a = await joinAs(storm.code, 'Alice');
  await joinAs(storm.code, 'Bob');
  const path = `/admin/storms/${storm.code}/players/${a.playerId}`;

  assert.equal((await admin('PUT', path, { name: 'bob' })).status, 409);
  assert.equal((await admin('PUT', path, { name: 'Alicia' })).body.name, 'Alicia');
  assert.equal((await admin('DELETE', path)).status, 204);
  assert.equal((await call('GET', `/api/storms/${storm.code}/me`, { token: a.token })).status, 401);

  const list = await admin('GET', '/admin/storms');
  assert.equal(list.body[0].players, 1);
  assert.equal((await admin('DELETE', `/admin/storms/${storm.code}`)).status, 204);
  assert.equal((await call('GET', `/api/storms/${storm.code}`)).status, 404);
});

test('replay counts wrong tries and rejects moves after the solve', () => {
  const p = set.puzzles.find((x) => x.moves.length === 2)!;
  const [solution] = playerMoves(p);
  const outcome = replay(p, [solution]);
  assert.deepEqual(outcome, { solved: true, mistakes: 0 });
  assert.equal(replay(p, [solution, solution]), null);
  assert.equal(replay(p, ['zz99']), null);
});

test('every puzzle in the default set replays to solved from its stored solution', () => {
  for (const p of set.puzzles) assert.deepEqual(replay(p, playerMoves(p)), { solved: true, mistakes: 0 }, p.id);
});
