/**
 * Records, for every query of the relevance set, the candidates a reranked search would send
 * to the reranker (the fused top 40, in RRF order), with QMD's score trace, the
 * similarity of the query to each of the candidate's stored chunk vectors, and the
 * candidate's feedback similarities (src/ranker/feedback.ts). These are the
 * raw material for training and evaluating a learned ranker offline.
 *
 *   source env.sh   # MEMORIA_QMD_WORKER_URL / _TOKEN of a worker serving embeds
 *   node --max-old-space-size=6144 bench/ltr/extract.ts --db copy.sqlite --queries queries.jsonl --out cands.jsonl
 *
 * The output holds private text (paths, titles, passages): keep it outside the repository.
 */
import { parseArgs } from "node:util";
import { loadConfig } from "../../src/config.ts";
import { openBackend, type OpenedBackend } from "../../src/store.ts";
import { feedback } from "../../src/ranker/feedback.ts";
import { appendJsonl, readJsonl } from "./io.ts";

interface Query {
  id: string;
  query: string;
  intent?: string;
  collections?: string[];
}

interface Db {
  prepare(sql: string): { all(...args: unknown[]): unknown[]; get(...args: unknown[]): unknown };
}

const qmdDb = (await import(new URL("./db.js", import.meta.resolve("@tobilu/qmd")).href)) as {
  openDatabase(path: string): Db;
  loadSqliteVec(db: Db): void;
};

async function embed(text: string): Promise<number[]> {
  const url = process.env.MEMORIA_QMD_WORKER_URL!;
  const response = await fetch(`${url}/v1/embed`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.MEMORIA_QMD_WORKER_TOKEN}` },
    body: JSON.stringify({ texts: [`Instruct: Retrieve relevant documents for the given query\nQuery: ${text}`] }),
  });
  if (!response.ok) throw new Error(`embed ${response.status}`);
  const body = (await response.json()) as { embeddings: number[][] };
  return body.embeddings[0]!;
}

function unit(v: ArrayLike<number>): Float64Array {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i]! * v[i]!;
  n = Math.sqrt(n) || 1;
  return Float64Array.from(v, (x) => x / n);
}

function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

/** The document's stored chunks in order: where each starts, and its unit vector. */
function chunkVectors(db: Db, displayPath: string): { pos: number; vector: Float64Array }[] {
  const slash = displayPath.indexOf("/");
  const doc = db.prepare("SELECT hash FROM documents WHERE collection = ? AND path = ? AND active = 1").get(displayPath.slice(0, slash), displayPath.slice(slash + 1)) as { hash: string } | undefined;
  if (!doc) return [];
  const rows = db.prepare("SELECT seq, pos FROM content_vectors WHERE hash = ? ORDER BY seq").all(doc.hash) as { seq: number; pos: number }[];
  const out: { pos: number; vector: Float64Array }[] = [];
  for (const row of rows) {
    const v = db.prepare("SELECT embedding FROM vectors_vec WHERE hash_seq = ?").get(`${doc.hash}_${row.seq}`) as { embedding: Uint8Array } | undefined;
    if (!v) continue;
    out.push({ pos: row.pos, vector: unit(new Float32Array(v.embedding.buffer, v.embedding.byteOffset, v.embedding.byteLength / 4)) });
  }
  return out;
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { db: { type: "string" }, queries: { type: "string" }, out: { type: "string" } } });
  if (!values.db || !values.queries || !values.out) return 2;
  const config = loadConfig({ ...process.env, MEMORIA_QMD_LLM: "remote" });
  if (config.llm.mode !== "remote") return 2;
  const done = new Set(readJsonl<{ queryId: string }>(values.out).map((r) => r.queryId));
  const queries = readJsonl<Query>(values.queries).filter((q) => !done.has(q.id));
  const backend: OpenedBackend = await openBackend({
    dbPath: values.db,
    keepWarm: true,
    vectorIndex: "stock",
    llm: { mode: "remote", workers: config.llm.workers, embedDimensions: config.llm.embedDimensions, fallback: false },
  });
  await backend.vectorIndexReady;
  const db = qmdDb.openDatabase(values.db);
  qmdDb.loadSqliteVec(db);
  try {
    const defaults = await backend.getDefaultCollectionNames();
    for (const [i, q] of queries.entries()) {
      const collections = q.collections ?? defaults;
      const outcome = await backend.searchDetailed({ query: q.query, expand: false, ...(q.intent ? { intent: q.intent } : {}), collections, limit: 40, candidateLimit: 40, minScore: 0, rerank: false, explain: true });
      if (outcome.degradedReasons.length > 0) {
        console.error(`${q.id} degraded: ${outcome.degradedReasons.join(",")}`);
        continue;
      }
      const qv = unit(await embed(q.query));
      const vectors = outcome.hits.map((h) => chunkVectors(db, h.displayPath));
      const fed = feedback(qv, vectors.map((vs) => vs.map((c) => c.vector)));
      const cands = outcome.hits.map((h, rank) => ({
        doc: h.displayPath,
        title: h.title,
        rrfRank: rank + 1,
        bodyLen: h.body.length,
        body: h.body,
        bestChunk: h.bestChunk,
        bestChunkPos: h.bestChunkPos,
        explain: h.explain,
        chunks: vectors[rank]!.map((c) => ({ pos: c.pos, sim: dot(c.vector, qv) })),
        feedback: fed[rank],
      }));
      appendJsonl(values.out, { queryId: q.id, cands });
      console.error(`[${i + 1}/${queries.length}] ${q.id} ${cands.length}`);
    }
    return 0;
  } finally {
    await backend.close();
  }
}

process.exit(await main());
