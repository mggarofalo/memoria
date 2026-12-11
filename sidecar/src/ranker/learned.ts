/**
 * The learned ranker in place of the cross-encoder: QMD's `hybridQuery` asks the store it is
 * handed to `rerank(query, chunks, model, intent)` once it has fused its candidates and picked
 * each one's passage. Inside a learned scope that call is answered from what the search has
 * already computed: the keyword and vector lists it fetched (recorded here as they come
 * back), the query's embedding, and the similarity of that embedding to each candidate's
 * stored chunk vectors, with the feedback similarities built from them
 * (src/ranker/feedback.ts), which the vector index answers in a millisecond or two.
 *
 * With a shortlist of K, the model call is still made, but on the learned ranker's top K
 * only, and those K come first in the model's order; the rest follow in the learned order.
 * With K = 0 no model is called.
 *
 * Whenever something it needs is missing (the vector index not loaded, no embedding, a list
 * it did not see), it hands the call to the model as before, so the answer is never worse
 * than an unreranked one. Like `withholdExpansion`, the scope is per async context, so
 * searches running together each keep their own lists.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { CandidateSims } from "../vector-search.ts";
import { featureRows, type RankCandidate } from "./features.ts";
import { bundledModel, scoreRows, type RankerModel } from "./model.ts";

/** A keyword or vector hit, as QMD's `searchFTS` and `searchVec` return it. */
interface ListHit {
  filepath: string;
  displayPath: string;
  title: string;
  hash: string;
  body?: string;
  score: number;
}

interface RerankDocument {
  file: string;
  text: string;
}

interface RerankResult {
  file: string;
  score: number;
}

type Rerank = (query: string, documents: RerankDocument[], model?: string, intent?: string) => Promise<RerankResult[]>;

export interface RankingStore {
  searchFTS: (query: string, ...rest: never[]) => unknown;
  searchVec: (query: string, model: string, limit?: number, collection?: unknown, session?: unknown, embedding?: number[]) => Promise<unknown[]>;
  rerank: Rerank;
}

export interface ChunkSource {
  candidateSims(embedding: number[], hashes: string[]): Promise<CandidateSims[] | undefined>;
}

export interface LearnedRankerOptions {
  /** How many of the learned ranker's top candidates the model orders. 0: no model call. */
  shortlist: number;
  model?: RankerModel;
  /** Told when a search falls back to the model, and why. */
  onFallback?: (reason: string) => void;
}

interface List {
  source: "fts" | "vec";
  query: string;
  hits: ListHit[];
}

interface Capture {
  lists: List[];
  embedding?: number[];
}

/** QMD's fusion constants (dist/store.js `reciprocalRankFusion`, `getHybridRrfWeights`). */
const RRF_K = 60;
const ORIGINAL_WEIGHT = 2;

function record(capture: Capture | undefined, list: Omit<List, "hits">, hits: unknown): void {
  if (capture && Array.isArray(hits) && hits.length > 0) capture.lists.push({ ...list, hits: hits as ListHit[] });
}

/** The fused score and top-rank bonus of every file, as QMD's fusion computes them. */
function fusion(lists: readonly List[], query: string): Map<string, { total: number; bonus: number }> {
  const out = new Map<string, { total: number; top: number }>();
  for (const list of lists) {
    const weight = list.query === query ? ORIGINAL_WEIGHT : 1;
    list.hits.forEach((hit, rank) => {
      const entry = out.get(hit.filepath) ?? { total: 0, top: rank };
      entry.total += weight / (RRF_K + rank + 1);
      entry.top = Math.min(entry.top, rank);
      out.set(hit.filepath, entry);
    });
  }
  return new Map([...out].map(([file, e]) => {
    const bonus = e.top === 0 ? 0.05 : e.top <= 2 ? 0.02 : 0;
    return [file, { total: e.total + bonus, bonus }];
  }));
}

/** Place (1-based) and score of each file in the first list of `source` run on the query itself. */
function placesIn(lists: readonly List[], source: List["source"], query: string): Map<string, { rank: number; score: number }> {
  const list = lists.find((l) => l.source === source && l.query === query);
  return new Map((list?.hits ?? []).map((hit, i) => [hit.filepath, { rank: i + 1, score: hit.score }]));
}

