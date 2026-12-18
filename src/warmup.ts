import type { PuzzleData } from './puzzle';

export const WARMUP: PuzzleData[] = [
  { id: 'warmup-1', fen: '6k1/1p3ppp/8/8/8/8/5PPP/R5K1 b - - 0 1', moves: ['b7b6', 'a1a8'], rating: 0 },
  { id: 'warmup-2', fen: '4k3/pp3ppp/8/4n3/8/2Q5/PP3PPP/6K1 w - - 0 1', moves: ['c3d3', 'e5d3'], rating: 0 },
  { id: 'warmup-3', fen: 'r3k3/5ppp/8/3N4/8/8/5PPP/6K1 b - - 0 1', moves: ['h7h6', 'd5c7', 'e8e7', 'c7a8'], rating: 0 },
];
