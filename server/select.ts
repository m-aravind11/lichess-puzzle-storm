export interface Candidate {
  id: string;
  fen: string;
  moves: string[];
  rating: number;
}

export interface SelectOptions {
  seed: number;
  count: number;
  minRating: number;
  maxRating: number;
}

const BUCKET = 25;

export function mulberry32(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const playerMoveCount = (moves: string[]) => Math.ceil((moves.length - 1) / 2);

/** Rating-ramped set: the same candidates and seed always give the same puzzles. */
export function pickSet(candidates: Candidate[], opts: SelectOptions): Candidate[] {
  const buckets = new Map<number, Candidate[]>();
  for (const c of candidates) {
    if (c.rating < opts.minRating - BUCKET || c.rating > opts.maxRating + BUCKET) continue;
    const b = Math.floor(c.rating / BUCKET);
    if (!buckets.has(b)) buckets.set(b, []);
    buckets.get(b)!.push(c);
  }

  // Sort buckets and their contents before shuffling so output depends only on the seed, not input order.
  const rand = mulberry32(opts.seed);
  for (const [, list] of [...buckets].sort(([a], [b]) => a - b)) {
    list.sort((a, b) => a.id.localeCompare(b.id));
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
  }

  const take = (target: number) => {
    const center = Math.floor(target / BUCKET);
    for (let d = 0; d < 40; d++) {
      for (const b of d === 0 ? [center] : [center + d, center - d]) {
        const list = buckets.get(b);
        if (list?.length) return list.pop()!;
      }
    }
    throw new Error(`No puzzle left near rating ${target}`);
  };

  const picked: Candidate[] = [];
  for (let i = 0; i < opts.count; i++) {
    // sqrt curve: climbs fast early, flattens so late puzzles stay solvable.
    const t = opts.count > 1 ? Math.sqrt(i / (opts.count - 1)) : 0;
    picked.push(take(opts.minRating + t * (opts.maxRating - opts.minRating)));
  }
  return picked;
}
