/** How two `searchVec` answers differ: shared by bench/vector-gate.ts and the vector index tests. */

export const SCORE_TOLERANCE = 1e-5;

export interface Hit {
  filepath: string;
  score: number;
  [field: string]: unknown;
}

type Verdict = { verdict: "same" | "tie-order" | "different"; maxScoreDiff: number; detail?: string };

function maxScoreDiff(a: Hit[], byFile: Map<string, Hit>): number {
  let max = 0;
  for (const h of a) {
    const other = byFile.get(h.filepath);
    if (other) max = Math.max(max, Math.abs(other.score - h.score));
  }
  return max;
}

/** The first field other than the score that differs between same-file hits, if any. */
function differingField(a: Hit[], byFile: Map<string, Hit>): string | undefined {
  for (const h of a) {
    const other = byFile.get(h.filepath)!;
    const field = Object.keys(h).find((f) => f !== "score" && JSON.stringify(h[f]) !== JSON.stringify(other[f]));
    if (field) return field;
  }
  return undefined;
}

/** How `b` differs from `a`, the reference: nothing, only near-tie order, or more. */
export function compareHits(a: Hit[], b: Hit[]): Verdict {
  const byFile = new Map(b.map((h) => [h.filepath, h]));
  const diff = maxScoreDiff(a, byFile);
  if (a.length !== b.length || a.some((h) => !byFile.has(h.filepath))) return { verdict: "different", maxScoreDiff: diff, detail: "file sets differ" };
  const field = differingField(a, byFile);
  if (field) return { verdict: "different", maxScoreDiff: diff, detail: `field ${field}` };
  if (diff > SCORE_TOLERANCE) return { verdict: "different", maxScoreDiff: diff, detail: "scores" };
  if (a.every((h, i) => b[i]!.filepath === h.filepath)) return { verdict: "same", maxScoreDiff: diff };
  // Out of order only where scores tie within tolerance.
  const tiesOnly = a.every((h, i) => b[i]!.filepath === h.filepath || Math.abs(b[i]!.score - h.score) <= SCORE_TOLERANCE);
  return tiesOnly ? { verdict: "tie-order", maxScoreDiff: diff } : { verdict: "different", maxScoreDiff: diff, detail: "order" };
}

export function overlap(a: Hit[], b: Hit[], n: number): number {
  const top = new Set(a.slice(0, n).map((h) => h.filepath));
  return b.slice(0, n).filter((h) => top.has(h.filepath)).length;
}

