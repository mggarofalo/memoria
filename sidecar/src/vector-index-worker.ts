/**
 * The vector index's thread (src/vector-index.ts starts it). It holds a read-only connection
 * of its own, every vector in memory (src/vector-table.ts), and answers `searchVec` for the
 * main thread (src/vector-search.ts), so a scan never blocks the main event loop.
 *
 * Freshness: before each search it reads `PRAGMA data_version`, which changes whenever any
 * other connection commits, and `PRAGMA schema_version`. Unchanged, nothing has been written
 * since the last look. Changed, it loads the vectors added since (`vectors_vec_rowids` only
 * grows its rowid), drops the ones deleted (a count that disagrees), and rereads which
 * collection holds which document. A schema change, such as the vector table being dropped
 * and made again for another model, reloads everything. Each search, and the refresh before
 * it, reads one snapshot.
 */
import { parentPort, workerData } from "node:worker_threads";
import { performance } from "node:perf_hooks";
import { openVectorReader } from "./store.ts";
import { VectorTable, type TableDb } from "./vector-table.ts";
import { VectorSearch, type ContextOf, type VectorSearchMode } from "./vector-search.ts";
import { splitScan, type SplitScan } from "./vector-scan.ts";

/** Threads besides this one that each scan a share of the rows (src/vector-scan.ts). */
const SCAN_HELPERS = 3;

export interface VectorWorkerData {
  dbPath: string;
  mode: VectorSearchMode;
}

export type VectorWorkerRequest =
  | { id: number; embedding: number[]; limit: number; collections: string[] | undefined }
  /** What the learned ranker reads from these content hashes' vectors (src/vector-search.ts `candidateSims`). */
  | { id: number; embedding: number[]; hashes: string[] };

export type VectorWorkerMessage =
  | { type: "ready"; rows: number; bytes: number; ms: number }
  | { type: "refreshed"; added: number; removed: number; ms: number; reloaded: boolean }
  | { type: "result"; id: number; hits: unknown[]; ms: number }
  | { type: "error"; id: number; error: string }
  | { type: "failed"; error: string };

interface Generation {
  data: number;
  schema: number;
}

class VectorIndexThread {
  private table: VectorTable | undefined;
  private search: VectorSearch | undefined;
  private generation: Generation = { data: -1, schema: -1 };
  private scan: SplitScan | undefined;

  private readonly db: TableDb;
  private readonly contextOf: ContextOf;
  private readonly mode: VectorSearchMode;
  private readonly post: (m: VectorWorkerMessage) => void;

  constructor(db: TableDb, contextOf: ContextOf, mode: VectorSearchMode, post: (m: VectorWorkerMessage) => void) {
    this.db = db;
    this.contextOf = contextOf;
    this.mode = mode;
    this.post = post;
  }