async function candidatesOf(capture: Capture, query: string, documents: readonly RerankDocument[], chunks: ChunkSource): Promise<RankCandidate[] | string> {
  if (!capture.embedding) return "no query embedding";
  const hits = new Map<string, ListHit>();
  for (const list of capture.lists) for (const hit of list.hits) if (!hits.has(hit.filepath)) hits.set(hit.filepath, hit);
  const found = documents.map((d) => hits.get(d.file));
  if (found.some((h) => h === undefined)) return "a candidate came from no recorded list";
  const sims = await chunks.candidateSims(capture.embedding, found.map((h) => h!.hash));
  // An index with no vectors yet answers with none: that is not ready either.
  if (!sims || sims.length !== found.length) return "the vector index is not ready";
  const fused = fusion(capture.lists, query);
  const fts = placesIn(capture.lists, "fts", query);
  const vec = placesIn(capture.lists, "vec", query);
  return documents.map((d, i) => {
    const hit = found[i]!;
    const body = hit.body ?? "";
    const f = fts.get(d.file);
    const v = vec.get(d.file);
    return {
      displayPath: hit.displayPath,
      title: hit.title ?? "",
      body,
      bestChunk: d.text,
      bestChunkPos: Math.max(0, body.indexOf(d.text)),
      rrfRank: i + 1,
      rrfTotal: fused.get(d.file)?.total ?? 0,
      topBonus: fused.get(d.file)?.bonus ?? 0,
      ...(f ? { fts: f } : {}),
      ...(v ? { vec: v } : {}),
      chunks: sims[i]!.chunks,
      feedback: sims[i]!.feedback,
    };
  });
}

/** The learned scores, the top `shortlist` replaced by the model's order above everything else. */
async function shortlisted(learned: RerankResult[], shortlist: number, rerank: () => Rerank, query: string, documents: readonly RerankDocument[], model: string | undefined, intent: string | undefined): Promise<RerankResult[]> {
  if (shortlist <= 0) return learned;
  const top = [...learned].sort((a, b) => b.score - a.score).slice(0, shortlist);
  const chosen = new Set(top.map((r) => r.file));
  const reranked = await rerank()(query, documents.filter((d) => chosen.has(d.file)), model, intent);
  const modelScore = new Map(reranked.map((r) => [r.file, r.score]));
  // [0.5, 1] for the shortlist in the model's order, [0, 0.5) for the rest in the learned order.
  return learned.map((r) => ({ file: r.file, score: chosen.has(r.file) ? 0.5 + 0.5 * (modelScore.get(r.file) ?? 0) : 0.5 * r.score * 0.999 }));
}

export interface LearnedRanker {
  /** Run `search` with its rerank answered by the learned ranker. */
  run<T>(search: () => Promise<T>): Promise<T>;
  close(): void;
}

export function installLearnedRanker(store: RankingStore, chunks: ChunkSource, options: LearnedRankerOptions): LearnedRanker {
  const model = options.model ?? bundledModel();
  const scope = new AsyncLocalStorage<Capture>();
  const { searchFTS, searchVec, rerank } = store;

  store.searchFTS = (query: string, ...rest: never[]) => {
    const capture = scope.getStore();
    const out = searchFTS.call(store, query, ...rest);
    if (out instanceof Promise) return out.then((hits) => (record(capture, { source: "fts", query }, hits), hits));
    record(capture, { source: "fts", query }, out);
    return out;
  };
  store.searchVec = async (query, embedModel, limit, collection, session, embedding) => {
    const capture = scope.getStore();
    const hits = await searchVec.call(store, query, embedModel, limit, collection, session, embedding);
    if (capture && embedding && !capture.embedding) capture.embedding = embedding;
    record(capture, { source: "vec", query }, hits);
    return hits;
  };
  // The `rerank` this wrap replaced, bound to the store: the model's own order.
  const modelRerank = (): Rerank => rerank.bind(store);
  store.rerank = async (query, documents, rerankModel, intent) => {
    const capture = scope.getStore();
    if (!capture || documents.length === 0) return modelRerank()(query, documents, rerankModel, intent);
    const candidates = await candidatesOf(capture, query, documents, chunks);
    if (typeof candidates === "string") {
      options.onFallback?.(candidates);
      return modelRerank()(query, documents, rerankModel, intent);
    }
    const scores = scoreRows(model, featureRows(query, intent, candidates));
    const learned = documents.map((d, i) => ({ file: d.file, score: scores[i]! }));
    const out = await shortlisted(learned, options.shortlist, modelRerank, query, documents, rerankModel, intent);
    return out.sort((a, b) => b.score - a.score);
  };

  return {
    run: (search) => scope.run({ lists: [] }, search),
    close: () => {
      store.searchFTS = searchFTS;
      store.searchVec = searchVec;
      store.rerank = rerank;
    },
  };
}
