import { play, warmUp, type Outcome, type Stats } from './game';
import type { PuzzleData } from './puzzle';
import { sound } from './sound';
import { visibleRanks } from './standings';
import { WARMUP } from './warmup';

type Phase = 'waiting' | 'countdown' | 'live' | 'over';

interface StormInfo {
  code: string;
  name: string;
  phase: Phase;
  startsAt: number | null;
  durationSec: number;
  joinWindowSec: number;
  joinable: boolean;
  now: number;
}

interface Run {
  startedAt: number | null;
  nextIndex: number;
  solved: number;
  mistakes: number;
  skipped: number;
  bestRating: number;
}

interface Standing {
  id: string;
  name: string;
  solved: number;
  mistakes: number;
  state: 'joined' | 'playing' | 'done';
}

interface Session {
  playerId: string;
  token: string;
  name: string;
}

class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const POLL_MS = 2000;
const COUNTDOWN_MS = 5000;
const NO_INVITE = 'To join, click Join on the storm post in Slack.';

const $ = (id: string) => document.getElementById(id)!;
const ui = {
  countdown: $('countdown'),
  warmupNote: $('warmup-note'),
  title: $('storm-name'),
  meta: $('storm-meta'),
  status: $('storm-status'),
  lobbyPlayers: $('lobby-players'),
  standings: $('standings'),
  standingsList: $('standings-list'),
  resultsExtra: $('results-extra'),
};

