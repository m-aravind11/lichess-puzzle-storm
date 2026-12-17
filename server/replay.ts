import { normalizeMove } from 'chessops/chess';
import { parseUci } from 'chessops/util';
import { Puzzle, type PuzzleData } from '../src/puzzle.js';

export interface Replay {
  solved: boolean;
  mistakes: number;
}

/** Replays a player's move attempts on one puzzle; null if the log is impossible. */
export function replay(data: PuzzleData, attempts: string[]): Replay | null {
  const puzzle = new Puzzle(data);
  puzzle.playSetupMove();
  let mistakes = 0;
  for (let i = 0; i < attempts.length; i++) {
    const move = parseUci(attempts[i]);
    // chessops wants castling as king-takes-rook; clients send king-two-squares.
    if (!move || !puzzle.pos.isLegal(normalizeMove(puzzle.pos, move))) return null;
    const result = puzzle.tryMove(move);
    if (result === 'wrong') mistakes++;
    else if (result === 'solved') return i === attempts.length - 1 ? { solved: true, mistakes } : null;
    else puzzle.playReply();
  }
  return { solved: false, mistakes };
}
