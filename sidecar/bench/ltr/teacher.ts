/**
 * Records the reranker's score for every fused candidate (limit and candidate limit 40), so
 * a learned ranker can be distilled from it and shortlists can be scored offline.
 *
 *   node bench/ltr/teacher.ts --db copy.sqlite --queries queries.jsonl --out teacher.jsonl
 *
 * Output holds private paths: keep it outside the repository.
 */
import { parseArgs } from "node:util";
import { llmOptionsFrom, loadConfig } from "../../src/config.ts";
import { openBackend } from "../../src/store.ts";
import { appendJsonl, readJsonl } from "./io.ts";

interface Query { id: string; query: string; intent?: string; collections?: string[] }

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { db: { type: "string" }, queries: { type: "string" }, out: { type: "string" } } });
  if (!values.db || !values.queries || !values.out) return 2;
  const config = loadConfig({ ...process.env, MEMORIA_QMD_LLM: "remote" });
  if (config.llm.mode !== "remote") return 2;
  const done = new Set(readJsonl<{ queryId: string }>(values.out).map((r) => r.queryId));
  const queries = readJsonl<Query>(values.queries).filter((q) => !done.has(q.id));
  const backend = await openBackend({ dbPath: values.db, keepWarm: true, vectorIndex: "stock", llm: { ...llmOptionsFrom(config), fallback: false } as never });
  await backend.vectorIndexReady;
  try {
    const defaults = await backend.getDefaultCollectionNames();
    for (const [i, q] of queries.entries()) {
      const started = performance.now();
      const outcome = await backend.searchDetailed({ query: q.query, expand: false, ...(q.intent ? { intent: q.intent } : {}), collections: q.collections ?? defaults, limit: 40, candidateLimit: 40, minScore: 0, rerank: true });
      if (outcome.degradedReasons.length > 0) {
        console.error(`${q.id} degraded: ${outcome.degradedReasons.join(",")}`);
        continue;
      }
      appendJsonl(values.out, { queryId: q.id, ms: Math.round(performance.now() - started), scores: outcome.hits.map((h) => ({ doc: h.displayPath, score: h.score })) });
      console.error(`[${i + 1}/${queries.length}] ${q.id} ${Math.round(performance.now() - started)}ms`);
    }
    return 0;
  } finally {
    await backend.close();
  }
}

process.exit(await main());
