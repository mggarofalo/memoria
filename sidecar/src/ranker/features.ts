/**
 * The learned ranker's features: numbers about one search's candidates that the search has
 * already paid for. Its lexical rank and score, its vector rank and score, where reciprocal
 * rank fusion put it, how close the query's vector is to each of the document's stored chunk
 * vectors (and to that vector moved toward the best candidates), and how many of the query's
 * words the document, its title, its path and the passage QMD picked for it contain. Some
 * describe the query against all its candidates, such as how many words the best one holds.
 *
 * The model in `model.json` was trained on exactly these columns, in this order. Changing
 * any of them means retraining it, so the order is pinned by test/ranker.test.ts
 * against vectors the training code computed.
 */

import type { Feedback } from "./feedback.ts";

export interface ChunkSim {
  /** Character offset of the stored chunk in the body. */
  pos: number;
  /** Cosine similarity of the chunk's vector to the query's. */
  sim: number;
}

export interface RankCandidate {
  /** `collection/path`. */
  displayPath: string;
  title: string;
  body: string;
  /** The passage QMD picked for the reranker, and where it starts in the body. */
  bestChunk: string;
  bestChunkPos: number;
  /** 1-based place in the fused list. */
  rrfRank: number;
  /** The fused score, top-rank bonus included, and the bonus alone. */
  rrfTotal: number;
  topBonus: number;
  /** Place (1-based) and score in the query's own keyword and vector lists, when it is in them. */
  fts?: { rank: number; score: number };
  vec?: { rank: number; score: number };
  /** Every stored chunk of the document, in order. */
  chunks: readonly ChunkSim[];
  /** Similarities to the query moved toward the search's best candidates (src/ranker/feedback.ts). */
  feedback: Feedback;
}

export const FEATURES = [
  "rrf_rank", "rrf_total", "rrf_rel", "top_bonus",
  "has_fts", "fts_score", "fts_rank", "fts_rel",
  "has_vec", "vec_score", "vec_rank", "vec_rel",
  "sim_max", "sim_2nd", "sim_top3", "sim_mean", "sim_first", "sim_kw", "sim_argmax_frac",
  "sim_max_rel", "sim_max_rank", "sim_top3_rel", "sim_kw_rel", "n_close",
  "log_chunks", "log_len",
  "cov_title", "cov_chunk", "cov_body", "cov_path", "cov_chunk_intent", "cov_body_intent",
  "tf_body", "phrase_body",
  "coll_claude", "coll_codex", "coll_chatgpt", "is_part",
  "age_rel", "age_rank",
  "q_terms", "n_cands",
  "idf_cov_body", "idf_cov_chunk", "idf_cov_title", "idf_cov_maxsim_chunk", "best_chunk_cov", "best_combo",
  "sim_z", "sim_maxchunk_cov", "kw_count_chunk",
  "sim_std", "sim_lse", "sim_near_n", "sim_max_minus_mean",
  "sim_max_pct", "sim_top3_pct", "sim_lse_pct", "vec_rank_pct", "fts_rank_pct",
  "q_best_idf_cov", "q_mean_idf_cov", "q_best_sim", "q_sim_gap", "q_n_fts", "q_is_question", "q_len_words",
  "idf_cov_minus_best", "sim_max_minus_10th",
  "prf3", "prf3_pct", "prf3_rel", "prf3n", "prf3n_pct", "prfs5", "prfs5_pct", "prfs5_rel", "cent", "cent_pct",
] as const;

export type Feature = (typeof FEATURES)[number];

/** Rank given to a candidate missing from a list: below the list's 20. */
const ABSENT_RANK = 30;
const STOP = new Set("the a an and or of to in on for with is are was were be by at it this that from as how what when where why which who does did do can".split(" "));
const DATE = /(\d{4})-(\d{2})-(\d{2})/;
const QUESTION_WORDS = new Set("what how why where when which who did does do can is was".split(" "));

