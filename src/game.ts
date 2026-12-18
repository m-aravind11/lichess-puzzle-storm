import '@lichess-org/chessground/assets/chessground.base.css';
import '@lichess-org/chessground/assets/chessground.brown.css';
import '@lichess-org/chessground/assets/chessground.cburnett.css';

import { Chessground } from '@lichess-org/chessground';
import type { Key } from '@lichess-org/chessground/types';
import { Chess } from 'chessops/chess';
import { chessgroundDests } from 'chessops/compat';
import { makeFen, parseFen } from 'chessops/fen';
import { makeSan } from 'chessops/san';
import type { Color, Move } from 'chessops/types';
import { makeSquare, makeUci, parseSquare, parseUci } from 'chessops/util';
import { Puzzle, type PuzzleData } from './puzzle';
import { bindMuteButton, sound } from './sound';

export interface Stats {
  solved: number;
  mistakes: number;
  skipped: number;
  best: number;
}

export interface Outcome {
  result: 'solved' | 'skipped';
  mistakes: number;
}

export interface PlayOptions {
  index?: number;
  stats?: Stats;
  outcomes?: Outcome[];
  durationMs: number;
  elapsedMs?: number;
}

export interface GameHooks {
  onPuzzleDone?(index: number, attempts: string[], outcome: Outcome): void;
  onEnd?(stats: Stats): void;
}

const REPLY_DELAY_MS = 120;

const $ = (id: string) => document.getElementById(id)!;
const ui = {
  panel: $('panel'),
  board: $('board'),
  clock: $('clock'),
  solved: $('solved'),
  mistakes: $('mistakes'),
  skipped: $('skipped'),
  rating: $('rating'),
  turn: $('turn'),
  skip: $('skip') as HTMLButtonElement,
  results: $('results'),
  resultsBody: $('results-body'),
  resultsPuzzles: $('results-puzzles'),
  resultsPuzzleList: $('results-puzzle-list'),
  reviewTitle: $('review-title'),
  reviewMoves: $('review-moves'),
  reviewPrev: $('review-prev') as HTMLButtonElement,
  reviewNext: $('review-next') as HTMLButtonElement,
  reviewLink: $('review-link') as HTMLAnchorElement,
  reviewBack: $('review-back') as HTMLButtonElement,
};

let mode: 'warmup' | 'run' | 'review' = 'warmup';
let puzzles: PuzzleData[] = [];
let opts: PlayOptions = { durationMs: 0 };
let hooks: GameHooks = {};
let puzzle: Puzzle;
let index = 0;
let attempts: string[] = [];
let puzzleMistakes = 0;
let outcomes: Outcome[] = [];
let lastMove: Move | undefined;
let startedAt: number | null = null;
let over = false;
let stats: Stats = { solved: 0, mistakes: 0, skipped: 0, best: 0 };

const cg = Chessground(ui.board, {
  movable: { free: false, showDests: true, events: { after: onUserMove } },
  premovable: { enabled: false },
  highlight: { lastMove: true, check: true },
  animation: { enabled: true, duration: 160 },
});

const moveKeys = (m: Move): Key[] =>
  'from' in m ? [makeSquare(m.from) as Key, makeSquare(m.to) as Key] : [makeSquare(m.to) as Key];

const duration = () => opts.durationMs;
const pieceCount = () => puzzle.pos.board.occupied.size();

function moveSound(piecesBefore: number) {
  if (pieceCount() < piecesBefore) sound.capture();
  else sound.move();
}

function sync() {
  const pos = puzzle.pos;
  const playerTurn = !over && pos.turn === puzzle.playerColor;
  cg.set({
    fen: makeFen(pos.toSetup()),
    turnColor: pos.turn,
    check: pos.isCheck(),
    lastMove: lastMove && moveKeys(lastMove),
    movable: {
      color: playerTurn ? puzzle.playerColor : undefined,
      dests: playerTurn ? chessgroundDests(pos) : new Map(),
    },
  });
}

function showTurn(color: Color) {
  ui.turn.textContent = `${color === 'white' ? 'White' : 'Black'} to move`;
  ui.turn.dataset.color = color;
}

