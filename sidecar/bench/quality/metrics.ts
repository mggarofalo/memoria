/**
 * Graded-relevance metrics over a ranked list of documents.
 *
 * Grades run 0–3. nDCG uses the exponential gain 2^g − 1, so a perfect hit counts
 * far more than a partial one. MRR and recall are binary and count a document as
 * relevant from `RELEVANT_GRADE` up. An unjudged document counts as irrelevant;
 * `judgedAt` reports how often that assumption was needed.
 */

export const RELEVANT_GRADE = 2;

export function gain(grade: number): number {
  return 2 ** grade - 1;
}

function dcg(grades: readonly number[], k: number): number {
  let total = 0;
  for (const [i, g] of grades.slice(0, k).entries()) total += gain(g) / Math.log2(i + 2);
  return total;
}

/** nDCG@k, or null when the query has nothing judged above 0, where it is undefined. */
export function ndcgAt(ranked: readonly string[], judged: ReadonlyMap<string, number>, k: number): number | null {
  const ideal = dcg([...judged.values()].sort((a, b) => b - a), k);
  if (ideal === 0) return null;
  return dcg(ranked.map((d) => judged.get(d) ?? 0), k) / ideal;
}

/** Reciprocal rank of the first relevant document within the first k, 0 if none. */
export function reciprocalRank(ranked: readonly string[], judged: ReadonlyMap<string, number>, k = Infinity): number {
  const at = ranked.slice(0, k).findIndex((d) => (judged.get(d) ?? 0) >= RELEVANT_GRADE);
  return at < 0 ? 0 : 1 / (at + 1);
}

/** Share of the query's known relevant documents found in the first k, or null when it has none. */
export function recallAt(ranked: readonly string[], judged: ReadonlyMap<string, number>, k: number): number | null {
  const relevant = [...judged].filter(([, g]) => g >= RELEVANT_GRADE).map(([d]) => d);
  if (relevant.length === 0) return null;
  const top = new Set(ranked.slice(0, k));
  return relevant.filter((d) => top.has(d)).length / relevant.length;
}

/** Share of the first k documents that carry a judgment. Low values make the other numbers optimistic about nothing. */
export function judgedAt(ranked: readonly string[], judged: ReadonlyMap<string, number>, k: number): number | null {
  const top = ranked.slice(0, k);
  if (top.length === 0) return null;
  return top.filter((d) => judged.has(d)).length / top.length;
}

export interface QueryScores {
  ndcg10: number | null;
  mrr: number;
  recall10: number | null;
  recall40: number | null;
  judged10: number | null;
}

export function scoreQuery(ranked: readonly string[], judged: ReadonlyMap<string, number>): QueryScores {
  return {
    ndcg10: ndcgAt(ranked, judged, 10),
    mrr: reciprocalRank(ranked, judged, 10),
    recall10: recallAt(ranked, judged, 10),
    recall40: recallAt(ranked, judged, 40),
    judged10: judgedAt(ranked, judged, 10),
  };
}

export function mean(values: ReadonlyArray<number | null>): number | null {
  const kept = values.filter((v): v is number => v !== null);
  return kept.length === 0 ? null : kept.reduce((a, b) => a + b, 0) / kept.length;
}

export interface RunSummary {
  /** Queries with at least one document judged above 0; the rest have no defined nDCG. */
  queries: number;
  ndcg10: number | null;
  mrr: number | null;
  recall10: number | null;
  recall40: number | null;
  judged10: number | null;
}

/** Averages over queries that have something relevant judged, so every metric shares one denominator. */
export function summarizeScores(scores: ReadonlyArray<QueryScores>): RunSummary {
  const scored = scores.filter((s) => s.ndcg10 !== null);
  return {
    queries: scored.length,
    ndcg10: mean(scored.map((s) => s.ndcg10)),
    mrr: mean(scored.map((s) => s.mrr)),
    recall10: mean(scored.map((s) => s.recall10)),
    recall40: mean(scored.map((s) => s.recall40)),
    judged10: mean(scored.map((s) => s.judged10)),
  };
}
