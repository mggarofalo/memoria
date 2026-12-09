/**
 * The judge-free half of the benchmark. A known-item query was written from one passage,
 * so its source document is a right answer whatever any judge says; a mined query whose
 * session opened a document right after the search has that document as a behavioural
 * positive. Scoring against these needs no grades, and it also measures the judge: a
 * judge that often grades a known source document as irrelevant is not to be trusted.
 */
import { RELEVANT_GRADE } from "./metrics.ts";
import type { Judgment, QualityQuery, Qrels } from "./types.ts";

/** The grade a known document stands in for: exactly what was wanted. */
const KNOWN_GRADE = 3;

export function knownDocs(query: Pick<QualityQuery, "target" | "positives">): string[] {
  return [...new Set([...(query.target ? [query.target] : []), ...(query.positives ?? [])])];
}

/** Qrels holding only each query's known documents; queries without any are left out. */
export function knownQrels(queries: readonly QualityQuery[]): Qrels {
  const qrels: Qrels = new Map();
  for (const query of queries) {
    const docs = knownDocs(query);
    if (docs.length > 0) qrels.set(query.id, new Map(docs.map((d) => [d, KNOWN_GRADE])));
  }
  return qrels;
}

export interface JudgeAccuracy {
  /** Known documents that were pooled, so the judge graded them. */
  graded: number;
  /** Known documents no configuration surfaced, so nobody graded them. */
  ungraded: number;
  /** How many graded known documents got each grade, 0 to 3. */
  byGrade: number[];
  /** Share of graded known documents the judge called relevant (grade 2 or more). */
  relevantShare: number | null;
}

/** How the judge graded the documents known to be right answers. */
export function judgeAccuracy(queries: readonly QualityQuery[], judgments: readonly Judgment[], judge = "primary"): JudgeAccuracy {
  const grades = new Map(judgments.filter((j) => j.judge === judge).map((j) => [`${j.queryId}\u0000${j.doc}`, j.grade]));
  const byGrade = [0, 0, 0, 0];
  let ungraded = 0;
  for (const query of queries) {
    for (const doc of knownDocs(query)) {
      const grade = grades.get(`${query.id}\u0000${doc}`);
      if (grade === undefined) ungraded++;
      else byGrade[grade]!++;
    }
  }
  const graded = byGrade.reduce((a, b) => a + b, 0);
  const relevant = byGrade.slice(RELEVANT_GRADE).reduce((a, b) => a + b, 0);
  return { graded, ungraded, byGrade, relevantShare: graded === 0 ? null : relevant / graded };
}