function loadPuzzle() {
  if (index >= puzzles.length) {
    if (mode !== 'warmup') return endRun();
    index = 0;
  }
  puzzle = new Puzzle(puzzles[index]);
  attempts = [];
  puzzleMistakes = 0;
  lastMove = undefined;
  cg.set({ animation: { enabled: false } });
  cg.set({ orientation: puzzle.playerColor, fen: puzzle.data.fen, lastMove: undefined, check: false });
  cg.set({ animation: { enabled: true } });
  lastMove = puzzle.playSetupMove();
  sync();
  ui.rating.textContent = String(puzzle.data.rating);
  showTurn(puzzle.playerColor);
}

function finishPuzzle(result: Outcome['result']) {
  if (mode === 'run') {
    const outcome = { result, mistakes: puzzleMistakes };
    outcomes[index] = outcome;
    hooks.onPuzzleDone?.(index, attempts, outcome);
  }
  index++;
  loadPuzzle();
}

function onUserMove(orig: Key, dest: Key) {
  if (mode === 'review') return;
  if (mode === 'run' && (over || timeLeft() <= 0)) return endRun();
  const from = parseSquare(orig)!;
  const to = parseSquare(dest)!;
  const isPromotion = puzzle.pos.board.get(from)?.role === 'pawn' && (to >> 3 === 0 || to >> 3 === 7);
  const move: Move = isPromotion ? puzzle.expectedPromotion(from, to) ?? { from, to, promotion: 'queen' } : { from, to };
  attempts.push(makeUci(move));

  const before = pieceCount();
  const result = puzzle.tryMove(move);
  if (result === 'wrong') {
    sound.bad();
    puzzleMistakes++;
    if (mode === 'run') stats.mistakes++;
    flash('bad');
    sync();
  } else if (result === 'solved') {
    sound.good();
    if (mode === 'run') {
      stats.solved++;
      stats.best = Math.max(stats.best, puzzle.data.rating);
    }
    flash('good');
    finishPuzzle('solved');
  } else {
    moveSound(before);
    lastMove = move;
    sync();
    const current = puzzle;
    setTimeout(() => {
      if (over || puzzle !== current) return;
      const beforeReply = pieceCount();
      lastMove = puzzle.playReply();
      moveSound(beforeReply);
      sync();
    }, REPLY_DELAY_MS);
  }
  renderStats();
}

function skip() {
  if (over || mode !== 'run') return;
  stats.skipped++;
  finishPuzzle('skipped');
  renderStats();
}

function flash(kind: 'good' | 'bad') {
  ui.board.classList.remove('good', 'bad');
  void ui.board.offsetWidth;
  ui.board.classList.add(kind);
}

function renderStats() {
  ui.solved.textContent = String(stats.solved);
  ui.mistakes.textContent = String(stats.mistakes);
  ui.skipped.textContent = String(stats.skipped);
}

const timeLeft = () => (startedAt === null ? duration() : duration() - (performance.now() - startedAt));

function startClock(elapsedMs: number) {
  startedAt = performance.now() - elapsedMs;
  requestAnimationFrame(tick);
}

let shownSeconds = -1;
function renderClock(ms: number) {
  const s = Math.ceil(Math.max(0, ms) / 1000);
  if (s === shownSeconds) return;
  shownSeconds = s;
  ui.clock.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  ui.clock.classList.toggle('low', s <= 30);
}

function tick() {
  if (over) return;
  const left = timeLeft();
  renderClock(left);
  if (left <= 0) return endRun();
  requestAnimationFrame(tick);
}

function endRun() {
  if (over) return;
  over = true;
  renderClock(timeLeft());
  if (puzzle) sync();
  ui.resultsBody.innerHTML = `
    <div class="big">${stats.solved}<span>solved</span></div>
    <dl>
      <dt>Mistakes</dt><dd>${stats.mistakes}</dd>
      <dt>Skipped</dt><dd>${stats.skipped}</dd>
      <dt>Highest solved</dt><dd>${stats.best || '–'}</dd>
      <dt>Reached puzzle</dt><dd>#${index + 1}</dd>
    </dl>`;
  renderPuzzleList();
  ui.results.hidden = false;
  hooks.onEnd?.({ ...stats });
}