/** Distinct lowercase words of more than two letters or digits, stop words left out, in order. */
export function terms(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return [...new Set(words.filter((t) => t.length > 2 && !STOP.has(t)))];
}

/** Days since 2000 of the first date in the path, roughly; only differences are used. */
function dayOf(path: string): number | null {
  const m = DATE.exec(path);
  if (!m) return null;
  return (Number(m[1]) - 2000) * 365.25 + (Number(m[2]) - 1) * 30.44 + Number(m[3]);
}

/** Non-overlapping occurrences of `term` in `text`. */
function count(text: string, term: string): number {
  let n = 0;
  for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + term.length)) n++;
  return n;
}

function share(words: readonly string[], text: string): number {
  return words.length === 0 ? 0 : words.filter((t) => text.includes(t)).length / words.length;
}

function argmax(values: readonly number[]): number {
  let best = 0;
  for (let i = 1; i < values.length; i++) if (values[i]! > values[best]!) best = i;
  return best;
}

function mean(values: readonly number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

type Row = Record<Feature, number> & { day: number | null };

/**
 * A lowercased body and where each word asked about occurs in it, found once: a search's
 * candidates hold about a megabyte of text, which repeated `includes` would scan many times.
 */
class Body {
  readonly text: string;
  private readonly at = new Map<string, number[]>();

  constructor(text: string) {
    this.text = text;
  }

  /** Every start of `term`, overlapping ones included, in order. */
  positions(term: string): number[] {
    let found = this.at.get(term);
    if (!found) {
      found = [];
      for (let i = this.text.indexOf(term); i >= 0; i = this.text.indexOf(term, i + 1)) found.push(i);
      this.at.set(term, found);
    }
    return found;
  }

  has(term: string): boolean {
    return this.positions(term).length > 0;
  }

  /** Non-overlapping occurrences, as `String.prototype.split` would count them, up to `cap`. */
  count(term: string, cap: number): number {
    let n = 0;
    let next = 0;
    for (const p of this.positions(term)) {
      if (p < next) continue;
      if (++n >= cap) break;
      next = p + term.length;
    }
    return n;
  }

  /** Whether `term` lies wholly inside [from, to). */
  hasWithin(term: string, from: number, to: number): boolean {
    const found = this.positions(term);
    let lo = 0;
    let hi = found.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (found[mid]! < from) lo = mid + 1;
      else hi = mid;
    }
    return lo < found.length && found[lo]! + term.length <= to;
  }
}

/** The query words weighted by how few candidates hold them, summed over those a text holds. */
interface IdfCoverage {
  (has: (term: string) => boolean): number;
}

function idfCoverage(queryTerms: readonly string[], bodies: readonly Body[]): IdfCoverage {
  const n = Math.max(1, bodies.length);
  const idf = new Map(queryTerms.map((t) => [t, Math.log((n + 1) / (bodies.filter((b) => b.has(t)).length + 0.5))]));
  const total = [...idf.values()].reduce((a, b) => a + b, 0) || 1;
  return (has) => (queryTerms.length === 0 ? 0 : queryTerms.reduce((sum, t) => sum + (has(t) ? idf.get(t)! : 0), 0) / total);
}

const within = (text: string) => (t: string) => text.includes(t);

/** How sharply `sim_lse`, a soft maximum of the chunk similarities, favours the best chunk. */
const SOFT_MAX_SHARPNESS = 20;

