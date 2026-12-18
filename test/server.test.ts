import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { createClient, type Client } from '@libsql/client';
import { createApp, type SlackConfig } from '../server/app.ts';
import { signInvite } from '../server/invite.ts';
import { runMigrations } from '../server/migrations.ts';
import { replay } from '../server/replay.ts';
import { makeUci } from 'chessops/util';
import { Puzzle, type PuzzleData } from '../src/puzzle.ts';

const SECRET = 'test-secret';
const INVITE_SECRET = 'invite-secret';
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
  handle = createApp({ db, adminSecret: SECRET, inviteSecret: INVITE_SECRET, now: () => clock });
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

const inviteFor = (code: string, name: string, userId = `U-${name}`, ttlSec = 3600, secret = INVITE_SECRET) =>
  signInvite(secret, { code, userId, name, expiresAt: Math.floor(clock / 1000) + ttlSec });

const joinWith = (code: string, invite: unknown) => call('POST', `/api/storms/${code}/players`, { body: { invite } });

async function joinAs(code: string, name: string, userId?: string) {
  const res = await joinWith(code, inviteFor(code, name, userId));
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
  const dup = await joinWith(storm.code, inviteFor(storm.code, '  magnus ', 'U-other'));
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error, 'name_taken');

  const other = await createStorm();
  await joinAs(other.code, 'Magnus');
  assert.equal((await joinWith(storm.code, inviteFor(storm.code, '', 'U-blank'))).status, 400);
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
  assert.equal((await joinWith(storm.code, inviteFor(storm.code, 'Carol'))).body.error, 'join_closed');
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

async function liveStorm(body: Record<string, unknown> = {}) {
  const storm = await createStorm(body);
  await clockStart(storm.code);
  const puzzles = (await call('GET', `/api/storms/${storm.code}/puzzles`)).body as PuzzleData[];
  return { code: storm.code as string, puzzles };
}

async function startedPlayer(code: string, name: string) {
  const p = await joinAs(code, name);
  assert.equal((await call('POST', `/api/storms/${code}/run:start`, { token: p.token })).status, 200);
  return p;
}

const progress = (code: string, token: string, body: unknown) =>
  call('POST', `/api/storms/${code}/run:progress`, { token, body });

function wrongMove(p: PuzzleData): string {
  const puzzle = new Puzzle(p);
  puzzle.playSetupMove();
  const solution = p.moves[1];
  for (const [from, dests] of puzzle.pos.allDests()) {
    for (const to of dests) {
      const uci = makeUci({ from, to });
      const after = puzzle.pos.clone();
      after.play({ from, to });
      if (uci !== solution && !after.isCheckmate() && puzzle.pos.board.get(from)?.role !== 'pawn') return uci;
    }
  }
  throw new Error(`no wrong move for ${p.id}`);
}

test('a player token only works in the storm it was issued for', async () => {
  const a = await liveStorm();
  const b = await liveStorm();
  const alice = await joinAs(a.code, 'Alice');
  assert.equal((await call('GET', `/api/storms/${b.code}/me`, { token: alice.token })).status, 401);
  assert.equal((await call('POST', `/api/storms/${b.code}/run:start`, { token: alice.token })).status, 401);
});

test('run:start is idempotent and keeps the first start time', async () => {
  const { code } = await liveStorm();
  const p = await joinAs(code, 'Alice');
  const first = await call('POST', `/api/storms/${code}/run:start`, { token: p.token });
  clock += 10_000;
  const again = await call('POST', `/api/storms/${code}/run:start`, { token: p.token });
  assert.equal(again.body.run.startedAt, first.body.run.startedAt);
});

test('a late joiner inside the join window still gets a run', async () => {
  const { code } = await liveStorm();
  clock += 29_000;
  const late = await joinAs(code, 'Late');
  const run = await call('POST', `/api/storms/${code}/run:start`, { token: late.token });
  assert.equal(run.body.run.startedAt, clock);
});

test('progress is refused before the run starts', async () => {
  const { code } = await liveStorm();
  const p = await joinAs(code, 'Alice');
  assert.equal((await progress(code, p.token, { index: 0, moves: [], result: 'skipped' })).body.error, 'not_started');
});