export async function runStorm(code: string) {
  const base = `/api/storms/${code}`;
  const sessionKey = `storm:${code}`;
  const outcomesKey = `storm:${code}:outcomes`;
  const invite = new URLSearchParams(location.search).get('invite');
  // Keep the personal link out of the address bar, history and screenshots.
  if (invite) history.replaceState(null, '', location.pathname);
  let joinError: string | null = null;
  let session: Session | null = JSON.parse(localStorage.getItem(sessionKey) ?? 'null');
  let offset = 0;
  let startsAt: number | null = null;
  let phase: Phase = 'waiting';
  let standings: Standing[] = [];
  let playing = false;
  let lockedOut = false;
  const serverNow = () => Date.now() + offset;

  async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {};
    if (session) headers.authorization = `Bearer ${session.token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, data.error ?? 'error', data.message ?? res.statusText);
    return data as T;
  }

  let storm: StormInfo;
  try {
    storm = await api<StormInfo>('GET', base);
  } catch {
    ui.title.textContent = 'Storm not found';
    ui.status.textContent = 'Check the link you were sent.';
    return;
  }
  offset = storm.now - Date.now();
  startsAt = storm.startsAt;
  phase = storm.phase;
  ui.title.textContent = storm.name;
  const secs = storm.durationSec;
  ui.meta.textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')} on the clock`;
  document.title = storm.name;

  if (invite) {
    try {
      const joined = await api<Session>('POST', `${base}/players`, { invite });
      session = { playerId: joined.playerId, token: joined.token, name: joined.name };
      localStorage.setItem(sessionKey, JSON.stringify(session));
    } catch (e) {
      joinError = e instanceof Error ? e.message : 'Could not join';
    }
  }

  let run: Run | null = null;
  if (session) {
    try {
      run = (await api<{ run: Run }>('GET', `${base}/me`)).run;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) forget();
      else throw e;
    }
  }

  function forget() {
    session = null;
    localStorage.removeItem(sessionKey);
    localStorage.removeItem(outcomesKey);
  }

  const outcomes: Outcome[] = JSON.parse(localStorage.getItem(outcomesKey) ?? '[]');
  function saveOutcome(index: number, outcome: Outcome) {
    outcomes[index] = outcome;
    localStorage.setItem(outcomesKey, JSON.stringify(outcomes));
  }

  let countdownShown = 0;
  function popCountdown(text: string) {
    ui.countdown.textContent = text;
    ui.countdown.hidden = false;
    ui.countdown.classList.remove('pop');
    void ui.countdown.offsetWidth;
    ui.countdown.classList.add('pop');
  }

  function renderCountdown() {
    if (playing || lockedOut || !session || startsAt === null || phase === 'over') return;
    const ms = startsAt - serverNow();
    if (ms > COUNTDOWN_MS) return;
    const next = ms > 0 ? Math.ceil(ms / 1000) : countdownShown > 0 ? -1 : 0;
    if (next === countdownShown || next === 0) return;
    countdownShown = next;
    popCountdown(next > 0 ? String(next) : 'Go');
    if (next > 0) sound.tick();
    else sound.go();
  }

  function hideCountdown(delayMs = 0) {
    setTimeout(() => (ui.countdown.hidden = true), delayMs);
  }

  function renderStatus() {
    if (playing || lockedOut) return;
    let text: string;
    if (phase === 'over') text = 'This storm is over.';
    else if (!session && joinError) text = joinError;
    else if (!session && !storm.joinable) text = 'Joining has closed for this storm.';
    else if (startsAt === null) text = session ? 'Waiting for the host to start…' : NO_INVITE;
    else {
      const ms = startsAt - serverNow();
      if (ms > 0) {
        const s = Math.ceil(ms / 1000);
        text = `Starts in ${s >= 3600 ? `${Math.floor(s / 3600)}h ` : ''}${Math.floor((s % 3600) / 60)}:${String(s % 60).padStart(2, '0')}`;
      } else text = session ? 'Starting…' : `The storm is live. ${NO_INVITE}`;
    }
    ui.status.textContent = text;
  }

  function renderPlayers(target: HTMLElement, condensed: boolean) {
    const me = session?.playerId;
    const mine = standings.findIndex((p) => p.id === me);
    const rows = condensed ? visibleRanks(standings.length, mine) : standings.map((_, i) => i);
    target.replaceChildren(
      ...rows.map((i) => {
        const li = document.createElement('li');
        if (i === null) {
          li.className = 'gap';
          li.textContent = '…';
          return li;
        }
        const p = standings[i];
        li.classList.toggle('me', p.id === me);
        li.classList.toggle('done', p.state === 'done');
        const rank = document.createElement('span');
        rank.className = 'rank';
        rank.textContent = String(i + 1);
        const name = document.createElement('span');
        name.className = 'name';
        name.textContent = p.name;
        const score = document.createElement('span');
        score.className = 'pts';
        score.textContent = p.state === 'joined' ? '–' : String(p.solved);
        li.append(rank, name, score);
        return li;
      }),
    );
  }

  let etag: string | null = null;
  async function poll() {
    try {
      const res = await fetch(`${base}/leaderboard`, { headers: etag ? { 'if-none-match': etag } : {} });
      if (res.ok) {
        etag = res.headers.get('etag');
        const data = await res.json();
        phase = data.phase;
        startsAt = data.startsAt;
        standings = data.players;
        renderPlayers(ui.lobbyPlayers, false);
        renderPlayers(ui.standingsList, true);
        if (!ui.resultsExtra.hidden) renderPlayers(ui.resultsExtra, true);
      }
    } catch {}
    if (phase !== 'over') setTimeout(poll, POLL_MS);
  }

  let progressChain = Promise.resolve();
  function report(index: number, moves: string[], result: 'solved' | 'skipped') {
    progressChain = progressChain.then(async () => {
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          await api('POST', `${base}/run:progress`, { index, moves, result });
          return;
        } catch (e) {
          if (e instanceof ApiError && e.status < 500 && e.status !== 429) return;
        }
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      }
    });
  }

  async function begin() {
    if (playing || !session) return;
    playing = true;
    try {
      const [puzzles, started] = await Promise.all([
        api<PuzzleData[]>('GET', `${base}/puzzles`),
        api<{ run: Run; now: number }>('POST', `${base}/run:start`),
      ]);
      offset = started.now - Date.now();
      const r = started.run;
      const stats: Stats = { solved: r.solved, mistakes: r.mistakes, skipped: r.skipped, best: r.bestRating };
      ui.standings.hidden = false;
      hideCountdown(600);
      play(
        puzzles,
        { index: r.nextIndex, stats, outcomes, durationMs: storm.durationSec * 1000, elapsedMs: serverNow() - r.startedAt! },
        {
          onPuzzleDone: (index, moves, outcome) => {
            saveOutcome(index, outcome);
            report(index, moves, outcome.result);
          },
          onEnd: () => {
            ui.resultsExtra.hidden = false;
            renderPlayers(ui.resultsExtra, true);
          },
        },
      );
    } catch (e) {
      playing = false;
      ui.status.textContent = e instanceof ApiError ? e.message : 'Could not start, retrying…';
      if (e instanceof ApiError && e.code === 'too_late') {
        lockedOut = true;
        hideCountdown();
        return;
      }
      setTimeout(begin, POLL_MS);
    }
  }

  // A finished run reopened after its clock: show results instead of an empty board.
  if (run?.startedAt && serverNow() - run.startedAt >= storm.durationSec * 1000) {
    playing = true;
    ui.standings.hidden = false;
    const puzzles = await api<PuzzleData[]>('GET', `${base}/puzzles`).catch(() => []);
    play(puzzles, {
      index: run.nextIndex,
      stats: { solved: run.solved, mistakes: run.mistakes, skipped: run.skipped, best: run.bestRating },
      outcomes,
      durationMs: storm.durationSec * 1000,
      elapsedMs: storm.durationSec * 1000,
    }, { onEnd: () => (ui.resultsExtra.hidden = false) });
  } else if (session && phase !== 'over' && (startsAt === null || startsAt > serverNow())) {
    warmUp(WARMUP);
    ui.warmupNote.hidden = false;
  }

  poll();
  (function tick() {
    renderStatus();
    renderCountdown();
    if (!playing && !lockedOut && session && startsAt !== null && serverNow() >= startsAt && phase !== 'over') begin();
    setTimeout(tick, 250);
  })();
}
