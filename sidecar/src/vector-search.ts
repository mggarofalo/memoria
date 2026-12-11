import { hashOf, seqOf, VectorTable, type TableDb } from "./vector-table.ts";
import { mergeByScore, nearest } from "./vector-select.ts";
import { feedback, type Feedback } from "./ranker/feedback.ts";

/**
 * QMD 2.8.3's `searchVec`, answered from an in-memory table (src/vector-table.ts) instead of
 * sqlite-vec. Runs on the vector index's thread (src/vector-index-worker.ts).
 *
 * - `stock` reproduces QMD's answer: with no collection, the nearest `3·limit` chunks of the
 *   whole index; for a collection of at most 20,000 chunks, the nearest `3·limit` of its own;
 *   for a larger one, the nearest `30·limit` of the whole index, of which only that
 *   collection's are kept. Each requested collection is searched alone and the lists merged.
 * - `exact` returns each collection's true nearest files, which stock can miss when a large
 *   collection's chunks are outranked in the global list by other collections' chunks.
 */
export type VectorSearchMode = "stock" | "exact";

/** One stored chunk of a document: where it starts in the body, and how close it is to the query. */
export interface ChunkSim {
  pos: number;
  sim: number;
}

/** What the learned ranker reads from a candidate's stored vectors. */
export interface CandidateSims {
  /** Each stored chunk, in order. */
  chunks: ChunkSim[];
  feedback: Feedback;
}

/** One hit, field for field as QMD's `searchVec` builds it. */
export interface VectorHit {
  filepath: string;
  displayPath: string;
  title: string;
  hash: string;
  docid: string;
  collectionName: string;
  modifiedAt: string;
  bodyLength: number;
  body: string;
  context: string | null;
  score: number;
  source: "vec";
  chunkPos: number;
}

// QMD 2.8.3's constants (dist/store.js).
const SQLITE_VEC_MAX_K = 4096;
const COLLECTION_VEC_EXACT_SCAN_MAX = 20_000;

/** sqlite-vec's k, as QMD's annVecScan clamps it. */
function annK(k: number): number {
  return Math.max(1, Math.min(SQLITE_VEC_MAX_K, k));
}

export type ContextOf = (db: unknown, filepath: string) => string | null;

interface DocRow {
  collection: string;
  path: string;
  title: string;
}

/** A file found near the query, before its body and context are read. */
interface Located {
  filepath: string;
  hash: string;
  pos: number;
  doc: DocRow;
  score: number;
}

/** Per collection, the content hashes its active documents hold, each with how many documents hold it. */
type Holdings = Map<string, Map<string, number>>;

export class VectorSearch {
  private holdings: Holdings = new Map();
  private readonly chunkOf;
  private readonly docsOf;
  private readonly bodyOf;

  private readonly db: TableDb;
  private readonly table: VectorTable;
  private readonly contextOf: ContextOf;

  constructor(db: TableDb, table: VectorTable, contextOf: ContextOf) {
    this.db = db;
    this.table = table;
    this.contextOf = contextOf;
    this.chunkOf = db.prepare("SELECT pos FROM content_vectors WHERE hash = ? AND seq = ?");
    this.docsOf = db.prepare("SELECT d.collection, d.path, d.title FROM documents d JOIN content ON content.hash = d.hash WHERE d.hash = ? AND d.active = 1");
    this.bodyOf = db.prepare("SELECT doc FROM content WHERE hash = ?");
  }

  /** Read which collection holds which content again. Called whenever the index changed. */
  refreshHoldings(): void {
    const holdings: Holdings = new Map();
    for (const row of this.db.prepare("SELECT hash, collection FROM documents WHERE active = 1").iterate() as IterableIterator<{ hash: string; collection: string }>) {
      let hashes = holdings.get(row.collection);
      if (!hashes) holdings.set(row.collection, (hashes = new Map()));
      hashes.set(row.hash, (hashes.get(row.hash) ?? 0) + 1);
    }
    this.holdings = holdings;
  }

  /**
   * For each content hash, in the candidates' fused order: its stored chunks' start offsets
   * and cosine similarity to `embedding`, and its feedback similarities (src/ranker/feedback.ts).
   */
  candidateSims(embedding: ArrayLike<number>, hashes: readonly string[]): CandidateSims[] {
    const fed = feedback(embedding, hashes.map((hash) => this.table.unitRows(hash).map((r) => r.vector)));
    return hashes.map((hash, i) => ({
      chunks: this.table.similarities(embedding, hash).map(({ seq, sim }) => ({ pos: (this.chunkOf.get(hash, seq) as { pos: number } | undefined)?.pos ?? 0, sim })),
      feedback: fed[i]!,
    }));
  }

