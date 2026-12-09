/**
 * Stage-by-stage search latency on a real index and worker.
 *
 *   MEMORIA_QMD_LLM=remote MEMORIA_QMD_WORKER_URL=http://127.0.0.1:28383 MEMORIA_QMD_WORKER_TOKEN=... \
 *     node --max-old-space-size=4096 bench/latency.ts --db /path/to/a/copy/index.sqlite
 *
 * Opens the index the way the service does (its configuration from the same
 * environment variables, src/config.ts) with stage spans on (src/spans.ts), and
 * searches each query as a default `memoria query` does: unexpanded, over the
 * collections the service picks for a request that names none, then a snippet per
 * hit. Modes, each at every concurrency:
 *
 * - cold: `llm_cache` emptied before each pass, so every rerank goes to the worker.
 * - warm: one unrecorded pass fills the cache first.
 * - norerank: no reranker, as `--no-rerank`.
 *
 * It writes to the index (`llm_cache`, and emptying it), so give it a copy, never a
 * live index. One JSON line per search, and a summary line per mode and concurrency
 * with p50 and p95 per stage, go to `--out-dir`, tagged with the git commit. With
 * `--tap-log`, the log of bench/llama-tap.ts in front of the worker's rerank
 * llama-server, searches at concurrency 1 also record tokenizing and scoring time.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir, loadavg } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { llmOptionsFrom, loadConfig } from "../src/config.ts";
import { stageTimes, timed, traced } from "../src/spans.ts";
import { openBackend, type OpenedBackend } from "../src/store.ts";
import { FTS_THREADS } from "../src/fts-pool.ts";
import {
  chooseCollections,
  defaultCollections,
  markdownTable,
  parseConcurrency,
  parseTapLog,
  parseModes,
  parseQueries,
  runPool,
  summarizeGroup,
  tapPhases,
  type GroupSummary,
  type LatencyQuery,
  type Mode,
  type Sample,
} from "./latency-core.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

function gitSha(explicit: string | undefined): string {
  if (explicit) return explicit;
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: here, encoding: "utf8" }).trim();
    const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: here, encoding: "utf8" }).trim() !== "";
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return "unknown";
  }
}

interface Context {
  backend: OpenedBackend;
  collections: string[] | undefined;
  limit: number;
  tapLog: string | undefined;
  quietLoad: number | undefined;
  base: Pick<Sample, "run" | "sha" | "topology">;
  out: string;
}

async function searchOnce(ctx: Context, q: LatencyQuery, rerank: boolean) {
  return traced(async () => {
    const outcome = await ctx.backend.searchDetailed({ query: q.query, expand: false, ...(ctx.collections ? { collections: ctx.collections } : {}), limit: ctx.limit, minScore: 0, rerank });
    // As the route does: a snippet per hit, around the best chunk.
    for (const hit of outcome.hits) timed("snippet", () => ctx.backend.snippet(hit.body, q.query, 300, hit.bestChunkPos, hit.bestChunk.length, undefined));
    return outcome;
  });
}

async function measure(ctx: Context, q: LatencyQuery, mode: Mode, concurrency: number, rep: number): Promise<Sample> {
  const sample: Sample = { type: "sample", ...ctx.base, mode, concurrency, rep, id: q.id, hits: 0, stages: {}, counters: {} };
  const started = performance.now();
  try {
    const { value, trace } = await searchOnce(ctx, q, mode !== "norerank");
    sample.hits = value.hits.length;
    sample.files = value.hits.map((h) => h.file);
    sample.stages = stageTimes(trace);
    sample.counters = trace.counters;
    if (value.degradedReasons.length > 0) sample.error = `degraded: ${value.degradedReasons.join(",")}`;
    const from = performance.timeOrigin + trace.origin;
    sample.window = [from, from + (trace.end ?? 0)];
  } catch (err) {
    sample.error = err instanceof Error ? err.message : String(err);
    sample.stages = { total: performance.now() - started };
  }
  sample.load1 = loadavg()[0]!;
  return sample;
}

/** With one search in flight, the tap's calls inside a search's window are that search's. */
function addTapPhases(ctx: Context, samples: Sample[]): void {
  if (!ctx.tapLog || !existsSync(ctx.tapLog)) return;
  const events = parseTapLog(readFileSync(ctx.tapLog, "utf8"));
  for (const s of samples) if (s.window && s.concurrency === 1) s.tap = tapPhases(events, s.window[0], s.window[1]);
}

/** Other work on the machine skews every stage, so a pass can wait for the one-minute load to fall below `limit`. */
async function waitForQuiet(limit: number | undefined): Promise<void> {
  if (limit === undefined) return;
  while (loadavg()[0]! >= limit) {
    console.error(`waiting for load ${loadavg()[0]!.toFixed(1)} to fall below ${limit}`);
    await new Promise((r) => setTimeout(r, 15_000));
  }
}