function similarityFeatures(c: RankCandidate) {
  const sims = c.chunks.map((x) => x.sim);
  const sorted = sims.length > 0 ? [...sims].sort((a, b) => b - a) : [0];
  let kw = 0;
  c.chunks.forEach((x, i) => {
    if (x.pos <= c.bestChunkPos + 1) kw = i;
  });
  const max = sims.length > 0 ? sorted[0]! : 0;
  const m = sims.length > 0 ? mean(sims) : 0;
  return {
    sims,
    top: argmax(sims),
    sim_std: sims.length > 0 ? Math.sqrt(mean(sims.map((x) => (x - m) ** 2))) : 0,
    sim_lse: sims.length > 0 ? max + Math.log(sims.reduce((a, x) => a + Math.exp(SOFT_MAX_SHARPNESS * (x - max)), 0)) / SOFT_MAX_SHARPNESS : 0,
    sim_near_n: sims.filter((x) => x >= max - 0.05).length,
    sim_max_minus_mean: max - m,
    sim_max: sorted[0]!,
    sim_2nd: sorted[1] ?? sorted[0]!,
    sim_top3: mean(sorted.slice(0, 3)),
    sim_mean: sims.length > 0 ? mean(sims) : 0,
    sim_first: sims[0] ?? 0,
    sim_kw: sims.length > 0 ? sims[kw]! : 0,
  };
}

function place(p: { rank: number; score: number } | undefined) {
  return p ? { has: 1, score: p.score, rank: p.rank } : { has: 0, score: 0, rank: ABSENT_RANK };
}

/** Where the candidate stood in the fused, keyword and vector lists. */
function listFeatures(c: RankCandidate) {
  const fts = place(c.fts);
  const vec = place(c.vec);
  return {
    rrf_rank: c.rrfRank,
    rrf_total: c.rrfTotal,
    top_bonus: c.topBonus,
    has_fts: fts.has,
    fts_score: fts.score,
    fts_rank: fts.rank,
    has_vec: vec.has,
    vec_score: vec.score,
    vec_rank: vec.rank,
  };
}

function collectionFeatures(displayPath: string) {
  const collection = displayPath.split("/", 1)[0];
  return {
    coll_claude: collection === "claude-sessions" ? 1 : 0,
    coll_codex: collection === "codex-sessions" ? 1 : 0,
    coll_chatgpt: collection === "chatgpt-sessions" ? 1 : 0,
    is_part: displayPath.toLowerCase().includes("_part-") ? 1 : 0,
  };
}

/** Lexical coverage of each stored chunk's text, next to its similarity. */
function pieceFeatures(c: RankCandidate, body: Body, s: ReturnType<typeof similarityFeatures>, icov: IdfCoverage) {
  const end = body.text.length;
  const spans = s.sims.length > 0 ? c.chunks.map((x, i) => [Math.min(x.pos, end), Math.min(c.chunks[i + 1]?.pos ?? end, end)] as const) : [[0, end] as const];
  const cov = spans.map(([from, to]) => icov((t) => body.hasWithin(t, from, to)));
  const combo = cov.map((v, i) => (s.sims[i] ?? 0) + 0.1 * v);
  return {
    idf_cov_maxsim_chunk: cov[s.top]!,
    best_chunk_cov: Math.max(...cov),
    best_combo: Math.max(...combo),
    sim_maxchunk_cov: cov[s.top]! * s.sim_max,
  };
}

interface QueryWords {
  text: string;
  terms: readonly string[];
  intent: readonly string[];
  icov: IdfCoverage;
}

function shareOf(words: readonly string[], has: (t: string) => boolean): number {
  return words.length === 0 ? 0 : words.filter(has).length / words.length;
}

function lexicalFeatures(c: RankCandidate, body: Body, q: QueryWords) {
  const chunk = c.bestChunk.toLowerCase();
  const title = c.title.toLowerCase();
  const path = c.displayPath.toLowerCase();
  return {
    cov_title: share(q.terms, title),
    cov_chunk: share(q.terms, chunk),
    cov_body: shareOf(q.terms, (t) => body.has(t)),
    cov_path: share(q.terms, path),
    cov_chunk_intent: share(q.intent, chunk),
    cov_body_intent: shareOf(q.intent, (t) => body.has(t)),
    tf_body: q.terms.reduce((a, t) => a + body.count(t, 50), 0) / (1 + Math.log1p(body.text.length)),
    phrase_body: body.text.includes(q.text.toLowerCase()) ? 1 : 0,
    idf_cov_body: q.icov((t) => body.has(t)),
    idf_cov_chunk: q.icov(within(chunk)),
    idf_cov_title: q.icov(within(`${title} ${path}`)),
    kw_count_chunk: q.terms.reduce((a, t) => a + count(chunk, t), 0) / (1 + chunk.length / 1000),
  };
}

