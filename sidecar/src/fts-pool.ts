/**
 * Keyword search off the main thread.
 *
 * QMD 2.8.3 answers `searchFTS` synchronously on the main thread: an FTS5 match ranked by
 * bm25, once per collection, and the bodies of the hits. That is 50–200 ms of SQLite work per
 * search during which no other request moves, so searches queue behind each other. This
 * answers it on a few threads, each with a read-only connection of its own
 * (src/fts-worker.ts), running QMD's own function: the same answer, while the main event loop
 * serves other requests and several searches match at once.
 *
 * `searchFTS` is a plain property of the store `hybridQuery` is handed, as `searchVec` is
 * (src/vector-index.ts), and scripts/patch-qmd.ts makes its callers await it. Until a thread
 * is ready, or if one fails, QMD's own `searchFTS` answers on the main thread.
 */
import { Worker } from "node:worker_threads";
import type { FtsWorkerData, FtsWorkerMessage, FtsWorkerRequest } from "./fts-worker.ts";

/** QMD's `store.searchFTS`. Pinned by test/llm-surface.test.ts. */
export type SearchFts = (query: string, limit?: number, collectionName?: string | readonly string[]) => unknown[] | Promise<unknown[]>;

export interface FtsSearchingStore {
  searchFTS: SearchFts;
}

export interface FtsPool {
  /** Settles when every thread has answered ready or failed: true if any of them answers searches. */
  readonly ready: Promise<boolean>;
  close(): Promise<void>;
}

/** Threads for keyword search. Searches past this many at once wait for a thread. */
export const FTS_THREADS = 4;

/** A thread's heap holds one search's hits at a time. */
const THREAD_HEAP_MB = 256;

const ENTRY = new URL(import.meta.url.endsWith(".ts") ? "./fts-worker.ts" : "./fts-worker.js", import.meta.url);

type Pending = { resolve: (hits: unknown[]) => void; reject: (err: Error) => void };

class FtsThread {
  usable = false;
  readonly pending = new Map<number, Pending>();
  readonly worker: Worker;
  readonly settled: Promise<boolean>;

  constructor(data: FtsWorkerData, onWarning: (message: string) => void) {
    this.worker = new Worker(ENTRY, { workerData: data, resourceLimits: { maxOldGenerationSizeMb: THREAD_HEAP_MB } });
    let settle: (ok: boolean) => void = () => {};
    this.settled = new Promise<boolean>((resolve) => (settle = resolve));
    const fail = (message: string) => {
      if (this.usable) onWarning(`a keyword search thread failed, QMD's keyword search answers in its place: ${message}`);
      this.usable = false;
      settle(false);
      for (const p of this.pending.values()) p.reject(new Error(message));
      this.pending.clear();
    };
    this.worker.on("message", (m: FtsWorkerMessage) => {
      if (m.type === "ready") {
        this.usable = true;
        settle(true);
      } else if (m.type === "failed") fail(m.error);
      else this.settle(m);
    });
    this.worker.on("error", (err: Error) => fail(err.message));
    this.worker.on("exit", (code) => fail(`its thread exited with code ${code}`));
  }

  private settle(m: Extract<FtsWorkerMessage, { id: number }>): void {
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    if (m.type === "result") p.resolve(m.hits);
    else p.reject(new Error(m.error));
  }

  ask(request: FtsWorkerRequest): Promise<unknown[]> {
    return new Promise<unknown[]>((resolve, reject) => {
      this.pending.set(request.id, { resolve, reject });
      this.worker.postMessage(request);
    });
  }
}

/** The usable thread with the fewest searches in hand, or none. */
export function leastBusy<T extends { usable: boolean; pending: { size: number } }>(threads: readonly T[]): T | undefined {
  let best: T | undefined;
  for (const t of threads) if (t.usable && (!best || t.pending.size < best.pending.size)) best = t;
  return best;
}

/** Answer `store.searchFTS` on `threads` threads while any is usable. */
export function installFtsPool(store: FtsSearchingStore, dbPath: string, threads: number, onWarning: (message: string) => void = () => {}): FtsPool {
  const stock = store.searchFTS;
  const pool = Array.from({ length: threads }, () => new FtsThread({ dbPath }, onWarning));
  const ready = Promise.all(pool.map((t) => t.settled)).then((oks) => {
    const any = oks.some(Boolean);
    if (!any) onWarning("keyword search threads unavailable, QMD's keyword search answers on the main thread");
    return any;
  });
  let nextId = 0;
  let closed = false;

  store.searchFTS = async (query, limit, collectionName) => {
    const thread = leastBusy(pool);
    if (!thread) return stock(query, limit, collectionName);
    try {
      return await thread.ask({ id: nextId++, query, limit, collections: collectionName });
    } catch (err) {
      // Closing hands a search still in flight to QMD; nothing failed.
      if (!closed) onWarning(`a keyword search failed on its thread, QMD's keyword search answered: ${err instanceof Error ? err.message : String(err)}`);
      return stock(query, limit, collectionName);
    }
  };

  return {
    ready,
    close: async () => {
      closed = true;
      store.searchFTS = stock;
      for (const t of pool) {
        t.worker.removeAllListeners("exit");
        t.usable = false;
        for (const p of t.pending.values()) p.reject(new Error("the keyword search threads closed"));
        t.pending.clear();
      }
      await Promise.all(pool.map((t) => t.worker.terminate()));
    },
  };
}
