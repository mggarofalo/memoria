/**
 * Runs each search configuration over the query set on a real index and records the
 * top results, for pooling and scoring.
 *
 *   MEMORIA_QMD_WORKER_URL=http://127.0.0.1:8383 MEMORIA_QMD_WORKER_TOKEN=... \
 *     node --max-old-space-size=6144 bench/quality/run-configs.ts \
 *       --db /path/to/copy/index.sqlite --queries queries.jsonl --out-dir runs/ [--configs default,no-rerank] [--split dev]
 *
 * QMD writes its rerank cache into the index, so `--db` must be a copy you can spare.
 * Each configuration appends to `<out-dir>/<config>.jsonl` after every query, and a
 * query already recorded there is skipped, so an interrupted run resumes. The query set
 * and the runs hold private text: keep them outside the repository.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../../src/config.ts";
import { openBackend, type OpenedBackend, type SearchHit } from "../../src/store.ts";
import { CONFIGS, configNamed } from "./configs.ts";
import { appendJsonl, readJsonl, readQueries } from "./io.ts";
import { frontmatterSession } from "./pool.ts";
import type { QualityQuery, RunHit, RunRecord } from "./types.ts";

function toRunHit(hit: SearchHit): RunHit {
  return { doc: hit.displayPath, title: hit.title, score: hit.score, chunk: hit.bestChunk, session: frontmatterSession(hit.body) };
}

async function defaultCollections(backend: OpenedBackend): Promise<string[]> {
  const defaults = await backend.getDefaultCollectionNames();
  return defaults.length > 0 ? defaults : (await backend.listCollections()).map((c) => c.name);
}

/**
 * A degraded answer (a worker briefly unreachable under load) is not this configuration's
 * result, so it is retried after a pause before being recorded as an error.
 */
async function runWithRetry(backend: OpenedBackend, config: string, query: QualityQuery, collections: string[], tries = 4): Promise<RunRecord> {
  let record = await runOne(backend, config, query, collections);
  for (let i = 1; i < tries && record.error; i++) {
    await new Promise((resolve) => setTimeout(resolve, 15_000 * i));
    record = await runOne(backend, config, query, collections);
  }
  return record;
}

async function runOne(backend: OpenedBackend, config: string, query: QualityQuery, collections: string[]): Promise<RunRecord> {
  const options = configNamed(config)(query, query.collections ?? collections);
  const started = performance.now();
  try {
    const { hits, degradedReasons } = await backend.searchDetailed(options);
    const record: RunRecord = { config, queryId: query.id, tookMs: Math.round(performance.now() - started), hits: hits.map(toRunHit) };
    return degradedReasons.length > 0 ? { ...record, error: `degraded: ${degradedReasons.join(", ")}` } : record;
  } catch (err) {
    return { config, queryId: query.id, tookMs: Math.round(performance.now() - started), hits: [], error: err instanceof Error ? err.message : String(err) };
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { db: { type: "string" }, queries: { type: "string" }, "out-dir": { type: "string" }, configs: { type: "string", default: Object.keys(CONFIGS).join(",") }, split: { type: "string" } } });
  if (!values.db || !values.queries || !values["out-dir"]) {
    console.error("--db, --queries and --out-dir are required");
    return 2;
  }
  const configs = values.configs!.split(",").map((c) => c.trim()).filter(Boolean);
  configs.forEach(configNamed);
  const config = loadConfig({ ...process.env, MEMORIA_QMD_LLM: "remote" });
  if (config.llm.mode !== "remote") return 2;
  const queries = readQueries(values.queries).filter((q) => !values.split || q.split === values.split);
  mkdirSync(values["out-dir"], { recursive: true });

  const backend = await openBackend({
    dbPath: values.db,
    keepWarm: true,
    llm: { mode: "remote", workers: config.llm.workers, embedDimensions: config.llm.embedDimensions, fallback: false },
    onLlmDegraded: (entry) => console.error(JSON.stringify(entry)),
  });
  try {
    const collections = await defaultCollections(backend);
    for (const name of configs) {
      const out = path.join(values["out-dir"], `${name}.jsonl`);
      const done = new Set(readJsonl<RunRecord>(out).filter((r) => !r.error).map((r) => r.queryId));
      const todo = queries.filter((q) => !done.has(q.id));
      for (const [i, query] of todo.entries()) {
        const record = await runWithRetry(backend, name, query, collections);
        appendJsonl(out, record);
        console.error(`[${name} ${i + 1}/${todo.length}] ${query.id} ${record.tookMs}ms${record.error ? ` ERROR ${record.error}` : ""}`);
      }
    }
    return 0;
  } finally {
    await backend.close();
  }
}

process.exit(await main());