test('progress rejects malformed bodies', async () => {
  const { code, puzzles } = await liveStorm();
  const p = await startedPlayer(code, 'Alice');
  const cases: [unknown, string][] = [
    [{ index: -1, moves: [], result: 'skipped' }, 'invalid_index'],
    [{ index: 0.5, moves: [], result: 'skipped' }, 'invalid_index'],
    [{ index: 0, moves: [], result: 'won' }, 'invalid_result'],
    [{ index: 0, moves: 'e2e4', result: 'skipped' }, 'invalid_moves'],
    [{ index: 0, moves: ['e2e4 '], result: 'skipped' }, 'invalid_moves'],
    [{ index: 0, moves: ['e7e8k'], result: 'skipped' }, 'invalid_moves'],
    [{ index: 0, moves: Array(61).fill(wrongMove(puzzles[0])), result: 'skipped' }, 'invalid_moves'],
  ];
  for (const [body, error] of cases) {
    const res = await progress(code, p.token, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error, error, JSON.stringify(body));
  }
  const bad = await call('POST', `/api/storms/${code}/run:progress`, { token: p.token, body: undefined });
  assert.equal(bad.status, 400);
});

test('progress past the end of the set is rejected', async () => {
  const { code } = await liveStorm({ count: 1 });
  const p = await startedPlayer(code, 'Alice');
  assert.equal((await progress(code, p.token, { index: 0, moves: [], result: 'skipped' })).status, 200);
  assert.equal((await progress(code, p.token, { index: 1, moves: [], result: 'skipped' })).body.error, 'invalid_index');
});