async function runGroup(ctx: Context, queries: LatencyQuery[], mode: Mode, concurrency: number, reps: number): Promise<GroupSummary> {
  const samples: Sample[] = [];
  let wall = 0;
  for (let rep = 0; rep < reps; rep++) {
    await waitForQuiet(ctx.quietLoad);
    if (mode === "cold") ctx.backend.purgeCache();
    const started = performance.now();
    samples.push(...(await runPool(queries, concurrency, (q) => measure(ctx, q, mode, concurrency, rep))));
    wall += performance.now() - started;
    const failed = samples.filter((s) => s.error !== undefined).length;
    console.error(`${mode} c${concurrency} rep ${rep + 1}/${reps}: ${samples.length} searches, ${failed} failed`);
  }
  addTapPhases(ctx, samples);
  for (const s of samples) appendFileSync(ctx.out, `${JSON.stringify(s)}\n`, "utf8");
  const summary: GroupSummary = { type: "summary", ...ctx.base, mode, concurrency, ...summarizeGroup(samples, wall) };
  appendFileSync(ctx.out, `${JSON.stringify(summary)}\n`, "utf8");
  return summary;
}

const USAGE = "Usage: node bench/latency.ts --db <copy of index.sqlite> [--queries bench/queries.json] [--modes cold,warm,norerank] [--concurrency 1,4] [--reps 3] [--limit 10] [--topology native] [--out-dir dir] [--sha sha] [--tap-log tap.jsonl] [--quiet-load 8] [--collections a,b|none] [--fts-threads 4]";

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      db: { type: "string" },
      queries: { type: "string", default: path.join(here, "queries.json") },
      modes: { type: "string", default: "cold,warm,norerank" },
      concurrency: { type: "string", default: "1,4" },
      reps: { type: "string", default: "3" },
      limit: { type: "string", default: "10" },
      topology: { type: "string", default: "native" },
      "out-dir": { type: "string", default: path.join(homedir(), ".local/state/search-climb/results/harness") },
      sha: { type: "string" },
      "tap-log": { type: "string" },
      "quiet-load": { type: "string" },
      collections: { type: "string" },
      "fts-threads": { type: "string", default: String(FTS_THREADS) },
    },
  });
  if (!values.db) {
    console.error(USAGE);
    return 2;
  }
  const queries = parseQueries(JSON.parse(readFileSync(values.queries, "utf8")));
  const modes = parseModes(values.modes);
  const concurrencies = parseConcurrency(values.concurrency);
  const reps = Number(values.reps);
  const sha = gitSha(values.sha);
  const run = new Date().toISOString().replace(/[:.]/g, "-");
  mkdirSync(values["out-dir"], { recursive: true });
  const out = path.join(values["out-dir"], `${run}-${values.topology}-${sha.slice(0, 7)}.jsonl`);

  const config = loadConfig(process.env);
  const backend = await openBackend({
    dbPath: values.db,
    keepWarm: config.keepWarm,
    llm: llmOptionsFrom(config),
    spans: true,
    vectorIndex: config.vectorIndex,
    rerankInput: config.rerankInput,
    ftsThreads: Number(values["fts-threads"]),
    onLlmDegraded: (entry) => console.error(JSON.stringify(entry)),
  });
  try {
    console.error(`vector index answering: ${await backend.vectorIndexReady}`);
    console.error(`keyword search threads answering: ${await backend.ftsThreadsReady}`);
    const collections = chooseCollections(values.collections, defaultCollections(await backend.getDefaultCollectionNames(), (await backend.listCollections()).map((c) => c.name)));
    const ctx: Context = { backend, collections, limit: Number(values.limit), tapLog: values["tap-log"], quietLoad: values["quiet-load"] === undefined ? undefined : Number(values["quiet-load"]), base: { run, sha, topology: values.topology }, out };
    console.error(`${queries.length} queries over ${collections?.join(", ") ?? "every collection, unfiltered"}; writing ${out}`);
    // One unrecorded search of each kind: the first pays for opening statements and connections.
    await searchOnce(ctx, queries[0]!, true);
    await searchOnce(ctx, queries[0]!, false);
    const groups: GroupSummary[] = [];
    for (const mode of modes) {
      if (mode === "warm") await runPool(queries, 1, (q) => searchOnce(ctx, q, true));
      for (const c of concurrencies) groups.push(await runGroup(ctx, queries, mode, c, reps));
    }
    console.log(markdownTable(groups, ["total", "fts", "embed", "vector", "fuseChunk", "rerank", "rerankModel", "context", "snippet", "other", "load1"]));
    if (values["tap-log"]) console.log(`\n${markdownTable(groups.filter((g) => g.concurrency === 1 && g.mode !== "norerank"), ["tap.tokenizeMs", "tap.completionMs", "tap.promptTokens", "tap.promptMsSum", "n.rerankDocs", "n.rerankChars"])}`);
    return groups.some((g) => g.errors > 0) ? 1 : 0;
  } finally {
    await backend.close();
  }
}

process.exit(await main());
