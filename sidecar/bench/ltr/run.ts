/**
 * Runs reranked searches through the sidecar's backend with a chosen ranker and records the
 * top 20, in the relevance benchmark's run format, so the live ranker can be scored and
 * compared with the offline evaluation.
 *
 *   node bench/ltr/run.ts --db copy.sqlite --queries queries.jsonl --out runs.jsonl \
 *     --config learned-k10 --ranker learned --shortlist 10 [--split test]
 *
 * Output holds private paths and passages: keep it outside the repository.
 */
import { parseArgs } from "node:util";
import { llmOptionsFrom, loadConfig } from "../../src/config.ts";
import { openBackend } from "../../src/store.ts";
import { appendJsonl, readJsonl } from "./io.ts";

interface Query { id: string; query: string; intent?: string; collections?: string[]; split?: string }

function session(body: string): string | null {
  if (!body.startsWith("---")) return null;
  const end = body.indexOf("\n---", 3);
  return /^session_id:\s*"?([^"\n]+)"?\s*$/m.exec(end < 0 ? body : body.slice(0, end))?.[1]?.trim() ?? null;
}

function args() {
  const { values } = parseArgs({ options: { db: { type: "string" }, queries: { type: "string" }, out: { type: "string" }, config: { type: "string" }, ranker: { type: "string", default: "learned" }, shortlist: { type: "string", default: "10" }, split: { type: "string" } } });
  if (!values.db || !values.queries || !values.out || !values.config) throw new Error("--db, --queries, --out and --config are required");
  return { ...values, db: values.db, queries: values.queries, out: values.out, config: values.config };
}

/** Queries of the split not yet recorded for this configuration, so a stopped run resumes. */
function pending(values: ReturnType<typeof args>): Query[] {
  const done = new Set(readJsonl<{ queryId: string; config: string }>(values.out).filter((r) => r.config === values.config).map((r) => r.queryId));
  return readJsonl<Query>(values.queries).filter((q) => !done.has(q.id) && (!values.split || q.split === values.split));
}

async function main(): Promise<number> {
  const values = args();
  const config = loadConfig({ ...process.env, MEMORIA_QMD_LLM: "remote" });
  if (config.llm.mode !== "remote") return 2;
  const queries = pending(values);
  const fallbacks: string[] = [];
  const backend = await openBackend({
    dbPath: values.db,
    keepWarm: true,
    vectorIndex: "stock",
    ftsThreads: 4,
    ranker: { mode: values.ranker === "learned" ? "learned" : "model", shortlist: Number(values.shortlist) },
    onLlmWarning: (m) => fallbacks.push(m),
    llm: { ...llmOptionsFrom(config), fallback: false } as never,
  });
  await backend.vectorIndexReady;
  try {
    const defaults = await backend.getDefaultCollectionNames();
    for (const [i, q] of queries.entries()) {
      const started = performance.now();
      const { hits, degradedReasons } = await backend.searchDetailed({ query: q.query, expand: false, ...(q.intent ? { intent: q.intent } : {}), collections: q.collections ?? defaults, limit: 20, minScore: 0, rerank: true });
      const tookMs = Math.round(performance.now() - started);
      const record = { config: values.config, queryId: q.id, tookMs, hits: hits.map((h) => ({ doc: h.displayPath, title: h.title, score: h.score, chunk: h.bestChunk, session: session(h.body) })) };
      appendJsonl(values.out, degradedReasons.length > 0 ? { ...record, error: `degraded: ${degradedReasons.join(",")}` } : record);
      console.error(`[${i + 1}/${queries.length}] ${q.id} ${tookMs}ms${fallbacks.length ? ` fallbacks=${fallbacks.length}` : ""}`);
    }
    return 0;
  } finally {
    await backend.close();
  }
}

process.exit(await main());