test('wrong tries count as mistakes and the solve still counts', async () => {
  const { code, puzzles } = await liveStorm();
  const p = await startedPlayer(code, 'Alice');
  const wrong = wrongMove(puzzles[0]);
  const res = await progress(code, p.token, { index: 0, moves: [wrong, wrong, ...playerMoves(puzzles[0])], result: 'solved' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.solved, 1);
  assert.equal(res.body.mistakes, 2);

  const skipped = await progress(code, p.token, { index: 1, moves: [wrongMove(puzzles[1])], result: 'skipped' });
  assert.deepEqual([skipped.body.skipped, skipped.body.mistakes], [1, 3]);
});

test('claiming a skip on a solved line is rejected', async () => {
  const { code, puzzles } = await liveStorm();
  const p = await startedPlayer(code, 'Alice');
  const res = await progress(code, p.token, { index: 0, moves: playerMoves(puzzles[0]), result: 'skipped' });
  assert.equal(res.status, 400);
});

test('progress inside the grace period counts, after it does not', async () => {
  const { code, puzzles } = await liveStorm();
  const p = await startedPlayer(code, 'Alice');
  clock += 300_000 + 15_000;
  assert.equal((await progress(code, p.token, { index: 0, moves: playerMoves(puzzles[0]), result: 'solved' })).status, 200);
  clock += 1;
  assert.equal((await progress(code, p.token, { index: 1, moves: [], result: 'skipped' })).body.error, 'time_up');
});

test('leaderboard ranks by solved, then mistakes, then skips, and tracks state and phase', async () => {
  const { code, puzzles } = await liveStorm();
  const a = await startedPlayer(code, 'Ann');
  const b = await startedPlayer(code, 'Ben');
  const c = await startedPlayer(code, 'Cat');
  await joinAs(code, 'Dan');
  const solve0 = playerMoves(puzzles[0]);
  await progress(code, a.token, { index: 0, moves: [wrongMove(puzzles[0]), ...solve0], result: 'solved' });
  await progress(code, b.token, { index: 0, moves: solve0, result: 'solved' });
  await progress(code, c.token, { index: 0, moves: solve0, result: 'solved' });
  await progress(code, c.token, { index: 1, moves: [], result: 'skipped' });

  const names = async () =>
    (await call('GET', `/api/storms/${code}/leaderboard`)).body.players.map((p: { name: string; state: string }) => `${p.name}:${p.state}`);
  assert.deepEqual(await names(), ['Ben:playing', 'Cat:playing', 'Ann:playing', 'Dan:joined']);

  clock += 300_000;
  assert.deepEqual(await names(), ['Ben:done', 'Cat:done', 'Ann:done', 'Dan:joined']);
  assert.equal((await call('GET', `/api/storms/${code}/leaderboard`)).body.phase, 'live');
  clock += 30_000 + 15_000;
  assert.equal((await call('GET', `/api/storms/${code}/leaderboard`)).body.phase, 'over');
});

test('a full storm refuses new players', async () => {
  const storm = await createStorm();
  await db.batch(
    Array.from({ length: 300 }, (_, i) => ({
      sql: `INSERT INTO players (id, storm_code, name, name_key, token_hash, joined_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0)`,
      args: [`p${i}`, storm.code, `P${i}`, `p${i}`, `h${i}`],
    })),
    'write',
  );
  const res = await joinWith(storm.code, inviteFor(storm.code, 'Late'));
  assert.equal(res.body.error, 'storm_full');
});

test('storm creation validates its options', async () => {
  const bad: [Record<string, unknown>, string][] = [
    [{ startsAt: 'next friday' }, 'invalid_starts_at'],
    [{ count: 0 }, 'invalid_count'],
    [{ count: '10' }, 'invalid_count'],
    [{ minRating: 1500, maxRating: 1000 }, 'invalid_maxRating'],
    [{ durationSec: 10 }, 'invalid_durationSec'],
  ];
  for (const [body, error] of bad) {
    const res = await admin('POST', '/admin/storms', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error, error);
  }
  assert.equal((await admin('POST', '/admin/storms', { count: 500 })).body.error, 'not_enough_puzzles');
  assert.equal((await admin('POST', '/admin/storms', { name: 'x'.repeat(100) })).body.name.length, 60);

  await db.execute('DELETE FROM puzzles');
  assert.equal((await admin('POST', '/admin/storms', {})).body.error, 'no_puzzles');
});

test('unknown routes, wrong methods and bad JSON get clean errors', async () => {
  assert.equal((await call('GET', '/api/nope')).status, 404);
  assert.equal((await call('GET', '/api/storms/abcdef')).body.error, 'storm_not_found');
  assert.equal((await call('DELETE', '/api/storms/abcdef')).status, 405);
  const res = await handle(
    new Request('http://storm.test/admin/storms', { method: 'POST', headers: { authorization: `Bearer ${SECRET}` }, body: '{oops' }),
  );
  assert.equal(res.status, 400);
  assert.equal((await admin('POST', '/admin/storms', [1])).body.error, 'invalid_json');
  assert.equal((await admin('DELETE', '/admin/storms/abcdef')).status, 404);
  assert.equal((await admin('DELETE', '/admin/storms/abcdef/players/nobody')).status, 404);
  assert.equal((await admin('PUT', '/admin/storms/abcdef/players/nobody', { name: 'X' })).status, 404);
});

test('replay accepts castling as king-two-squares, any mate, and needs a promotion piece', () => {
  const castle = { id: 'c', fen: '4k3/8/8/8/8/8/8/4K2R b K - 0 1', moves: ['e8d8', 'e1g1', 'd8c8', 'f1f8'], rating: 0 };
  assert.deepEqual(replay(castle, ['e1g1']), { solved: false, mistakes: 0 });
  assert.deepEqual(replay(castle, ['e1h1']), { solved: false, mistakes: 0 });

  const mate = { id: 'm', fen: '6k1/2p2ppp/8/8/8/8/R4PPP/1R4K1 b - - 0 1', moves: ['c7c6', 'a2a8'], rating: 0 };
  assert.deepEqual(replay(mate, ['b1b8']), { solved: true, mistakes: 0 });

  const promo = { id: 'p', fen: '7k/P7/8/8/8/8/8/6K1 b - - 0 1', moves: ['h8g7', 'a7a8q'], rating: 0 };
  assert.deepEqual(replay(promo, ['a7a8q']), { solved: true, mistakes: 0 });
  assert.deepEqual(replay(promo, ['a7a8n', 'a7a8q']), { solved: true, mistakes: 1 });
  assert.equal(replay(promo, ['a7a8']), null);
});

test('joining needs a valid, unexpired invite for this storm', async () => {
  const storm = await createStorm();
  const other = await createStorm();
  const valid = inviteFor(storm.code, 'Alice');
  const [payload, sig] = valid.split('.');
  const forged = Buffer.from(JSON.stringify({ s: storm.code, u: 'U-Alice', n: 'Bob', exp: 2e9 })).toString('base64url');
  const cases: [unknown, string][] = [
    [undefined, 'invalid_invite'],
    [42, 'invalid_invite'],
    ['', 'invalid_invite'],
    [`${forged}.${sig}`, 'invalid_invite'],
    [`${payload}.${sig.slice(0, -2)}`, 'invalid_invite'],
    [inviteFor(storm.code, 'Alice', 'U-Alice', 3600, 'wrong-secret'), 'invalid_invite'],
    [inviteFor(other.code, 'Alice'), 'invalid_invite'],
    [inviteFor(storm.code, 'Alice', 'U-Alice', 0), 'invite_expired'],
  ];
  for (const [invite, error] of cases) {
    const res = await joinWith(storm.code, invite);
    assert.equal(res.status, 401, String(invite));
    assert.equal(res.body.error, error, String(invite));
  }

  const closed = createApp({ db, adminSecret: SECRET, inviteSecret: undefined, now: () => clock });
  const res = await closed(new Request(`http://storm.test/api/storms/${storm.code}/players`, {
    method: 'POST',
    body: JSON.stringify({ invite: valid }),
  }));
  assert.equal(res.status, 401, 'fails closed without a secret');
});

test('an invite from the Slack bot verifies here', async () => {
  // Same token as GOLDEN_TOKEN in the bot's tests/test_storm_invites.py.
  const golden =
    'eyJzIjoiYWJjMjM0IiwidSI6IlUxMjMiLCJuIjoibWFnbnVzIiwiZXhwIjoxNzAwMDAzNjAwfQ.FnhhNM-GTFiS86ieefgtGEH-ff-jMlrS5E2ZUC_nZiM';
  const storm = await createStorm();
  await db.execute({ sql: 'UPDATE storms SET code = ? WHERE code = ?', args: ['abc234', storm.code] });
  const bot = createApp({ db, adminSecret: SECRET, inviteSecret: 'shared-test-secret', now: () => clock });
  const res = await bot(new Request('http://storm.test/api/storms/abc234/players', {
    method: 'POST',
    body: JSON.stringify({ invite: golden }),
  }));
  assert.equal(res.status, 201);
  assert.equal((await res.json()).name, 'magnus');
});

test('the same person rejoining gets their player back, even after joining closes', async () => {
  const { code, puzzles } = await liveStorm();
  const first = await startedPlayer(code, 'Alice');
  await progress(code, first.token, { index: 0, moves: playerMoves(puzzles[0]), result: 'solved' });
  clock += 60_000;

  const again = await joinWith(code, inviteFor(code, 'Alice'));
  assert.equal(again.status, 200);
  assert.equal(again.body.playerId, first.playerId);
  assert.equal((await call('GET', `/api/storms/${code}/me`, { token: first.token })).status, 401, 'old token is replaced');
  const me = await call('GET', `/api/storms/${code}/me`, { token: again.body.token });
  assert.equal(me.body.run.solved, 1);

  const renamed = await joinWith(code, inviteFor(code, 'Alice Renamed', 'U-Alice'));
  assert.equal(renamed.body.name, 'Alice', 'the first name sticks');

  clock += 300_000;
  assert.equal((await call('GET', `/api/storms/${code}/leaderboard`)).body.phase, 'over');
  const over = await joinWith(code, inviteFor(code, 'Alice'));
  assert.equal(over.status, 409);
  assert.equal(over.body.error, 'storm_over');
  assert.equal((await call('GET', `/api/storms/${code}/me`, { token: renamed.body.token })).status, 200, 'an open session still sees results');
});

test('long names from Slack are clipped, not refused', async () => {
  const storm = await createStorm();
  const p = await joinAs(storm.code, '♞'.repeat(25), 'U-long');
  assert.equal([...p.name].length, 20);
});

test('admin invites let guests join under a fixed name', async () => {
  const storm = await createStorm();
  assert.equal((await call('POST', `/admin/storms/${storm.code}/invites`, { body: { name: 'Guest' } })).status, 401);
  const res = await admin('POST', `/admin/storms/${storm.code}/invites`, { name: 'Guest' });
  assert.equal(res.status, 201);
  assert.equal(res.body.expiresAt, clock - (clock % 1000) + 86_400_000);
  const invite = new URL(res.body.url).searchParams.get('invite');
  assert.ok(res.body.url.startsWith(`http://storm.test/s/${storm.code}?invite=`));
  const joined = await joinWith(storm.code, invite);
  assert.equal(joined.status, 201);
  assert.equal(joined.body.name, 'Guest');

  const closed = createApp({ db, adminSecret: SECRET, inviteSecret: undefined, now: () => clock });
  const off = await closed(new Request(`http://storm.test/admin/storms/${storm.code}/invites`, {
    method: 'POST',
    headers: { authorization: `Bearer ${SECRET}` },
    body: JSON.stringify({ name: 'Guest' }),
  }));
  assert.equal(off.status, 503);
});

function slackApp(reply: unknown, slack: SlackConfig | null = { token: 'xoxb-test', channel: 'C123' }) {
  const sent: { url: string; init: RequestInit }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    return new Response(JSON.stringify(reply));
  }) as unknown as typeof fetch;
  const app = createApp({ db, adminSecret: SECRET, inviteSecret: INVITE_SECRET, slack: slack ?? undefined, fetch: fakeFetch, now: () => clock });
  const send = (action: string) => (code: string, token = SECRET) =>
    app(new Request(`http://storm.test/admin/storms/${code}:${action}`, { method: 'POST', headers: { authorization: `Bearer ${token}` } }));
  return { sent, post: send('announce'), results: send('results') };
}

