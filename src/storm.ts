import { play, type Stats } from './game';
import type { PuzzleData } from './puzzle';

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

const $ = (id: string) => document.getElementById(id)!;
const ui = {
  lobby: $('lobby'),
  title: $('storm-name'),
  meta: $('storm-meta'),
  status: $('storm-status'),
  joinForm: $('join-form') as HTMLFormElement,
  nameInput: $('join-name') as HTMLInputElement,
  joinError: $('join-error'),
  lobbyPlayers: $('lobby-players'),
  standings: $('standings'),
  standingsList: $('standings-list'),
  resultsExtra: $('results-extra'),
};

export async function runStorm(code: string) {
  const base = `/api/storms/${code}`;
  const sessionKey = `storm:${code}`;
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

  ui.lobby.hidden = false;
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
  }

  function renderStatus() {
    if (playing || lockedOut) return;
    let text: string;
    if (phase === 'over') text = 'This storm is over.';
    else if (!session && !storm.joinable) text = 'Joining has closed for this storm.';
    else if (startsAt === null) text = session ? 'Waiting for the host to start…' : 'Pick a name to join.';
    else {
      const ms = startsAt - serverNow();
      if (ms > 0) {
        const s = Math.ceil(ms / 1000);
        text = `Starts in ${s >= 3600 ? `${Math.floor(s / 3600)}h ` : ''}${Math.floor((s % 3600) / 60)}:${String(s % 60).padStart(2, '0')}`;
      } else text = session ? 'Starting…' : 'Pick a name to join — the storm is live.';
    }
    ui.status.textContent = text;
  }

  function renderPlayers(target: HTMLElement, limit: number) {
    const me = session?.playerId;
    const rows = standings.slice(0, limit);
    const mine = standings.findIndex((p) => p.id === me);
    if (mine >= limit) rows.push(standings[mine]);
    target.replaceChildren(
      ...rows.map((p) => {
        const li = document.createElement('li');
        li.classList.toggle('me', p.id === me);
        li.classList.toggle('done', p.state === 'done');
        const rank = document.createElement('span');
        rank.className = 'rank';
        rank.textContent = String(standings.indexOf(p) + 1);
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
        renderPlayers(ui.lobbyPlayers, 100);
        renderPlayers(ui.standingsList, 10);
        if (!ui.resultsExtra.hidden) renderPlayers(ui.resultsExtra, 20);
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
      ui.lobby.hidden = true;
      ui.standings.hidden = false;
      play(
        puzzles,
        { index: r.nextIndex, stats, durationMs: storm.durationSec * 1000, elapsedMs: serverNow() - r.startedAt! },
        {
          onPuzzleDone: report,
          onEnd: () => {
            ui.resultsExtra.hidden = false;
            renderPlayers(ui.resultsExtra, 20);
          },
        },
      );
    } catch (e) {
      playing = false;
      ui.status.textContent = e instanceof ApiError ? e.message : 'Could not start, retrying…';
      if (e instanceof ApiError && e.code === 'too_late') {
        lockedOut = true;
        return;
      }
      setTimeout(begin, POLL_MS);
    }
  }

  ui.joinForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    ui.joinError.textContent = '';
    try {
      const joined = await api<Session>('POST', `${base}/players`, { name: ui.nameInput.value });
      session = { playerId: joined.playerId, token: joined.token, name: joined.name };
      localStorage.setItem(sessionKey, JSON.stringify(session));
      ui.joinForm.hidden = true;
      renderStatus();
      etag = null;
    } catch (e) {
      ui.joinError.textContent = e instanceof Error ? e.message : 'Could not join';
    }
  });

  ui.joinForm.hidden = !!session || !storm.joinable;
  if (!ui.joinForm.hidden) ui.nameInput.focus();

  // A finished run reopened after its clock: show results instead of an empty board.
  if (run?.startedAt && serverNow() - run.startedAt >= storm.durationSec * 1000) {
    playing = true;
    ui.lobby.hidden = true;
    ui.standings.hidden = false;
    play([], {
      index: run.nextIndex,
      stats: { solved: run.solved, mistakes: run.mistakes, skipped: run.skipped, best: run.bestRating },
      durationMs: storm.durationSec * 1000,
    }, { onEnd: () => (ui.resultsExtra.hidden = false) });
  }

  poll();
  (function tick() {
    renderStatus();
    if (!playing && !lockedOut && session && startsAt !== null && serverNow() >= startsAt && phase !== 'over') begin();
    setTimeout(tick, 250);
  })();
}
