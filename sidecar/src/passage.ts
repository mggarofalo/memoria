/**
 * What the reranker is asked to score: which of a search's fused candidates, and the text
 * of each. Pure functions; `src/rerank-input.ts` applies them to QMD's store.
 *
 * Reranking is most of a reranked search's time, and it grows with the prompt tokens sent:
 * about 900 per candidate for QMD's 3,600-character chunk. Two cuts keep the ranking as good
 * on the relevance benchmark (bench/quality, gate R) and send fewer tokens:
 *
 * - **Fewer deep candidates.** QMD reranks up to 40 candidates in fused (RRF) order. Past
 *   the first `RERANK_HEAD`, a candidate only the keyword search found rarely reaches the
 *   top ten, so only the deeper ones the vector search also found are scored, and none past
 *   `RERANK_DEPTH`.
 * - **Less noise per passage.** Transcripts carry ids, hashes and opaque strings that cost
 *   many tokens and say nothing about relevance. They are replaced by short placeholders.
 *
 * Shorter windows of the chunk were measured too, and lost quality; see the change's design.
 */

export interface RerankCandidate {
  file: string;
  text: string;
}

/** Candidates scored whatever list found them. */
export const RERANK_HEAD = 15;
/** No candidate deeper than this is scored, unless the caller set the candidate limit. */
export const RERANK_DEPTH = 30;

/**
 * The candidates to score, in the order given: the first `RERANK_HEAD`, then the deeper ones
 * up to `RERANK_DEPTH` that vector search found. `all` keeps every one, for a caller that set
 * its own candidate limit.
 */
export function chooseCandidates<T extends RerankCandidate>(candidates: readonly T[], foundByVector: ReadonlySet<string>, all: boolean): T[] {
  if (all) return [...candidates];
  return candidates.filter((c, i) => i < RERANK_HEAD || (i < RERANK_DEPTH && foundByVector.has(c.file)));
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const PREFIXED_ID = /\b(?:toolu|call|msg|req|chatcmpl|resp)_[A-Za-z0-9]{8,}\b/g;
const HEX = /\b[0-9a-f]{16,}\b/gi;
const BLOB = /[A-Za-z0-9+/=_-]{40,}/g;
const RULE = /([-=_*#~|:+])\1{3,}/g;
const SPACES = /[ \t]{2,}/g;
const BLANK_LINES = /\n{3,}/g;

/**
 * The passage with token-expensive noise replaced: UUIDs and prefixed ids (`<id>`), hex
 * strings of 16 or more digits (`<hex>`), unbroken runs of 40 or more id-like characters
 * (`<blob>`), runs of a repeated rule character (kept to three), and runs of blanks.
 */
export function cleanPassage(text: string): string {
  return text
    .replace(UUID, "<id>")
    .replace(PREFIXED_ID, "<id>")
    .replace(HEX, "<hex>")
    .replace(BLOB, "<blob>")
    .replace(RULE, "$1$1$1")
    .replace(SPACES, " ")
    .replace(BLANK_LINES, "\n\n");
}
