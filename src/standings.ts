/** Indices of standings to show: the top `top`, plus `around` neighbours of `mine`; null marks a gap. */
export function visibleRanks(count: number, mine: number, top = 3, around = 1): (number | null)[] {
  const keep = new Set<number>();
  for (let i = 0; i < Math.min(top, count); i++) keep.add(i);
  if (mine >= 0) {
    for (let i = Math.max(0, mine - around); i <= Math.min(count - 1, mine + around); i++) keep.add(i);
  }
  const rows: (number | null)[] = [];
  let prev = -1;
  for (const i of [...keep, count].sort((a, b) => a - b)) {
    // Hiding a single row behind "…" saves no space, so show it.
    if (i - prev === 2) rows.push(prev + 1);
    else if (i - prev > 2) rows.push(null);
    if (i < count) rows.push(i);
    prev = i;
  }
  return rows;
}
