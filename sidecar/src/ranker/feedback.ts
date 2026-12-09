/**
 * Pseudo-relevance feedback from the candidates' own chunk vectors: how close each candidate
 * is to the query pulled toward what the search's best candidates are about. It helps most
 * where the query shares few words with the document, so keyword features say little.
 *
 * Each candidate's "best chunk" is its stored chunk closest to the query. Then:
 * - `prf3`: the candidate's closest chunk to unit(query + mean best chunk of the fused top 3);
 * - `prf3n`: the same without the query, unit(mean best chunk of the fused top 3);
 * - `prfs5`: as `prf3`, from the 5 candidates whose best chunk is closest to the query;
 * - `cent`: the candidate's best chunk against the mean of every candidate's best chunk.
 *
 * Candidates without vectors count as a zero vector in the means and score 0.
 */
export interface Feedback {
  prf3: number;
  prf3n: number;
  prfs5: number;
  cent: number;
}

const FUSED_TOP = 3;
const CLOSEST_TOP = 5;

/** Only ever called on Float64Arrays, which keeps it fast. */
function dot(a: Float64Array, b: Float64Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

function unit(v: Float64Array): Float64Array {
  const n = Math.sqrt(dot(v, v)) || 1;
  const out = new Float64Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i]! / n;
  return out;
}

function mean(vs: readonly Float64Array[], dim: number): Float64Array {
  const m = new Float64Array(dim);
  for (const v of vs) for (let i = 0; i < dim; i++) m[i]! += v[i]! / vs.length;
  return m;
}

function plus(a: Float64Array, b: Float64Array): Float64Array {
  const out = new Float64Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i]! + b[i]!;
  return out;
}

function closest(vectors: readonly Float64Array[], to: Float64Array): number {
  let best = -Infinity;
  for (const v of vectors) best = Math.max(best, dot(v, to));
  return vectors.length === 0 ? 0 : best;
}

/**
 * `candidates[i]` holds candidate i's unit chunk vectors in order, the candidates in fused
 * order. One `Feedback` per candidate.
 */
export function feedback(query: ArrayLike<number>, candidates: readonly (readonly Float64Array[])[]): Feedback[] {
  const q = unit(Float64Array.from(query));
  const dim = q.length;
  const sims = candidates.map((vs) => vs.map((v) => dot(v, q)));
  const best = candidates.map((vs, i) => {
    if (vs.length === 0) return new Float64Array(dim);
    const s = sims[i]!;
    return vs[s.indexOf(Math.max(...s))]!;
  });
  const top = sims.map((s) => (s.length > 0 ? Math.max(...s) : 0));
  const byCloseness = top
    .map((s, i) => [s, i] as const)
    .sort((a, b) => b[0] - a[0] || a[1] - b[1])
    .slice(0, CLOSEST_TOP)
    .map(([, i]) => best[i]!);
  const fusedTop = best.slice(0, FUSED_TOP);
  const prf3 = unit(plus(q, mean(fusedTop, dim)));
  const prf3n = unit(mean(fusedTop, dim));
  const prfs5 = unit(plus(q, mean(byCloseness, dim)));
  const centre = unit(mean(best, dim));
  return candidates.map((vs, i) => ({
    prf3: closest(vs, prf3),
    prf3n: closest(vs, prf3n),
    prfs5: closest(vs, prfs5),
    cent: dot(best[i]!, centre),
  }));
}
