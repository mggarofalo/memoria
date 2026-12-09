/**
 * Applies src/passage.ts to what QMD's `hybridQuery` sends the reranker.
 *
 * `searchVec` and `rerank` are plain properties of the store `hybridQuery` is handed, so both
 * are wrapped without a patch, as `withholdExpansion` wraps `expandQuery`. Within one search
 * (an AsyncLocalStorage scope opened by `run`), the `searchVec` wrap notes the files vector
 * search found. The `rerank` wrap then scores only the chosen candidates, on cleaned text,
 * and gives the others a score of 0, so they follow the scored ones in fused order (QMD
 * breaks equal scores by fused rank) and a positive `minScore` leaves them out.
 *
 * The snippet and best chunk a hit returns are QMD's, from the uncleaned chunk.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { chooseCandidates, cleanPassage, type RerankCandidate } from "./passage.ts";

/** `shaped`: the cuts in src/passage.ts. `qmd`: QMD's own rerank input. */
export type RerankInputMode = "shaped" | "qmd";

type Scored = Array<{ file: string; score: number }>;
type Rerank = (query: string, documents: RerankCandidate[], model?: string, intent?: string) => Promise<Scored>;
type SearchVec = (...args: never[]) => Promise<unknown[]>;

/** The two `store.internal` properties wrapped. Pinned by test/llm-surface.test.ts. */
export interface RerankingStore {
  searchVec: SearchVec;
  rerank: Rerank;
}

interface SearchScope {
  foundByVector: Set<string>;
  /** The caller chose the candidate limit, so every candidate is scored. */
  all: boolean;
}

export interface RerankInput {
  /** Runs one search with its own scope. `all`: the caller set the candidate limit. */
  run<T>(all: boolean, search: () => Promise<T>): Promise<T>;
}

export function installRerankInput(store: RerankingStore): RerankInput {
  const scope = new AsyncLocalStorage<SearchScope>();
  const searchVec = store.searchVec;
  store.searchVec = (async (...args: never[]) => {
    const hits = await searchVec.apply(store, args);
    const current = scope.getStore();
    if (current) for (const hit of hits as Array<{ filepath?: unknown }>) if (typeof hit.filepath === "string") current.foundByVector.add(hit.filepath);
    return hits;
  }) as SearchVec;
  const rerank = store.rerank;
  store.rerank = async (query, documents, model, intent) => {
    const current = scope.getStore();
    if (!current) return rerank.call(store, query, documents, model, intent);
    const chosen = chooseCandidates(documents, current.foundByVector, current.all);
    const scored = await rerank.call(store, query, chosen.map((d) => ({ file: d.file, text: cleanPassage(d.text) })), model, intent);
    const kept = new Set(chosen.map((d) => d.file));
    return [...scored, ...documents.filter((d) => !kept.has(d.file)).map((d) => ({ file: d.file, score: 0 }))];
  };
  return { run: (all, search) => scope.run({ foundByVector: new Set(), all }, search) };
}
