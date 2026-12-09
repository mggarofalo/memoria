/**
 * Agreement between two judges over the same items, beyond what chance would give.
 * `weights` "none" is Cohen's kappa; "linear" and "quadratic" give partial credit for
 * near misses on an ordinal scale such as 0–3 grades.
 */

export type KappaWeights = "none" | "linear" | "quadratic";

function disagreement(a: number, b: number, span: number, weights: KappaWeights): number {
  if (weights === "none") return a === b ? 0 : 1;
  const d = Math.abs(a - b) / span;
  return weights === "linear" ? d : d * d;
}

/** Kappa over paired integer labels in 0..levels-1. Null when chance agreement is already total. */
export function cohenKappa(first: readonly number[], second: readonly number[], levels: number, weights: KappaWeights = "none"): number | null {
  if (first.length !== second.length) throw new Error("Both judges must label the same items");
  if (first.length === 0) return null;
  const outOfRange = [...first, ...second].find((v) => !Number.isInteger(v) || v < 0 || v >= levels);
  if (outOfRange !== undefined) throw new Error(`Label ${outOfRange} is outside 0..${levels - 1}`);
  const n = first.length;
  const span = Math.max(1, levels - 1);
  const rowTotals = new Array<number>(levels).fill(0);
  const colTotals = new Array<number>(levels).fill(0);
  let observed = 0;
  for (let i = 0; i < n; i++) {
    rowTotals[first[i]!]!++;
    colTotals[second[i]!]!++;
    observed += disagreement(first[i]!, second[i]!, span, weights);
  }
  let expected = 0;
  for (let a = 0; a < levels; a++) {
    for (let b = 0; b < levels; b++) expected += (rowTotals[a]! * colTotals[b]!) / n * disagreement(a, b, span, weights);
  }
  if (expected === 0) return null;
  return 1 - observed / expected;
}
