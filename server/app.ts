import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Client, Row } from '@libsql/client';
import type { PuzzleData } from '../src/puzzle.js';
import { signInvite, verifyInvite } from './invite.js';
import { runMigrations } from './migrations.js';
import { replay } from './replay.js';
import { mulberry32, pickSet, type Candidate } from './select.js';

export interface SlackConfig {
  token: string;
  channel: string;
}

export interface AppOptions {
  db: Client;
  adminSecret: string | undefined;
  inviteSecret: string | undefined;
  slack?: SlackConfig;
  fetch?: typeof fetch;
  now?: () => number;
}

export type Phase = 'waiting' | 'countdown' | 'live' | 'over';

// Late progress posts still count if they arrive this long after a player's clock ran out.
const GRACE_MS = 15_000;
const CANDIDATE_POOL = 8000;
const MAX_PLAYERS = 300;
const MAX_ATTEMPTS = 60;
const ADMIN_INVITE_TTL_SEC = 24 * 3600;
const MAX_NAME = 20;
const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message = code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface Storm {
  code: string;
  name: string;
  seed: number;
  durationSec: number;
  joinWindowSec: number;
  startsAt: number | null;
  createdAt: number;
}

interface Player {
  id: string;
  name: string;
  joinedAt: number;
  startedAt: number | null;
  nextIndex: number;
  solved: number;
  mistakes: number;
  skipped: number;
  bestRating: number;
}

const STORM_COLUMNS = 'code, name, seed, duration_sec, join_window_sec, starts_at, created_at';
const PLAYER_COLUMNS =
  'id, name, joined_at, started_at, next_index, solved, mistakes, skipped, best_rating';

const toStorm = (r: Row): Storm => ({
  code: String(r.code),
  name: String(r.name),
  seed: Number(r.seed),
  durationSec: Number(r.duration_sec),
  joinWindowSec: Number(r.join_window_sec),
  startsAt: r.starts_at === null ? null : Number(r.starts_at),
  createdAt: Number(r.created_at),
});

const toPlayer = (r: Row): Player => ({
  id: String(r.id),
  name: String(r.name),
  joinedAt: Number(r.joined_at),
  startedAt: r.started_at === null ? null : Number(r.started_at),
  nextIndex: Number(r.next_index),
  solved: Number(r.solved),
  mistakes: Number(r.mistakes),
  skipped: Number(r.skipped),
  bestRating: Number(r.best_rating),
});

/** Leaderboard order; change here when time penalties or combos land. */
export function compareRuns(a: Player, b: Player): number {
  return b.solved - a.solved || a.mistakes - b.mistakes || a.skipped - b.skipped || a.name.localeCompare(b.name);
}

const sha256 = (s: string) => createHash('sha256').update(s).digest();

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });

function normalizeName(raw: unknown): { name: string; key: string } {
  if (typeof raw !== 'string') throw new HttpError(400, 'invalid_name', 'Name is required');
  const name = raw.normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (!name || [...name].length > MAX_NAME || /\p{C}/u.test(name))
    throw new HttpError(400, 'invalid_name', `Name must be 1–${MAX_NAME} characters`);
  return { name, key: name.toLowerCase() };
}

function parseTime(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  const t = typeof raw === 'number' ? raw : typeof raw === 'string' ? Date.parse(raw) : NaN;
  if (!Number.isFinite(t)) throw new HttpError(400, 'invalid_starts_at', 'startsAt must be ISO-8601 or epoch ms');
  return t;
}

function intOption(body: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const v = body[key] ?? fallback;
  if (!Number.isInteger(v) || (v as number) < min || (v as number) > max)
    throw new HttpError(400, `invalid_${key}`, `${key} must be an integer in ${min}..${max}`);
  return v as number;
}

const mrkdwn = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const slackTime = (ms: number, format: string, fallback: string) =>
  `<!date^${Math.floor(ms / 1000)}^${format}|${fallback}>`;

