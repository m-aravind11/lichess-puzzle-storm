import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

export function parseArgs(argv = process.argv.slice(2)) {
  return Object.fromEntries(
    argv.reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
  );
}

/** Streams quality-filtered puzzles from a Lichess puzzle CSV ('-' reads stdin). */
export async function* readPuzzleCsv(path, args = {}) {
  const f = {
    maxPlayerMoves: Number(args['max-player-moves'] ?? 3),
    minPopularity: Number(args['min-popularity'] ?? 80),
    minPlays: Number(args['min-plays'] ?? 300),
    maxRd: Number(args['max-rd'] ?? 90),
  };
  const input = path === '-' ? process.stdin : createReadStream(path);
  let header;
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!header) {
      header = Object.fromEntries(line.split(',').map((h, i) => [h, i]));
      continue;
    }
    const c = line.split(',');
    const moves = c[header.Moves].split(' ');
    const p = {
      id: c[header.PuzzleId],
      fen: c[header.FEN],
      moves,
      rating: Number(c[header.Rating]),
      ratingDeviation: Number(c[header.RatingDeviation]),
      popularity: Number(c[header.Popularity]),
      plays: Number(c[header.NbPlays]),
      themes: c[header.Themes],
    };
    if (
      Math.ceil((moves.length - 1) / 2) > f.maxPlayerMoves ||
      p.popularity < f.minPopularity ||
      p.plays < f.minPlays ||
      p.ratingDeviation > f.maxRd
    )
      continue;
    yield p;
  }
}
