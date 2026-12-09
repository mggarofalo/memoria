/**
 * Fidelity of the in-memory vector index (src/vector-index.ts) against QMD's own `searchVec`.
 *
 *   MEMORIA_QMD_LLM=remote MEMORIA_QMD_WORKER_URL=... node bench/vector-gate.ts --db <copy of index.sqlite> [--out file.jsonl]
 *
 * For every query in bench/queries.json and every collection scope (no filter, each
 * collection alone, and all of them together, as a default search passes), it embeds the
 * query as `hybridQuery` does and asks both QMD and the index, in the `stock` and `exact`
 * modes, for the 20 nearest files. It reports, per mode, how many answers match QMD's field
 * for field (scores within 1e-5), and for the ones that do not, how they differ. The details,
 * which name files, go to `--out`, never to the console.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { llmOptionsFrom, loadConfig } from "../src/config.ts";
import { openBackend, type OpenedBackend } from "../src/store.ts";
import { installVectorIndex, type SearchVec, type VectorIndex } from "../src/vector-index.ts";
import type { VectorSearchMode } from "../src/vector-search.ts";
import { compareHits as compare, overlap, type Hit } from "./vector-compare.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const LIMIT = 20;

const formatQuery = (q: string) => `Instruct: Retrieve relevant documents for the given query\nQuery: ${q}`;

interface Run {
  stock: SearchVec;
  indexes: Array<{ mode: VectorSearchMode; holder: { searchVec: SearchVec } }>;
  tally: Record<string, Record<string, number>>;
  timing: Record<string, number[]>;
  /** Exact mode: scopes where it dropped one of QMD's top 10, and where it found more files. */
  exactDroppedTop10: number;
  exactFoundMore: number;
  out: string | undefined;
}

async function timedSearch(run: Run, label: string, searchVec: SearchVec, query: string, embedding: number[], scope: string[] | undefined): Promise<Hit[]> {
  const started = performance.now();
  const hits = (await searchVec(query, "", LIMIT, scope, undefined, embedding)) as Hit[];
  (run.timing[label] ??= []).push(performance.now() - started);
  return hits;
}

async function compareQuery(run: Run, backend: OpenedBackend, q: { id: string; query: string }, scopes: Array<string[] | undefined>): Promise<void> {
  const [e] = await backend.llm.embedBatch([formatQuery(q.query)]);
  if (!e) throw new Error(`no embedding for ${q.id}`);
  for (const scope of scopes) await compareScope(run, q, e.embedding, scope);
}

function countExact(run: Run, reference: Hit[], got: Hit[]): void {
  if (overlap(reference, got, 10) < Math.min(10, reference.length)) run.exactDroppedTop10++;
  if (got.length > reference.length) run.exactFoundMore++;
}

async function compareScope(run: Run, q: { id: string; query: string }, embedding: number[], scope: string[] | undefined): Promise<void> {
  const reference = await timedSearch(run, "qmd", run.stock, q.query, embedding, scope);
  const row: Record<string, unknown> = { id: q.id, scope: scope?.join(",") ?? "(none)", qmd: reference.map((h) => [h.filepath, h.score]) };
  for (const { mode, holder } of run.indexes) {
    const got = await timedSearch(run, mode, holder.searchVec, q.query, embedding, scope);
    const c = compare(reference, got);
    const tally = (run.tally[mode] ??= {});
    tally[c.verdict] = (tally[c.verdict] ?? 0) + 1;
    row[mode] = { ...c, top10: overlap(reference, got, 10), top20: overlap(reference, got, 20), hits: c.verdict === "same" ? undefined : got.map((h) => [h.filepath, h.score]) };
    if (mode === "exact") countExact(run, reference, got);
  }
  if (run.out) appendFileSync(run.out, `${JSON.stringify(row)}\n`);
}

function openIndexes(stock: SearchVec, dbPath: string): Array<{ mode: VectorSearchMode; holder: { searchVec: SearchVec }; index: VectorIndex }> {
  return (["stock", "exact"] as const).map((mode) => {
    const holder = { searchVec: stock };
    const onReady = (r: { rows: number; bytes: number; ms: number }) => console.error(`${mode} index ready: ${r.rows} rows, ${(r.bytes / 2 ** 20).toFixed(0)} MiB, ${r.ms.toFixed(0)} ms`);
    return { mode, holder, index: installVectorIndex(holder, dbPath, mode, { onReady, onWarning: (m) => console.error(m) }) };
  });
}

function summary(run: Run, comparisons: number): string {
  const p50 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!.toFixed(1);
  const p50ms = Object.fromEntries(Object.entries(run.timing).map(([k, v]) => [k, p50(v)]));
  return JSON.stringify({ comparisons, tally: run.tally, exactDroppedTop10: run.exactDroppedTop10, exactFoundMore: run.exactFoundMore, p50ms }, null, 1);
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { db: { type: "string" }, queries: { type: "string", default: path.join(here, "queries.json") }, out: { type: "string" } } });
  if (!values.db) {
    console.error("Usage: node bench/vector-gate.ts --db <copy of index.sqlite> [--queries file] [--out file.jsonl]");
    return 2;
  }
  const queries = JSON.parse(readFileSync(values.queries, "utf8")) as Array<{ id: string; query: string }>;
  const backend = await openBackend({ dbPath: values.db, keepWarm: false, llm: llmOptionsFrom(loadConfig(process.env)) });
  const qmd = await import("@tobilu/qmd");
  const store = await qmd.createStore({ dbPath: values.db });
  const stock = store.internal.searchVec as unknown as SearchVec;
  const indexes = openIndexes(stock, values.db);
  const run: Run = { stock, indexes, tally: {}, timing: {}, exactDroppedTop10: 0, exactFoundMore: 0, out: values.out };
  if (run.out) writeFileSync(run.out, "");
  try {
    if ((await Promise.all(indexes.map((i) => i.index.ready))).includes(false)) throw new Error("an index did not load");
    const names = (await backend.listCollections()).map((c) => c.name);
    const scopes: Array<string[] | undefined> = [undefined, ...names.map((n) => [n]), names];
    for (const q of queries) await compareQuery(run, backend, q, scopes);
    console.log(summary(run, queries.length * scopes.length));
    return (run.tally.stock?.different ?? 0) > 0 ? 1 : 0;
  } finally {
    for (const i of indexes) await i.index.close();
    await store.close();
    await backend.close();
  }
}

process.exit(await main());
