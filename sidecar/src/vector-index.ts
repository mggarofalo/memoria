/**
 * An in-memory vector index in front of QMD's `searchVec`.
 *
 * QMD 2.8.3 answers a vector search with sqlite-vec on the main thread: for each collection
 * of more than 20,000 chunks, a brute-force scan of every vector in the index, so a default
 * search over three collections costs about two seconds and holds up every other request
 * while it runs. This keeps the vectors in memory on a thread of its own
 * (src/vector-index-worker.ts) and answers there with a SIMD scan, the same answer in the
 * `stock` mode (src/vector-search.ts).
 *
 * `searchVec` is a plain property of the store `hybridQuery` is handed, so the wrap needs no
 * patch, as `withholdExpansion` does for `expandQuery`. Until the index has loaded, when the
 * caller brings no embedding, or if the thread fails, QMD's own `searchVec` answers.
 */
import { Worker } from "node:worker_threads";
import type { CandidateSims, VectorSearchMode } from "./vector-search.ts";
import type { VectorWorkerData, VectorWorkerMessage, VectorWorkerRequest } from "./vector-index-worker.ts";

export type VectorIndexMode = "off" | VectorSearchMode;

/** QMD's `store.searchVec`. Pinned by test/llm-surface.test.ts. */
export type SearchVec = (query: string, model: string, limit?: number, collectionName?: string | readonly string[], session?: unknown, precomputedEmbedding?: number[]) => Promise<unknown[]>;

export interface VectorSearchingStore {
  searchVec: SearchVec;
}

export interface VectorIndexEvents {
  onReady?: (info: { rows: number; bytes: number; ms: number }) => void;
  onRefresh?: (info: { added: number; removed: number; ms: number }) => void;
  /** The index failed, or one search did; QMD's own search answered instead. */
  onWarning?: (message: string) => void;
}

export interface VectorIndex {
  /** Settles when the index first answers searches: true, or false if it never will. */
  readonly ready: Promise<boolean>;
  /**
   * For each content hash, its stored chunks' offsets and cosine similarity to `embedding`, in
   * order, and its feedback similarities; undefined while the index cannot answer.
   */
  candidateSims(embedding: number[], hashes: string[]): Promise<CandidateSims[] | undefined>;
  close(): Promise<void>;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** The thread's heap holds ids and bookkeeping only; the vectors live outside it. */
const THREAD_HEAP_MB = 512;

const ENTRY = new URL(import.meta.url.endsWith(".ts") ? "./vector-index-worker.ts" : "./vector-index-worker.js", import.meta.url);

/** What QMD's `scopedCollectionNames` makes of the collection argument. */
export function scopedNames(scope: string | readonly string[] | undefined): string[] | undefined {
  if (scope == null) return undefined;
  const names = (typeof scope === "string" ? [scope] : Array.from(scope)).map((n) => n.trim()).filter((n) => n.length > 0);
  return names.length > 0 ? names : undefined;
}

/** Answer `store.searchVec` from the index while it is ready. */
export function installVectorIndex(store: VectorSearchingStore, dbPath: string, mode: VectorSearchMode, events: VectorIndexEvents = {}): VectorIndex {
  const stock = store.searchVec;
  const data: VectorWorkerData = { dbPath, mode };
  const worker = new Worker(ENTRY, { workerData: data, resourceLimits: { maxOldGenerationSizeMb: THREAD_HEAP_MB } });
  const pending = new Map<number, { resolve: (hits: unknown[]) => void; reject: (err: Error) => void }>();
  let usable = false;
  let nextId = 0;
  let settle: (ok: boolean) => void = () => {};
  const ready = new Promise<boolean>((resolve) => (settle = resolve));

  const fail = (message: string) => {
    usable = false;
    settle(false);
    events.onWarning?.(`vector index unavailable, QMD's vector search answers instead: ${message}`);
    for (const p of pending.values()) p.reject(new Error(message));
    pending.clear();
  };
  worker.on("message", (m: VectorWorkerMessage) => {
    if (m.type === "ready") {
      usable = true;
      settle(true);
      events.onReady?.(m);
    } else if (m.type === "refreshed") events.onRefresh?.(m);
    else if (m.type === "failed") fail(m.error);
    else settleRequest(pending, m);
  });
  worker.on("error", (err: Error) => fail(err.message));
  worker.on("exit", (code) => fail(`its thread exited with code ${code}`));

  const ask = (request: DistributiveOmit<VectorWorkerRequest, "id">) =>
    new Promise<unknown[]>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, ...request } as VectorWorkerRequest);
    });

  store.searchVec = async (query, model, limit, collectionName, session, precomputedEmbedding) => {
    if (!usable || !precomputedEmbedding) return stock(query, model, limit, collectionName, session, precomputedEmbedding);
    try {
      return await ask({ embedding: precomputedEmbedding, limit: limit ?? 20, collections: scopedNames(collectionName) });
    } catch (err) {
      events.onWarning?.(`vector index search failed, QMD's vector search answered: ${err instanceof Error ? err.message : String(err)}`);
      return stock(query, model, limit, collectionName, session, precomputedEmbedding);
    }
  };

  return {
    ready,
    candidateSims: async (embedding, hashes) => {
      if (!usable) return undefined;
      try {
        return (await ask({ embedding, hashes })) as unknown as CandidateSims[];
      } catch {
        return undefined;
      }
    },
    close: async () => {
      worker.removeAllListeners("exit");
      settle(false);
      usable = false;
      store.searchVec = stock;
      // A search still waiting on the thread would otherwise never settle.
      for (const p of pending.values()) p.reject(new Error("the vector index closed"));
      pending.clear();
      await worker.terminate();
    },
  };
}

function settleRequest(pending: Map<number, { resolve: (hits: unknown[]) => void; reject: (err: Error) => void }>, m: Extract<VectorWorkerMessage, { id: number }>): void {
  const p = pending.get(m.id);
  if (!p) return;
  pending.delete(m.id);
  if (m.type === "result") p.resolve(m.hits);
  else p.reject(new Error(m.error));
}