/** Filled in by `withinQuery`, which needs every candidate's row first. */
const RELATIVE = {
  rrf_rel: 0, fts_rel: 0, vec_rel: 0, sim_max_rel: 0, sim_max_rank: 0, sim_top3_rel: 0, sim_kw_rel: 0, n_close: 0, age_rel: 0, age_rank: 0, sim_z: 0,
  sim_max_pct: 0, sim_top3_pct: 0, sim_lse_pct: 0, vec_rank_pct: 0, fts_rank_pct: 0,
  q_best_idf_cov: 0, q_mean_idf_cov: 0, q_best_sim: 0, q_sim_gap: 0, q_n_fts: 0, q_is_question: 0, q_len_words: 0,
  idf_cov_minus_best: 0, sim_max_minus_10th: 0,
  prf3_pct: 0, prf3_rel: 0, prf3n_pct: 0, prfs5_pct: 0, prfs5_rel: 0, cent_pct: 0,
};

function candidateRow(c: RankCandidate, body: Body, q: QueryWords, n: number): Row {
  const s = similarityFeatures(c);
  return {
    ...RELATIVE,
    ...listFeatures(c),
    sim_max: s.sim_max,
    sim_2nd: s.sim_2nd,
    sim_top3: s.sim_top3,
    sim_mean: s.sim_mean,
    sim_first: s.sim_first,
    sim_kw: s.sim_kw,
    sim_std: s.sim_std,
    sim_lse: s.sim_lse,
    sim_near_n: s.sim_near_n,
    sim_max_minus_mean: s.sim_max_minus_mean,
    sim_argmax_frac: s.sims.length > 0 ? s.top / Math.max(1, s.sims.length - 1) : 0,
    log_chunks: Math.log1p(s.sims.length),
    log_len: Math.log1p(c.body.length),
    ...lexicalFeatures(c, body, q),
    ...collectionFeatures(c.displayPath),
    ...pieceFeatures(c, body, s, q.icov),
    prf3: c.feedback.prf3,
    prf3n: c.feedback.prf3n,
    prfs5: c.feedback.prfs5,
    cent: c.feedback.cent,
    q_terms: q.terms.length,
    n_cands: n,
    day: dayOf(c.displayPath),
  };
}

/** Each feature minus its best value among the candidates. */
function relativeTo(rows: Row[], key: Feature, out: Feature): void {
  const top = Math.max(...rows.map((r) => r[key]));
  for (const r of rows) r[out] = r[key] - top;
}

/** 1-based places when sorted by `key` descending; ties keep the candidates' order. */
function places(rows: readonly Row[], key: (r: Row) => number): number[] {
  const order = rows.map((_, i) => i).sort((a, b) => key(rows[b]!) - key(rows[a]!));
  const out = new Array<number>(rows.length);
  order.forEach((i, place) => (out[i] = place + 1));
  return out;
}

/** Each value's place among the others, 0 (lowest) to 1 (highest); ties by position. */
function shares(values: readonly number[]): number[] {
  const order = values.map((_, i) => i).sort((a, b) => values[a]! - values[b]! || a - b);
  const out = new Array<number>(values.length);
  const span = Math.max(1, values.length - 1);
  order.forEach((i, place) => (out[i] = place / span));
  return out;
}

/** Whether the query reads as a question: a question mark at the end, or a question word first. */
function isQuestion(query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return query.trim().endsWith("?") || (words.length > 0 && QUESTION_WORDS.has(words[0]!));
}