test('admin posts a storm to Slack with a Join button', async () => {
  const storm = await createStorm({ name: 'Friday <storm>' });
  const { sent, post } = slackApp({ ok: true, channel: 'C123', ts: '1.2' });

  assert.equal((await post(storm.code, 'wrong')).status, 401);
  const res = await post(storm.code);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { channel: 'C123', ts: '1.2' });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://slack.com/api/chat.postMessage');
  assert.equal((sent[0].init.headers as Record<string, string>).authorization, 'Bearer xoxb-test');
  const msg = JSON.parse(String(sent[0].init.body));
  assert.equal(msg.channel, 'C123');
  assert.match(msg.text, /^<!channel> .*Friday &lt;storm&gt;/);
  assert.equal(msg.blocks[0].text.text, '⚡ Friday <storm>');
  assert.match(msg.blocks[1].text.text, /^<!channel> /);
  const fields = msg.blocks[2].fields.map((f: { text: string }) => f.text).join('\n');
  assert.match(fields, /When the host kicks it off/);
  assert.match(fields, /5 min/);
  assert.doesNotMatch(fields, /Puzzles/);
  assert.match(msg.blocks[4].elements[0].text, /Joining closes 30s after the start/);
  const button = msg.blocks[3].elements[0];
  assert.deepEqual([button.action_id, button.value], ['join_storm', storm.code]);
});

