/**
 * A keyword search thread (src/fts-pool.ts starts them). It holds a read-only connection of
 * its own and answers `searchFTS` with QMD's own function, so the answer is the one the main
 * thread's connection would give, and the main event loop stays free while SQLite works.
 */
import { parentPort, workerData } from "node:worker_threads";

export interface FtsWorkerData {
  dbPath: string;
}

export type FtsWorkerRequest = { id: number; query: string; limit: number | undefined; collections: string | readonly string[] | undefined };

export type FtsWorkerMessage =
  | { type: "ready" }
  | { type: "result"; id: number; hits: unknown[] }
  | { type: "error"; id: number; error: string }
  | { type: "failed"; error: string };

/** QMD's module-level `searchFTS`, which the store's property calls with the store's connection. */
export type SearchFtsOn = (db: unknown, query: string, limit?: number, collections?: string | readonly string[]) => unknown[];

export function answer(searchFTS: SearchFtsOn, db: unknown, request: FtsWorkerRequest): FtsWorkerMessage {
  try {
    return { type: "result", id: request.id, hits: searchFTS(db, request.query, request.limit, request.collections) };
  } catch (err) {
    return { type: "error", id: request.id, error: err instanceof Error ? err.message : String(err) };
  }
}

async function main(): Promise<void> {
  const port = parentPort!;
  const data = workerData as FtsWorkerData;
  const post = (m: FtsWorkerMessage) => port.postMessage(m);
  try {
    const entry = import.meta.resolve("@tobilu/qmd");
    const dbModule = (await import(new URL("./db.js", entry).href)) as { openDatabase(path: string): { exec(sql: string): unknown } };
    const storeModule = (await import(new URL("./store.js", entry).href)) as { searchFTS: SearchFtsOn };
    const db = dbModule.openDatabase(data.dbPath);
    db.exec("PRAGMA query_only = ON");
    port.on("message", (request: FtsWorkerRequest) => post(answer(storeModule.searchFTS, db, request)));
    post({ type: "ready" });
  } catch (err) {
    post({ type: "failed", error: err instanceof Error ? err.message : String(err) });
  }
}

if (parentPort) await main();
