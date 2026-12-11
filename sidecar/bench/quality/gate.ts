/**
 * The relevance gate: may a candidate configuration replace the baseline?
 *
 * It compares one per-query metric (nDCG@10 for judged queries, MRR@10 for known items)
 * and passes when both hold over the queries both runs answered:
 * - the lower end of a 95% paired-bootstrap interval on the mean Δ is at least
 *   `maxLoss` below zero (default −0.01), so a real loss bigger than that is unlikely;
 * - queries that got clearly worse (Δ < −`regressionMargin`) do not outnumber those that
 *   got clearly better, so an average held up by a few wins cannot hide many losses.
 *
 * Both thresholds are choices of the benchmark's authors, not fixed facts; they are
 * parameters so a reader can see what moving them would do.
 */

export interface GateOptions {
  maxLoss?: number;
  regressionMargin?: number;
  resamples?: number;
  seed?: number;
  /** The metric's name, for the reasons a gate fails. */
  metric?: string;
}

export interface GateResult {
  pass: boolean;
  queries: number;
  meanDelta: number;
  lower: number;
  upper: number;
  regressed: number;
  improved: number;
  reasons: string[];
}

/** A small seeded generator (mulberry32), so the same inputs always give the same interval. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(sorted: readonly number[], q: number): number {
  const at = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)));
  return sorted[at]!;
}

/** Mean of `deltas` and a 95% percentile-bootstrap interval around it. */
export function pairedBootstrap(deltas: readonly number[], resamples = 10_000, seed = 1): { mean: number; lower: number; upper: number } {
  if (deltas.length === 0) throw new Error("No paired queries to compare");
  const random = seededRandom(seed);
  const n = deltas.length;
  const means: number[] = [];
  for (let r = 0; r < resamples; r++) {
    let total = 0;
    for (let i = 0; i < n; i++) total += deltas[Math.floor(random() * n)]!;
    means.push(total / n);
  }
  means.sort((a, b) => a - b);
  return { mean: deltas.reduce((a, b) => a + b, 0) / n, lower: quantile(means, 0.025), upper: quantile(means, 0.975) };
}

/** Pairs a per-query metric by query id; a query missing or undefined on either side is left out. */
export function pairedDeltas(baseline: ReadonlyMap<string, number | null>, candidate: ReadonlyMap<string, number | null>): number[] {
  const deltas: number[] = [];
  for (const [id, before] of baseline) {
    const after = candidate.get(id);
    if (before === null || after === null || after === undefined) continue;
    deltas.push(after - before);
  }
  return deltas;
}

export function relevanceGate(baseline: ReadonlyMap<string, number | null>, candidate: ReadonlyMap<string, number | null>, options: GateOptions = {}): GateResult {
  const maxLoss = options.maxLoss ?? 0.01;
  const margin = options.regressionMargin ?? 0.05;
  const metric = options.metric ?? "nDCG@10";
  const deltas = pairedDeltas(baseline, candidate);
  const { mean, lower, upper } = pairedBootstrap(deltas, options.resamples, options.seed);
  const regressed = deltas.filter((d) => d < -margin).length;
  const improved = deltas.filter((d) => d > margin).length;
  const reasons: string[] = [];
  if (lower < -maxLoss) reasons.push(`95% lower bound of Δ${metric} is ${lower.toFixed(4)}, below −${maxLoss}`);
  if (regressed > improved) reasons.push(`${regressed} queries regressed by more than ${margin} but only ${improved} improved`);
  return { pass: reasons.length === 0, queries: deltas.length, meanDelta: mean, lower, upper, regressed, improved, reasons };
}