/** How the query stands against all its candidates: how lexical it looks, how close the best one is. */
function queryLevel(rows: Row[], query: string): void {
  const sims = rows.map((r) => r.sim_max);
  const desc = [...sims].sort((a, b) => b - a);
  const icov = rows.map((r) => r.idf_cov_body);
  const bestCov = Math.max(...icov);
  const tenth = desc[Math.min(9, desc.length - 1)]!;
  const level = {
    q_best_idf_cov: bestCov,
    q_mean_idf_cov: mean(icov),
    q_best_sim: desc[0]!,
    q_sim_gap: desc.length > 1 ? desc[0]! - desc[1]! : 0,
    q_n_fts: rows.reduce((a, r) => a + r.has_fts, 0),
    q_is_question: isQuestion(query) ? 1 : 0,
    q_len_words: query.toLowerCase().split(/\s+/).filter(Boolean).length,
  };
  const pct = {
    sim_max_pct: shares(sims),
    sim_top3_pct: shares(rows.map((r) => r.sim_top3)),
    sim_lse_pct: shares(rows.map((r) => r.sim_lse)),
    vec_rank_pct: shares(rows.map((r) => -r.vec_rank)),
    fts_rank_pct: shares(rows.map((r) => -r.fts_rank)),
  };
  rows.forEach((r, i) => {
    Object.assign(r, level);
    r.sim_max_pct = pct.sim_max_pct[i]!;
    r.sim_top3_pct = pct.sim_top3_pct[i]!;
    r.sim_lse_pct = pct.sim_lse_pct[i]!;
    r.vec_rank_pct = pct.vec_rank_pct[i]!;
    r.fts_rank_pct = pct.fts_rank_pct[i]!;
    r.idf_cov_minus_best = r.idf_cov_body - bestCov;
    r.sim_max_minus_10th = r.sim_max - tenth;
  });
  relativeTo(rows, "prf3", "prf3_rel");
  relativeTo(rows, "prfs5", "prfs5_rel");
  for (const key of ["prf3", "prf3n", "prfs5", "cent"] as const) {
    const placed = shares(rows.map((r) => r[key]));
    rows.forEach((r, i) => (r[`${key}_pct`] = placed[i]!));
  }
}

function withinQuery(rows: Row[]): void {
  relativeTo(rows, "rrf_total", "rrf_rel");
  relativeTo(rows, "fts_score", "fts_rel");
  relativeTo(rows, "vec_score", "vec_rel");
  relativeTo(rows, "sim_max", "sim_max_rel");
  relativeTo(rows, "sim_top3", "sim_top3_rel");
  relativeTo(rows, "sim_kw", "sim_kw_rel");
  const sims = rows.map((r) => r.sim_max);
  const mu = mean(sims);
  const sd = Math.sqrt(mean(sims.map((s) => (s - mu) ** 2))) + 1e-6;
  const best = Math.max(...sims);
  const simPlaces = places(rows, (r) => r.sim_max);
  const days = rows.map((r) => r.day).filter((d): d is number => d !== null);
  const newest = days.length > 0 ? Math.max(...days) : 0;
  const agePlaces = places(rows, (r) => r.day ?? 0);
  rows.forEach((r, i) => {
    r.sim_z = (r.sim_max - mu) / sd;
    r.sim_max_rank = simPlaces[i]!;
    r.n_close = r.sim_max > best - 0.03 ? 1 : 0;
    r.age_rank = agePlaces[i]!;
    r.age_rel = r.day === null ? 365 : newest - r.day;
  });
}

/** One row of `FEATURES` per candidate, in the candidates' order. */
export function featureRows(query: string, intent: string | undefined, candidates: readonly RankCandidate[]): number[][] {
  if (candidates.length === 0) return [];
  const queryTerms = terms(query);
  const bodies = candidates.map((c) => new Body(c.body.toLowerCase()));
  const words: QueryWords = { text: query, terms: queryTerms, intent: terms(intent ?? ""), icov: idfCoverage(queryTerms, bodies) };
  const rows = candidates.map((c, i) => candidateRow(c, bodies[i]!, words, candidates.length));
  withinQuery(rows);
  queryLevel(rows, query);
  return rows.map((r) => FEATURES.map((f) => r[f]));
}