function renderPuzzleList() {
  const reached = puzzles.slice(0, index + 1);
  ui.resultsPuzzles.hidden = !reached.length;
  ui.resultsPuzzleList.replaceChildren(
    ...reached.map((p, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      const outcome = outcomes[i];
      b.className = outcome ? outcome.result : 'unfinished';
      b.textContent = String(p.rating);
      b.title = `Puzzle ${i + 1}: see solution`;
      b.addEventListener('click', () => openReview(i));
      return b;
    }),
  );
}

interface Frame {
  fen: string;
  turn: Color;
  check: boolean;
  last?: Key[];
  san?: string;
}

let frames: Frame[] = [];
let frameAt = 0;

function openReview(i: number) {
  const data = puzzles[i];
  const pos = Chess.fromSetup(parseFen(data.fen).unwrap()).unwrap();
  const playerColor: Color = pos.turn === 'white' ? 'black' : 'white';
  frames = [{ fen: data.fen, turn: pos.turn, check: pos.isCheck() }];
  for (const uci of data.moves) {
    const move = parseUci(uci)!;
    const san = makeSan(pos, move);
    pos.play(move);
    frames.push({ fen: makeFen(pos.toSetup()), turn: pos.turn, check: pos.isCheck(), last: moveKeys(move), san });
  }

  mode = 'review';
  ui.results.hidden = true;
  ui.panel.dataset.view = 'review';
  const outcome = outcomes[i];
  ui.reviewTitle.textContent = `Puzzle ${i + 1} · ${data.rating}${outcome ? ` · ${outcome.result === 'solved' ? 'Solved' : 'Skipped'}` : ''}`;
  ui.reviewLink.href = `https://lichess.org/training/${encodeURIComponent(data.id)}`;
  ui.reviewMoves.replaceChildren(
    ...frames.slice(2).map((f, k) => {
      const li = document.createElement('li');
      li.textContent = f.san!;
      li.classList.toggle('mine', k % 2 === 0);
      li.addEventListener('click', () => showFrame(k + 2));
      return li;
    }),
  );
  showTurn(playerColor);
  cg.set({ animation: { enabled: false } });
  cg.set({ orientation: playerColor, movable: { color: undefined, dests: new Map() } });
  showFrame(1);
  cg.set({ animation: { enabled: true } });
}

function showFrame(k: number) {
  frameAt = Math.max(1, Math.min(frames.length - 1, k));
  const f = frames[frameAt];
  cg.set({ fen: f.fen, turnColor: f.turn, check: f.check, lastMove: f.last });
  [...ui.reviewMoves.children].forEach((li, j) => li.classList.toggle('current', j + 2 === frameAt));
  ui.reviewPrev.disabled = frameAt <= 1;
  ui.reviewNext.disabled = frameAt >= frames.length - 1;
}

function closeReview() {
  mode = 'run';
  ui.panel.dataset.view = 'run';
  ui.results.hidden = false;
}

export function warmUp(set: PuzzleData[]) {
  mode = 'warmup';
  puzzles = set;
  index = 0;
  over = false;
  loadPuzzle();
}

export function play(set: PuzzleData[], options: PlayOptions, gameHooks: GameHooks = {}) {
  mode = 'run';
  ui.panel.dataset.view = 'run';
  puzzles = set;
  opts = options;
  hooks = gameHooks;
  index = options.index ?? 0;
  stats = { ...(options.stats ?? { solved: 0, mistakes: 0, skipped: 0, best: 0 }) };
  outcomes = [...(options.outcomes ?? [])];
  startedAt = null;
  over = false;
  shownSeconds = -1;
  ui.results.hidden = true;
  renderClock(duration());
  renderStats();
  loadPuzzle();
  if (!over) startClock(options.elapsedMs ?? 0);
}

ui.skip.addEventListener('click', skip);
ui.reviewPrev.addEventListener('click', () => showFrame(frameAt - 1));
ui.reviewNext.addEventListener('click', () => showFrame(frameAt + 1));
ui.reviewBack.addEventListener('click', closeReview);
addEventListener('keydown', (e) => {
  if (mode !== 'review') return;
  if (e.key === 'ArrowLeft') showFrame(frameAt - 1);
  else if (e.key === 'ArrowRight') showFrame(frameAt + 1);
  else if (e.key === 'Escape') closeReview();
});
bindMuteButton($('sound') as HTMLButtonElement);