  private readGeneration(): Generation {
    const data = (this.db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
    const schema = (this.db.prepare("PRAGMA schema_version").get() as { schema_version: number }).schema_version;
    return { data, schema };
  }

  private snapshot<T>(work: () => T): T {
    this.db.exec("BEGIN");
    try {
      return work();
    } finally {
      this.db.exec("COMMIT");
    }
  }

  /** Every vector, from scratch. Without a vector table there is nothing to hold, as QMD finds. */
  private reload(generation: Generation): void {
    const started = performance.now();
    this.table = undefined;
    this.search = undefined;
    void this.scan?.close();
    this.scan = undefined;
    // Recorded only once every vector is read: should the read throw, the next search tries again.
    this.generation = { data: -1, schema: -1 };
    const table = this.readAll();
    this.generation = generation;
    if (!table) return;
    this.table = table;
    this.search = new VectorSearch(this.db, table, this.contextOf);
    this.search.refreshHoldings();
    this.post({ type: "ready", rows: table.live, bytes: table.memoryBytes, ms: performance.now() - started });
  }

  private readAll(): VectorTable | undefined {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vectors_vec'").get()) return undefined;
    const { n, last } = this.db.prepare("SELECT count(*) AS n, coalesce(max(rowid), 0) AS last FROM vectors_vec_rowids").get() as { n: number; last: number };
    let table: VectorTable | undefined;
    for (const row of this.db.prepare("SELECT hash_seq, embedding FROM vectors_vec").iterate() as IterableIterator<{ hash_seq: string; embedding: Uint8Array }>) {
      table ??= new VectorTable(row.embedding.byteLength / 4, n, (memory, maxPages) => {
        this.scan = splitScan(memory, maxPages, SCAN_HELPERS);
        return this.scan.dots;
      });
      table.append(row.hash_seq, row.embedding);
    }
    if (table) table.lastRowid = last;
    return table;
  }

  /** Bring the table up to date with the index, cheaply when nothing changed. */
  private refresh(): void {
    const generation = this.readGeneration();
    if (generation.data === this.generation.data && generation.schema === this.generation.schema) return;
    if (generation.schema !== this.generation.schema || !this.table) {
      this.reload(generation);
      return;
    }
    const started = performance.now();
    const added = this.appendNew(this.table);
    const removed = this.dropDeleted(this.table);
    this.table.compactIfWorthIt();
    this.search!.refreshHoldings();
    this.generation = generation;
    if (added + removed > 0) this.post({ type: "refreshed", added, removed, ms: performance.now() - started, reloaded: false });
  }

  private appendNew(table: VectorTable): number {
    const fresh = this.db.prepare("SELECT rowid, id FROM vectors_vec_rowids WHERE rowid > ? ORDER BY rowid").all(table.lastRowid) as Array<{ rowid: number; id: string }>;
    const vector = this.db.prepare("SELECT embedding FROM vectors_vec WHERE hash_seq = ?");
    for (const { rowid, id } of fresh) {
      const row = vector.get(id) as { embedding: Uint8Array } | undefined;
      if (row) table.append(id, row.embedding);
      table.lastRowid = rowid;
    }
    return fresh.length;
  }

  private dropDeleted(table: VectorTable): number {
    const { n } = this.db.prepare("SELECT count(*) AS n FROM vectors_vec_rowids").get() as { n: number };
    if (n === table.live) return 0;
    const present = new Set((this.db.prepare("SELECT id FROM vectors_vec_rowids").all() as Array<{ id: string }>).map((r) => r.id));
    const gone = [...table.liveIds()].filter((id) => !present.has(id));
    for (const id of gone) table.remove(id);
    return gone.length;
  }

  start(): void {
    this.snapshot(() => this.reload(this.readGeneration()));
    if (!this.table) this.post({ type: "ready", rows: 0, bytes: 0, ms: 0 });
  }

  answer(request: VectorWorkerRequest): void {
    const started = performance.now();
    const hits = this.snapshot(() => {
      this.refresh();
      if (!this.search) return [];
      if ("hashes" in request) return this.search.candidateSims(request.embedding, request.hashes);
      return this.search.search(request.embedding, request.limit, request.collections, this.mode);
    });
    this.post({ type: "result", id: request.id, hits, ms: performance.now() - started });
  }
}

async function main(): Promise<void> {
  const port = parentPort!;
  const data = workerData as VectorWorkerData;
  const post = (m: VectorWorkerMessage) => port.postMessage(m);
  try {
    const { db, contextOf } = await openVectorReader(data.dbPath);
    const thread = new VectorIndexThread(db, contextOf, data.mode, post);
    thread.start();
    port.on("message", (request: VectorWorkerRequest) => {
      try {
        thread.answer(request);
      } catch (err) {
        post({ type: "error", id: request.id, error: err instanceof Error ? err.message : String(err) });
      }
    });
  } catch (err) {
    post({ type: "failed", error: err instanceof Error ? err.message : String(err) });
  }
}

await main();