test('posting to Slack reports failures and refuses closed storms', async () => {
  const storm = await createStorm();
  const failing = await slackApp({ ok: false, error: 'channel_not_found' }).post(storm.code);
  assert.equal(failing.status, 502);
  assert.match((await failing.json()).message, /channel_not_found/);

  assert.equal((await slackApp({ ok: true }, null).post(storm.code)).status, 503);

  await clockStart(storm.code);
  clock += 31_000;
  assert.equal((await slackApp({ ok: true }).post(storm.code)).status, 409);
});

test('admin posts final standings to Slack once the storm is over', async () => {
  const storm = await createStorm({ name: 'Recap' });
  const alice = await joinAs(storm.code, 'Alice');
  const bob = await joinAs(storm.code, 'B<b>');
  await joinAs(storm.code, 'Carol');
  const { sent, results } = slackApp({ ok: true, channel: 'C123', ts: '3.4' });

  assert.equal((await results(storm.code)).status, 409);
  await clockStart(storm.code);
  const puzzles = (await call('GET', `/api/storms/${storm.code}/puzzles`)).body as PuzzleData[];
  for (const p of [alice, bob]) await call('POST', `/api/storms/${storm.code}/run:start`, { token: p.token });
  const progress = (token: string, body: unknown) => call('POST', `/api/storms/${storm.code}/run:progress`, { token, body });
  await progress(alice.token, { index: 0, moves: playerMoves(puzzles[0]), result: 'solved' });
  await progress(bob.token, { index: 0, moves: [], result: 'skipped' });

  const early = await results(storm.code);
  assert.equal(early.status, 409);
  assert.equal((await early.json()).error, 'not_over');

  clock += (30 + 300) * 1000 + 15_001;
  assert.equal((await results(storm.code, 'wrong')).status, 401);
  const res = await results(storm.code);
  assert.equal(res.status, 200);
  assert.equal(sent.length, 1);
  const msg = JSON.parse(String(sent[0].init.body));
  assert.equal(msg.channel, 'C123');
  assert.equal(msg.blocks[0].text.text, '🏁 Recap: results');
  assert.match(msg.text, /Alice wins with 1 solved/);
  const lines = msg.blocks[1].text.text.split('\n');
  assert.deepEqual(lines, [
    ':first_place_medal: *Alice*  1 solved · 0 mistakes',
    ':second_place_medal: *B&lt;b&gt;*  0 solved · 0 mistakes',
  ]);
  assert.match(msg.blocks[2].elements[0].text, /^2 played · /);

  assert.equal((await slackApp({ ok: true }, null).results(storm.code)).status, 503);
});

test('results need at least one player who started', async () => {
  const storm = await createStorm();
  await joinAs(storm.code, 'Idle');
  await clockStart(storm.code);
  clock += (30 + 300) * 1000 + 15_001;
  const res = await slackApp({ ok: true }).results(storm.code);
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, 'no_results');
});
