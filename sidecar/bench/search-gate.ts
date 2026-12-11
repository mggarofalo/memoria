/**
 * Gate F for a lossless change: does every search still answer exactly as before?
 *
 *   node bench/search-gate.ts --db <copy of index.sqlite> --out before.jsonl   # on the old code
 *   node bench/search-gate.ts --db <copy of index.sqlite> --out after.jsonl    # on the new code
 *   node bench/search-gate.ts --compare before.jsonl after.jsonl
 *
 * Searches each query as bench/latency.ts does (unexpanded, over the service's default
 * collections, limit 10, a snippet per hit), with and without rerank, and writes one line per
 * search: each hit's file, score, best chunk position and snippet. `--compare` says which
 * searches differ in any of those, and exits 1 if any do. A search that degraded on either
 * side is reported apart, as it says nothing about the change. The lines hold snippets of the
 * index's documents: keep them out of the repository.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { llmOptionsFrom, loadConfig } from "../src/config.ts";
import { openBackend } from "../src/store.ts";
import { FTS_THREADS } from "../src/fts-pool.ts";
import { chooseCollections, defaultCollections, parseQueries } from "./latency-core.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

export interface GateLine {
  id: string;
  rerank: boolean;
  degraded: string[];
  hits: Array<{ file: string; score: number; bestChunkPos: number; line: number; snippet: string }>;
}

/** Which searches differ, by `id/rerank`, leaving out those that degraded on either side. */
export function compareGate(before: readonly GateLine[], after: readonly GateLine[]): { same: number; different: string[]; degraded: string[]; missing: string[] } {
  const key = (l: GateLine) => `${l.id}/${l.rerank ? "rerank" : "norerank"}`;
  const old = new Map(before.map((l) => [key(l), l]));
  const out = { same: 0, different: [] as string[], degraded: [] as string[], missing: [] as string[] };
  for (const l of after) {
    const o = old.get(key(l));
    if (!o) out.missing.push(key(l));
    else if (o.degraded.length > 0 || l.degraded.length > 0) out.degraded.push(key(l));
    else if (isDeepStrictEqual(o.hits, l.hits)) out.same++;
    else out.different.push(key(l));
  }
  // A search recorded before and not after was lost: that fails the gate too.
  const now = new Set(after.map(key));
  for (const k of old.keys()) if (!now.has(k)) out.missing.push(k);
  return out;
}

/** `norerank,rerank` and the like; anything else is refused rather than read as unreranked. */
export function modesFrom(raw: string): boolean[] {
  return raw.split(",").map((m) => {
    const mode = m.trim();
    if (mode !== "rerank" && mode !== "norerank") throw new Error(`--modes takes rerank and norerank, got "${mode}"`);
    return mode === "rerank";
  });
}

const readLines = (file: string): GateLine[] => readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as GateLine);

async function record(db: string, queriesFile: string, out: string, modes: boolean[]): Promise<void> {
  const config = loadConfig(process.env);
  const backend = await openBackend({ dbPath: db, keepWarm: config.keepWarm, llm: llmOptionsFrom(config), vectorIndex: config.vectorIndex, ftsThreads: FTS_THREADS });
  try {
    await backend.vectorIndexReady;
    const collections = chooseCollections(undefined, defaultCollections(await backend.getDefaultCollectionNames(), (await backend.listCollections()).map((c) => c.name)));
    const lines: GateLine[] = [];
    for (const rerank of modes)
      for (const q of parseQueries(JSON.parse(readFileSync(queriesFile, "utf8")))) {
        const outcome = await backend.searchDetailed({ query: q.query, expand: false, ...(collections ? { collections } : {}), limit: 10, minScore: 0, rerank });
        const hits = outcome.hits.map((h) => ({ file: h.file, score: h.score, bestChunkPos: h.bestChunkPos, ...backend.snippet(h.body, q.query, 300, h.bestChunkPos, h.bestChunk.length, undefined) }));
        lines.push({ id: q.id, rerank, degraded: outcome.degradedReasons, hits });
      }
    writeFileSync(out, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  } finally {
    await backend.close();
  }
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { db: { type: "string" }, out: { type: "string" }, queries: { type: "string", default: path.join(here, "queries.json") }, modes: { type: "string", default: "norerank,rerank" }, compare: { type: "boolean", default: false } },
  });
  if (values.compare && positionals.length === 2) {
    const result = compareGate(readLines(positionals[0]!), readLines(positionals[1]!));
    console.log(JSON.stringify(result, null, 1));
    return result.different.length > 0 || result.missing.length > 0 ? 1 : 0;
  }
  if (!values.db || !values.out) {
    console.error("Usage: node bench/search-gate.ts --db <copy of index.sqlite> --out file.jsonl [--queries file] [--modes norerank,rerank] | --compare before.jsonl after.jsonl");
    return 2;
  }
  await record(values.db, values.queries, values.out, modesFrom(values.modes));
  return 0;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(await main());
