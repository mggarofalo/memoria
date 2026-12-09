/**
 * The `k` nearest rows, closest first, among `candidates` (every row when omitted), by the
 * distances `dist`; equal distances keep row order. Infinite distances (dead rows) never count.
 */
export function nearest(dist: Float64Array, k: number, candidates?: ArrayLike<number>): number[] {
  const heap = new MaxHeap(dist, k);
  if (candidates) {
    for (let i = 0; i < candidates.length; i++) heap.offer(candidates[i]!);
  } else {
    for (let r = 0; r < dist.length; r++) heap.offer(r);
  }
  return heap.sorted();
}

/** Row a sorts after row b: farther, or as far and later. */
function after(dist: Float64Array, a: number, b: number): boolean {
  return dist[a]! > dist[b]! || (dist[a] === dist[b] && a > b);
}

/** A bounded max-heap of rows: the root is the farthest of the `k` kept. */
class MaxHeap {
  private readonly rows: number[] = [];
  private readonly dist: Float64Array;
  private readonly k: number;

  constructor(dist: Float64Array, k: number) {
    this.dist = dist;
    this.k = k;
  }

  offer(r: number): void {
    if (this.k <= 0 || this.dist[r] === Infinity) return;
    const rows = this.rows;
    if (rows.length < this.k) {
      rows.push(r);
      this.up(rows.length - 1);
    } else if (after(this.dist, rows[0]!, r)) {
      rows[0] = r;
      this.down(0);
    }
  }

  private up(i: number): void {
    const rows = this.rows;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!after(this.dist, rows[i]!, rows[parent]!)) return;
      [rows[i], rows[parent]] = [rows[parent]!, rows[i]!];
      i = parent;
    }
  }

  private down(i: number): void {
    const rows = this.rows;
    for (;;) {
      let top = i;
      for (const c of [2 * i + 1, 2 * i + 2]) if (c < rows.length && after(this.dist, rows[c]!, rows[top]!)) top = c;
      if (top === i) return;
      [rows[i], rows[top]] = [rows[top]!, rows[i]!];
      i = top;
    }
  }

  sorted(): number[] {
    return [...this.rows].sort((a, b) => (after(this.dist, a, b) ? 1 : -1));
  }
}

/** QMD's `mergeSearchResultsByScore`: each file at its best score, best first, `limit` of them. */
export function mergeByScore<T extends { filepath: string; score: number }>(lists: T[][], limit: number): T[] {
  const best = new Map<string, T>();
  for (const list of lists) {
    for (const r of list) {
      const prev = best.get(r.filepath);
      if (!prev || r.score > prev.score) best.set(r.filepath, r);
    }
  }
  return Array.from(best.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}
