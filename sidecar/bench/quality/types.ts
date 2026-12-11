/**
 * Shapes shared by the relevance benchmark. The data itself (queries, runs,
 * judgments) is private and lives outside the repository; only these shapes and
 * the code that reads them are here.
 */

export type Split = "dev" | "test";

export type QueryKind = "real" | "bench" | "known-item";

export interface QualityQuery {
  id: string;
  kind: QueryKind;
  query: string;
  intent?: string;
  /** Collections the search is limited to. Absent means the server's defaults. */
  collections?: string[];
  /** Queries in one group always land in the same split, so near-duplicates cannot straddle it. */
  group: string;
  split?: Split;
  /**
   * Sessions whose documents may not count for this query: the session that issued a
   * mined query contains the query itself, which would make it trivially "found".
   */
  excludeSessions?: string[];
  /** For a known-item query, the document it was written from. */
  target?: string;
  /** For a known-item query, how it was written: keywords, question, recall or paraphrase. */
  style?: string;
  /**
   * For a mined query, the documents the issuing session opened right after the search:
   * behavioural positives, which no judge graded.
   */
  positives?: string[];
}

/** One retrieved document, as a run records it. */
export interface RunHit {
  /** `collection/path`. The unit that is judged. */
  doc: string;
  title: string;
  score: number;
  /** The passage the search picked as best; what the judge reads. */
  chunk: string;
  /** The session the document came from, when its frontmatter names one. */
  session: string | null;
}

/** One configuration's answer to one query. */
export interface RunRecord {
  config: string;
  queryId: string;
  tookMs: number;
  hits: RunHit[];
  error?: string;
}

/** A graded judgment, 0 (irrelevant) to 3 (exactly what was wanted). */
export interface Judgment {
  queryId: string;
  doc: string;
  grade: number;
  /** Which judge produced it, so a second pass can be compared with the first. */
  judge: string;
}

/** Judgments for one query, by document. */
export type Qrels = Map<string, Map<string, number>>;