/** Slack message whose Join button the Slack bot answers with a personal invite. */
function announcement(s: Storm, channel: string) {
  const clock = s.durationSec % 60 ? `${Math.floor(s.durationSec / 60)}:${String(s.durationSec % 60).padStart(2, '0')}` : `${s.durationSec / 60} min`;
  const window = s.joinWindowSec % 60 ? `${s.joinWindowSec}s` : `${s.joinWindowSec / 60} min`;
  const starts = s.startsAt === null ? 'When the host kicks it off' : slackTime(s.startsAt, '{date_short_pretty}, {time}', 'soon');
  const closes =
    s.joinWindowSec === 0
      ? 'Joining closes when it starts.'
      : s.startsAt === null
        ? `Joining closes ${window} after the start.`
        : `Joining closes at ${slackTime(s.startsAt + s.joinWindowSec * 1000, '{time}', 'the start')}.`;
  return {
    channel,
    text: `<!channel> Puzzle Storm: ${mrkdwn(s.name)}. Click Join to get your personal link.`,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: `⚡ ${s.name}`, emoji: true } },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: '<!channel> Puzzle Storm is on! Solve as many puzzles as you can before the clock runs out. Everyone gets the same set.' },
      },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*:alarm_clock: Starts*\n${starts}` },
          { type: 'mrkdwn', text: `*:stopwatch: Clock*\n${clock}` },
          { type: 'mrkdwn', text: `*:chart_with_upwards_trend: Ranking*\nMost solved, then fewest mistakes` },
        ],
      },
      {
        type: 'actions',
        elements: [
          { type: 'button', style: 'primary', text: { type: 'plain_text', text: '⚡ Join storm', emoji: true }, action_id: 'join_storm', value: s.code },
        ],
      },
      {
        type: 'context',
        elements: [{ type: 'mrkdwn', text: `Join gives you a personal link, just for you. ${closes}` }],
      },
    ],
  };
}

const MEDALS = [':first_place_medal:', ':second_place_medal:', ':third_place_medal:'];
const RESULTS_SHOWN = 10;

function resultsMessage(s: Storm, ranked: Player[], channel: string) {
  const lines = ranked.slice(0, RESULTS_SHOWN).map((p, i) => {
    const place = MEDALS[i] ?? `*${i + 1}.*`;
    const mistakes = `${p.mistakes} mistake${p.mistakes === 1 ? '' : 's'}`;
    return `${place} *${mrkdwn(p.name)}*  ${p.solved} solved · ${mistakes}`;
  });
  const more = ranked.length > RESULTS_SHOWN ? ` · top ${RESULTS_SHOWN} shown` : '';
  const winner = ranked[0];
  return {
    channel,
    text: `Puzzle Storm results: ${mrkdwn(s.name)}. ${mrkdwn(winner.name)} wins with ${winner.solved} solved.`,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: `🏁 ${s.name}: results`, emoji: true } },
      { type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } },
      {
        type: 'context',
        elements: [{ type: 'mrkdwn', text: `${ranked.length} played${more} · Most solved, then fewest mistakes` }],
      },
    ],
  };
}

const isConstraintError = (e: unknown) => String((e as { code?: unknown })?.code ?? '').startsWith('SQLITE_CONSTRAINT');

export function createApp({ db, adminSecret, inviteSecret, slack, fetch: fetchImpl = fetch, now = Date.now }: AppOptions) {
  const puzzleCache = new Map<string, PuzzleData[]>();

  const phase = (s: Storm, t = now()): Phase => {
    if (s.startsAt === null) return 'waiting';
    if (t < s.startsAt) return 'countdown';
    if (t < s.startsAt + (s.joinWindowSec + s.durationSec) * 1000 + GRACE_MS) return 'live';
    return 'over';
  };

  const joinable = (s: Storm) => s.startsAt === null || now() < s.startsAt + s.joinWindowSec * 1000;

  const stormView = (s: Storm, url: URL) => ({
    code: s.code,
    name: s.name,
    url: `${url.origin}/s/${s.code}`,
    phase: phase(s),
    startsAt: s.startsAt,
    durationSec: s.durationSec,
    joinWindowSec: s.joinWindowSec,
    joinable: joinable(s),
    now: now(),
  });

  async function getStorm(code: string): Promise<Storm> {
    const { rows } = await db.execute({ sql: `SELECT ${STORM_COLUMNS} FROM storms WHERE code = ?`, args: [code] });
    if (!rows.length) throw new HttpError(404, 'storm_not_found', 'No such storm');
    return toStorm(rows[0]);
  }

  async function getPuzzles(code: string): Promise<PuzzleData[]> {
    const cached = puzzleCache.get(code);
    if (cached) return cached;
    const { rows } = await db.execute({ sql: 'SELECT puzzles FROM storms WHERE code = ?', args: [code] });
    if (!rows.length) throw new HttpError(404, 'storm_not_found', 'No such storm');
    const puzzles = JSON.parse(String(rows[0].puzzles)) as PuzzleData[];
    puzzleCache.set(code, puzzles);
    return puzzles;
  }

  async function authPlayer(req: Request, code: string): Promise<Player> {
    const token = /^Bearer (.+)$/.exec(req.headers.get('authorization') ?? '')?.[1];
    if (!token) throw new HttpError(401, 'unauthorized', 'Missing player token');
    const { rows } = await db.execute({
      sql: `SELECT ${PLAYER_COLUMNS} FROM players WHERE token_hash = ? AND storm_code = ?`,
      args: [sha256(token).toString('hex'), code],
    });
    if (!rows.length) throw new HttpError(401, 'unauthorized', 'Unknown player token');
    return toPlayer(rows[0]);
  }

  async function getPlayer(id: string): Promise<Player> {
    const { rows } = await db.execute({ sql: `SELECT ${PLAYER_COLUMNS} FROM players WHERE id = ?`, args: [id] });
    return toPlayer(rows[0]);
  }

  function requireAdmin(req: Request) {
    // Fail closed on an unset secret; compare digests so lengths match and timing leaks nothing.
    const given = req.headers.get('authorization') ?? '';
    if (!adminSecret || !timingSafeEqual(sha256(given), sha256(`Bearer ${adminSecret}`)))
      throw new HttpError(401, 'unauthorized', 'Admin secret required');
  }

  async function readBody(req: Request): Promise<Record<string, unknown>> {
    const text = await req.text();
    if (!text) return {};
    try {
      const body = JSON.parse(text);
      if (body && typeof body === 'object' && !Array.isArray(body)) return body;
    } catch {}
    throw new HttpError(400, 'invalid_json', 'Body must be a JSON object');
  }

  async function loadCandidates(seed: number): Promise<Candidate[]> {
    const start = Math.floor(mulberry32(seed)() * 2 ** 31);
    const query = (cond: string, limit: number) =>
      db.execute({
        sql: `SELECT id, fen, moves, rating FROM puzzles WHERE ${cond} ORDER BY rand LIMIT ?`,
        args: [start, limit],
      });
    const rows = (await query('rand >= ?', CANDIDATE_POOL)).rows;
    if (rows.length < CANDIDATE_POOL) rows.push(...(await query('rand < ?', CANDIDATE_POOL - rows.length)).rows);
    return rows.map((r) => ({
      id: String(r.id),
      fen: String(r.fen),
      moves: String(r.moves).split(' '),
      rating: Number(r.rating),
    }));
  }

  async function createStorm(req: Request, url: URL) {
    const body = await readBody(req);
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 60) : 'Puzzle Storm';
    const seed = intOption(body, 'seed', randomInt(2 ** 31), 0, 2 ** 31 - 1);
    const count = intOption(body, 'count', 150, 1, 500);
    const minRating = intOption(body, 'minRating', 700, 400, 3200);
    const maxRating = intOption(body, 'maxRating', 2400, minRating, 3200);
    const durationSec = intOption(body, 'durationSec', 300, 30, 3600);
    const joinWindowSec = intOption(body, 'joinWindowSec', 60, 0, 3600);
    const startsAt = parseTime(body.startsAt);

    const candidates = await loadCandidates(seed);
    if (!candidates.length) throw new HttpError(409, 'no_puzzles', 'No puzzles imported yet');
    let picked: Candidate[];
    try {
      picked = pickSet(candidates, { seed, count, minRating, maxRating });
    } catch {
      throw new HttpError(409, 'not_enough_puzzles', 'Not enough puzzles in that rating range. Widen it or use fewer puzzles.');
    }
    const puzzles = picked.map(({ id, fen, moves, rating }) => ({ id, fen, moves, rating }));

    for (let attempt = 0; ; attempt++) {
      const code = Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
      try {
        await db.execute({
          sql: `INSERT INTO storms (code, name, seed, puzzles, duration_sec, join_window_sec, starts_at, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [code, name, seed, JSON.stringify(puzzles), durationSec, joinWindowSec, startsAt, now()],
        });
        return json({ ...stormView(await getStorm(code), url), seed, puzzleCount: puzzles.length }, 201);
      } catch (e) {
        if (!isConstraintError(e) || attempt >= 5) throw e;
      }
    }
  }

  async function startStorm(req: Request, url: URL, code: string) {
    const body = await readBody(req);
    const countdownSec = intOption(body, 'countdownSec', 10, 0, 600);
    const storm = await getStorm(code);
    if (storm.startsAt !== null && storm.startsAt <= now())
      throw new HttpError(409, 'already_started', 'Storm already started');
    await db.execute({
      sql: 'UPDATE storms SET starts_at = ? WHERE code = ?',
      args: [now() + countdownSec * 1000, code],
    });
    return json(stormView(await getStorm(code), url));
  }

  async function listStorms(url: URL) {
    const { rows } = await db.execute(
      `SELECT ${STORM_COLUMNS}, (SELECT COUNT(*) FROM players p WHERE p.storm_code = s.code) AS players
       FROM storms s ORDER BY created_at DESC LIMIT 100`,
    );
    return json(rows.map((r) => ({ ...stormView(toStorm(r), url), players: Number(r.players) })));
  }

  async function join(req: Request, code: string) {
    const raw = (await readBody(req)).invite;
    const invite = inviteSecret && typeof raw === 'string' ? verifyInvite(inviteSecret, raw) : null;
    if (!invite || invite.code !== code)
      throw new HttpError(401, 'invalid_invite', 'This link is not valid. Click Join in Slack for a new one.');
    if (invite.expiresAt * 1000 <= now())
      throw new HttpError(401, 'invite_expired', 'This link has expired. Click Join in Slack for a new one.');
    const storm = await getStorm(code);
    if (phase(storm) === 'over') throw new HttpError(409, 'storm_over', 'This storm is over.');

    const token = randomBytes(24).toString('base64url');
    const tokenHash = sha256(token).toString('hex');
    // Issuing a fresh token signs out the player's other devices.
    const rejoin = async () => {
      const { rows } = await db.execute({
        sql: 'UPDATE players SET token_hash = ?, updated_at = ? WHERE storm_code = ? AND user_id = ? RETURNING id, name',
        args: [tokenHash, now(), code, invite.userId],
      });
      return rows.length ? json({ playerId: String(rows[0].id), name: String(rows[0].name), token }) : null;
    };
    const existing = await rejoin();
    if (existing) return existing;

    const { name, key } = normalizeName(Array.from(invite.name).slice(0, MAX_NAME).join(''));
    if (!joinable(storm)) throw new HttpError(409, 'join_closed', 'This storm has already started');
    const { rows } = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM players WHERE storm_code = ?', args: [code] });
    if (Number(rows[0].n) >= MAX_PLAYERS) throw new HttpError(409, 'storm_full', 'This storm is full');

    const id = randomUUID();
    try {
      await db.execute({
        sql: `INSERT INTO players (id, storm_code, user_id, name, name_key, token_hash, joined_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [id, code, invite.userId, name, key, tokenHash, now(), now()],
      });
    } catch (e) {
      if (!isConstraintError(e)) throw e;
      // A double click can race its own insert; that is a rejoin, not a name clash.
      const raced = await rejoin();
      if (raced) return raced;
      throw new HttpError(409, 'name_taken', `“${name}” is already playing`);
    }
    return json({ playerId: id, name, token }, 201);
  }

  async function createInvite(req: Request, url: URL, code: string) {
    if (!inviteSecret) throw new HttpError(503, 'invites_disabled', 'STORM_INVITE_SECRET is not set');
    const { name, key } = normalizeName((await readBody(req)).name);
    await getStorm(code);
    const expiresAt = Math.floor(now() / 1000) + ADMIN_INVITE_TTL_SEC;
    const token = signInvite(inviteSecret, { code, userId: `guest:${key}`, name, expiresAt });
    return json({ url: `${url.origin}/s/${code}?invite=${token}`, expiresAt: expiresAt * 1000 }, 201);
  }

  function requireSlack(): SlackConfig {
    if (!slack) throw new HttpError(503, 'slack_disabled', 'SLACK_BOT_TOKEN and SLACK_CHANNEL_ID are not set');
    return slack;
  }

  async function announce(code: string) {
    const config = requireSlack();
    const storm = await getStorm(code);
    if (!joinable(storm)) throw new HttpError(409, 'join_closed', 'Joining has closed for this storm');
    return postToSlack(config, announcement(storm, config.channel));
  }

  async function postResults(code: string) {
    const config = requireSlack();
    const storm = await getStorm(code);
    if (phase(storm) !== 'over') throw new HttpError(409, 'not_over', 'Results can be posted once the storm is over');
    const { rows } = await db.execute({
      sql: `SELECT ${PLAYER_COLUMNS} FROM players WHERE storm_code = ? AND started_at IS NOT NULL`,
      args: [code],
    });
    if (!rows.length) throw new HttpError(409, 'no_results', 'Nobody played this storm');
    return postToSlack(config, resultsMessage(storm, rows.map(toPlayer).sort(compareRuns), config.channel));
  }

  async function postToSlack(config: SlackConfig, message: unknown) {
    const res = await fetchImpl('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(message),
    });
    const data = await res.json().catch(() => null);
    if (!data?.ok) {
      const reason = data?.error ?? `HTTP ${res.status}`;
      console.error('Slack chat.postMessage failed', reason);
      throw new HttpError(502, 'slack_failed', `Slack rejected the post: ${reason}`);
    }
    return json({ channel: data.channel, ts: data.ts });
  }

  const runView = (p: Player) => ({
    startedAt: p.startedAt,
    nextIndex: p.nextIndex,
    solved: p.solved,
    mistakes: p.mistakes,
    skipped: p.skipped,
    bestRating: p.bestRating,
  });

  async function me(req: Request, code: string) {
    const player = await authPlayer(req, code);
    return json({ playerId: player.id, name: player.name, run: runView(player), now: now() });
  }

  async function puzzles(code: string) {
    const storm = await getStorm(code);
    if (storm.startsAt === null || now() < storm.startsAt)
      throw new HttpError(409, 'not_started', 'Puzzles are revealed when the storm starts');
    return json(await getPuzzles(code), 200, { 'cache-control': 'private, max-age=3600' });
  }

  async function startRun(req: Request, code: string) {
    const player = await authPlayer(req, code);
    if (player.startedAt === null) {
      const storm = await getStorm(code);
      if (storm.startsAt === null || now() < storm.startsAt)
        throw new HttpError(409, 'not_started', 'Storm has not started');
      if (now() > storm.startsAt + storm.joinWindowSec * 1000)
        throw new HttpError(409, 'too_late', 'The start window has closed');
      await db.execute({
        sql: 'UPDATE players SET started_at = ?, updated_at = ? WHERE id = ? AND started_at IS NULL',
        args: [now(), now(), player.id],
      });
    }
    return json({ run: runView(await getPlayer(player.id)), now: now() });
  }

  async function progress(req: Request, code: string) {
    const body = await readBody(req);
    const player = await authPlayer(req, code);
    const { index, moves, result } = body;
    if (!Number.isInteger(index) || (index as number) < 0) throw new HttpError(400, 'invalid_index');
    if (result !== 'solved' && result !== 'skipped') throw new HttpError(400, 'invalid_result');
    if (!Array.isArray(moves) || moves.length > MAX_ATTEMPTS || !moves.every((m) => typeof m === 'string' && UCI.test(m)))
      throw new HttpError(400, 'invalid_moves');

    if (player.startedAt === null) throw new HttpError(409, 'not_started', 'Run has not started');
    if ((index as number) < player.nextIndex) return json(runView(player));
    if (index !== player.nextIndex) throw new HttpError(409, 'out_of_order', `Expected puzzle ${player.nextIndex}`);
    const storm = await getStorm(code);
    if (now() > player.startedAt + storm.durationSec * 1000 + GRACE_MS)
      throw new HttpError(409, 'time_up', 'Time is up');

    const list = await getPuzzles(code);
    const puzzle = list[index as number];
    if (!puzzle) throw new HttpError(400, 'invalid_index');
    const outcome = replay(puzzle, moves as string[]);
    if (!outcome || outcome.solved !== (result === 'solved'))
      throw new HttpError(400, 'invalid_moves', 'Moves do not replay to the claimed result');

    await db.execute({
      sql: `UPDATE players SET next_index = next_index + 1, solved = solved + ?, mistakes = mistakes + ?,
              skipped = skipped + ?, best_rating = MAX(best_rating, ?), updated_at = ?
            WHERE id = ? AND next_index = ?`,
      args: [
        outcome.solved ? 1 : 0,
        outcome.mistakes,
        outcome.solved ? 0 : 1,
        outcome.solved ? puzzle.rating : 0,
        now(),
        player.id,
        index as number,
      ],
    });
    return json(runView(await getPlayer(player.id)));
  }

  async function leaderboard(req: Request, code: string) {
    const storm = await getStorm(code);
    const { rows } = await db.execute({
      sql: `SELECT ${PLAYER_COLUMNS} FROM players WHERE storm_code = ?`,
      args: [code],
    });
    const t = now();
    const players = rows
      .map(toPlayer)
      .sort(compareRuns)
      .map((p) => ({
        id: p.id,
        name: p.name,
        solved: p.solved,
        mistakes: p.mistakes,
        skipped: p.skipped,
        bestRating: p.bestRating,
        state: p.startedAt === null ? 'joined' : t < p.startedAt + storm.durationSec * 1000 ? 'playing' : 'done',
      }));
    const body = JSON.stringify({ phase: phase(storm, t), startsAt: storm.startsAt, players });
    const etag = `"${sha256(body).toString('base64url').slice(0, 16)}"`;
    // One CDN-cached copy per second serves every poller of this storm.
    const headers = { etag, 'cache-control': 'public, max-age=0, s-maxage=1, stale-while-revalidate=1' };
    if (req.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });
    return new Response(body, { headers: { ...headers, 'content-type': 'application/json' } });
  }

  async function renamePlayer(req: Request, code: string, id: string) {
    const { name, key } = normalizeName((await readBody(req)).name);
    try {
      const res = await db.execute({
        sql: 'UPDATE players SET name = ?, name_key = ?, updated_at = ? WHERE id = ? AND storm_code = ?',
        args: [name, key, now(), id, code],
      });
      if (!res.rowsAffected) throw new HttpError(404, 'player_not_found');
    } catch (e) {
      if (isConstraintError(e)) throw new HttpError(409, 'name_taken', `“${name}” is already playing`);
      throw e;
    }
    return json({ id, name });
  }

  async function deletePlayer(code: string, id: string) {
    const res = await db.execute({ sql: 'DELETE FROM players WHERE id = ? AND storm_code = ?', args: [id, code] });
    if (!res.rowsAffected) throw new HttpError(404, 'player_not_found');
    return new Response(null, { status: 204 });
  }

  async function deleteStorm(code: string) {
    await getStorm(code);
    await db.batch(
      [
        { sql: 'DELETE FROM players WHERE storm_code = ?', args: [code] },
        { sql: 'DELETE FROM storms WHERE code = ?', args: [code] },
      ],
      'write',
    );
    puzzleCache.delete(code);
    return new Response(null, { status: 204 });
  }

  type Handler = (req: Request, url: URL, ...params: string[]) => Promise<Response>;
  const C = '([a-z0-9]{6})';
  const routes: [method: string, path: RegExp, admin: boolean, handler: Handler][] = [
    ['POST', /^\/admin\/migrations:run$/, true, async () => json({ applied: await runMigrations(db) })],
    ['GET', /^\/admin\/storms$/, true, (_req, url) => listStorms(url)],
    ['POST', /^\/admin\/storms$/, true, createStorm],
    ['POST', new RegExp(`^/admin/storms/${C}:start$`), true, startStorm],
    ['DELETE', new RegExp(`^/admin/storms/${C}$`), true, (_r, _u, code) => deleteStorm(code)],
    ['POST', new RegExp(`^/admin/storms/${C}/invites$`), true, createInvite],
    ['POST', new RegExp(`^/admin/storms/${C}:announce$`), true, (_r, _u, code) => announce(code)],
    ['POST', new RegExp(`^/admin/storms/${C}:results$`), true, (_r, _u, code) => postResults(code)],
    ['PUT', new RegExp(`^/admin/storms/${C}/players/([\\w-]+)$`), true, (r, _u, code, id) => renamePlayer(r, code, id)],
    ['DELETE', new RegExp(`^/admin/storms/${C}/players/([\\w-]+)$`), true, (_r, _u, code, id) => deletePlayer(code, id)],
    ['GET', new RegExp(`^/api/storms/${C}$`), false, async (_r, url, code) => json(stormView(await getStorm(code), url))],
    ['POST', new RegExp(`^/api/storms/${C}/players$`), false, (r, _u, code) => join(r, code)],
    ['GET', new RegExp(`^/api/storms/${C}/me$`), false, (r, _u, code) => me(r, code)],
    ['GET', new RegExp(`^/api/storms/${C}/puzzles$`), false, (_r, _u, code) => puzzles(code)],
    ['POST', new RegExp(`^/api/storms/${C}/run:start$`), false, (r, _u, code) => startRun(r, code)],
    ['POST', new RegExp(`^/api/storms/${C}/run:progress$`), false, (r, _u, code) => progress(r, code)],
    ['GET', new RegExp(`^/api/storms/${C}/leaderboard$`), false, (r, _u, code) => leaderboard(r, code)],
  ];

  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    try {
      let pathMatched = false;
      for (const [method, path, admin, handler] of routes) {
        const m = path.exec(url.pathname);
        if (!m) continue;
        pathMatched = true;
        if (method !== req.method) continue;
        if (admin) requireAdmin(req);
        return await handler(req, url, ...m.slice(1));
      }
      throw pathMatched ? new HttpError(405, 'method_not_allowed') : new HttpError(404, 'not_found');
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.code, message: e.message }, e.status);
      console.error(`${req.method} ${url.pathname} failed`, e);
      return json({ error: 'internal', message: 'Internal error' }, 500);
    }
  };
}