  search(embedding: ArrayLike<number>, limit: number, collections: readonly string[] | undefined, mode: VectorSearchMode): VectorHit[] {
    return this.locate(embedding, limit, collections, mode).map((f) => this.hit(f));
  }

  /** The files to answer with, before their bodies: those are read only for the files that make the cut. */
  private locate(embedding: ArrayLike<number>, limit: number, collections: readonly string[] | undefined, mode: VectorSearchMode): Located[] {
    if (limit <= 0 || this.table.live === 0) return [];
    const dist = this.table.distances(embedding);
    if (!collections) return mode === "stock" ? this.hydrate(dist, nearest(dist, annK(limit * 3)), undefined, limit) : this.nearestFiles(dist, undefined, undefined, limit);
    let global: number[] | undefined;
    const globalTop = (k: number) => (global ??= nearest(dist, k));
    const lists = collections.map((c) => this.inCollection(dist, c, limit, mode, globalTop));
    return collections.length === 1 ? lists[0]! : mergeByScore(lists, limit);
  }

  private inCollection(dist: Float64Array, collection: string, limit: number, mode: VectorSearchMode, globalTop: (k: number) => number[]): Located[] {
    const hashes = this.holdings.get(collection);
    if (!hashes) return [];
    const rows = this.rowsOf(hashes);
    // QMD counts the collection's chunks once per document that holds them.
    let chunks = 0;
    for (const [hash, documents] of hashes) chunks += (this.table.byHash.get(hash)?.length ?? 0) * documents;
    if (chunks === 0) return [];
    if (mode === "exact") return this.nearestFiles(dist, rows, collection, limit);
    const candidates = chunks <= COLLECTION_VEC_EXACT_SCAN_MAX ? nearest(dist, limit * 3, rows) : globalTop(annK(limit * 30));
    return this.hydrate(dist, candidates, collection, limit);
  }

  private rowsOf(hashes: Map<string, number>): Int32Array {
    const rows: number[] = [];
    for (const hash of hashes.keys()) for (const r of this.table.byHash.get(hash) ?? []) rows.push(r);
    return Int32Array.from(rows);
  }

  /** The `limit` nearest files among `rows` (every row when omitted), widening the window until it holds that many. */
  private nearestFiles(dist: Float64Array, rows: Int32Array | undefined, collection: string | undefined, limit: number): Located[] {
    for (let k = limit * 3; ; k *= 4) {
      const hits = this.hydrate(dist, nearest(dist, k, rows), collection, limit);
      if (hits.length >= limit || k >= (rows ?? dist).length) return hits;
    }
  }

  /**
   * QMD's second step: the documents behind the nearest chunks, each file at its nearest
   * chunk, nearest first. Chunks come closest first, so a file's first sighting is its best.
   */
  private hydrate(dist: Float64Array, candidates: number[], collection: string | undefined, limit: number): Located[] {
    const seen = new Map<string, Located>();
    for (const r of candidates) {
      if (seen.size >= limit) break;
      const id = this.table.ids[r]!;
      const hash = hashOf(id);
      const chunk = this.chunkOf.get(hash, seqOf(id)) as { pos: number } | undefined;
      if (!chunk) continue;
      for (const doc of this.docsOf.all(hash) as DocRow[]) {
        if (collection !== undefined && doc.collection !== collection) continue;
        const filepath = `qmd://${doc.collection}/${doc.path}`;
        // Cosine similarity, as QMD scores: 1 − distance.
        if (!seen.has(filepath)) seen.set(filepath, { filepath, hash, pos: chunk.pos, doc, score: 1 - dist[r]! });
      }
    }
    return Array.from(seen.values()).slice(0, limit);
  }

  private hit({ filepath, hash, pos, doc, score }: Located): VectorHit {
    const body = (this.bodyOf.get(hash) as { doc: string } | undefined)?.doc ?? "";
    return {
      filepath,
      displayPath: `${doc.collection}/${doc.path}`,
      title: doc.title,
      hash,
      docid: hash.slice(0, 6),
      collectionName: filepath.split("//")[1]?.split("/")[0] || "",
      modifiedAt: "",
      bodyLength: body.length,
      body,
      context: this.contextOf(this.db, filepath),
      score,
      source: "vec",
      chunkPos: pos,
    };
  }
}
