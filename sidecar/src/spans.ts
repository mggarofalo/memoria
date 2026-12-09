import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";

/**
 * Stage timing for one search, for the latency benchmark (bench/latency.ts).
 *
 * A trace exists only inside `traced()`. The wrappers `instrumentSearch` installs ask
 * for the current trace on every call and, finding none, call straight through, so a
 * process that never opens a trace (the service) behaves exactly as before. Each
 * search runs in its own async context, so searches running together keep apart.
 *
 * What a property wrap can see of QMD 2.8.3's `hybridQuery`, and what it cannot:
 * - `searchFTS`, `searchVec`, `rerank` and `getContextForFile` are properties of the
 *   store `hybridQuery` is handed, looked up at each call, so they are wrapped there.
 * - The query embedding goes through `store.llm.embedBatch`, and the model half of the
 *   rerank through `store.llm.rerank`, so those are wrapped on the LLM.
 * - Body loading happens inside the FTS and vector SQL, so it is part of those two
 *   stages. Separating it needs a hunk in scripts/patch-qmd.ts.
 * - Query-time chunking calls the module's own `chunkDocumentAsync`, which no wrap
 *   reaches. It shows here as `fuseChunk`: the gap between the last retrieval call and
 *   the first rerank or context call, which also holds the RRF fusion and the
 *   `letOthersRun` yields patch-qmd.ts adds.
 */

export type StageName = "fts" | "embed" | "vector" | "rerank" | "rerankModel" | "context" | "snippet";

export interface Span {
  stage: StageName;
  /** Milliseconds from the start of the trace. */
  start: number;
  end: number;
}

export class Trace {
  readonly spans: Span[] = [];
  readonly counters: Record<string, number> = {};
  readonly origin: number;
  end: number | undefined;

  constructor(origin: number = performance.now()) {
    this.origin = origin;
  }

  record(stage: StageName, start: number, end: number): void {
    this.spans.push({ stage, start: start - this.origin, end: end - this.origin });
  }

  count(name: string, by: number): void {
    this.counters[name] = (this.counters[name] ?? 0) + by;
  }
}

const current = new AsyncLocalStorage<Trace>();

export function activeTrace(): Trace | undefined {
  return current.getStore();
}

/** Runs `work` with a trace of its own, and returns both. */
export async function traced<T>(work: () => Promise<T>, now: () => number = () => performance.now()): Promise<{ value: T; trace: Trace }> {
  const trace = new Trace(now());
  try {
    const value = await current.run(trace, work);
    return { value, trace };
  } finally {
    trace.end = now() - trace.origin;
  }
}

function isPromise(value: unknown): value is Promise<unknown> {
  return typeof (value as { then?: unknown } | null)?.then === "function";
}

/**
 * Times `work` as `stage` in the current trace, if there is one. Synchronous work is
 * timed as such; a promise is timed until it settles, rejected or not. `observe` sees
 * the result, to count what the stage handled.
 */
export function timed<T>(stage: StageName, work: () => T, observe?: (result: Awaited<T>, trace: Trace) => void, now: () => number = () => performance.now()): T {
  const trace = current.getStore();
  if (!trace) return work();
  const start = now();
  const result = work();
  if (!isPromise(result)) {
    trace.record(stage, start, now());
    observe?.(result as Awaited<T>, trace);
    return result;
  }
  return result.then(
    (value) => {
      trace.record(stage, start, now());
      observe?.(value as Awaited<T>, trace);
      return value;
    },
    (err: unknown) => {
      trace.record(stage, start, now());
      throw err;
    },
  ) as T;
}

type Method = (...args: never[]) => unknown;

/** Replaces `target[key]` with a timed call to the original, bound to `target`. */
export function wrapMethod<K extends string>(target: Record<K, Method>, key: K, stage: StageName, observe?: (result: never, trace: Trace) => void): void {
  const original = target[key].bind(target) as (...args: unknown[]) => unknown;
  target[key] = ((...args: unknown[]) => timed(stage, () => original(...args), observe as never)) as never;
}

interface BodyRow {
  body?: string;
}

function countBodies(prefix: string): (rows: BodyRow[], trace: Trace) => void {
  return (rows, trace) => {
    trace.count(`${prefix}Rows`, rows.length);
    trace.count(`${prefix}BodyChars`, rows.reduce((sum, row) => sum + (row.body?.length ?? 0), 0));
  };
}

function countRerankInput(trace: Trace, documents: ReadonlyArray<{ text: string }>): void {
  trace.count("rerankDocs", documents.length);
  trace.count("rerankChars", documents.reduce((sum, d) => sum + d.text.length, 0));
}

/** What `instrumentSearch` wraps on the SDK's internal store. */
export interface InstrumentableStore {
  searchFTS: Method;
  searchVec: Method;
  rerank: Method;
  getContextForFile: Method;
}

/** What it wraps on the LLM `hybridQuery` reaches through `store.llm`. */
export interface InstrumentableLlm {
  embedBatch: Method;
  rerank: Method;
}

/** Wraps the calls `hybridQuery` makes, as described at the top of this file. */
export function instrumentSearch(store: InstrumentableStore, llm: InstrumentableLlm | undefined): void {
  wrapMethod(store as never, "searchFTS", "fts", countBodies("fts") as never);
  wrapMethod(store as never, "searchVec", "vector", countBodies("vec") as never);
  const rerank = store.rerank.bind(store) as (query: string, documents: Array<{ text: string }>, ...rest: unknown[]) => unknown;
  store.rerank = ((query: string, documents: Array<{ text: string }>, ...rest: unknown[]) => {
    const trace = current.getStore();
    if (trace) countRerankInput(trace, documents);
    return timed("rerank", () => rerank(query, documents, ...rest));
  }) as never;
  wrapMethod(store as never, "getContextForFile", "context");
  if (!llm) return;
  wrapMethod(llm as never, "embedBatch", "embed");
  wrapMethod(llm as never, "rerank", "rerankModel");
}

/** Per-stage milliseconds for one search, summed over every call to a stage. */
export type StageTimes = Partial<Record<StageName | "fuseChunk" | "total" | "other", number>>;

const TOP_LEVEL: readonly StageName[] = ["fts", "embed", "vector", "rerank", "context", "snippet"];

function sumOf(spans: readonly Span[], stage: StageName): number | undefined {
  const own = spans.filter((s) => s.stage === stage);
  return own.length === 0 ? undefined : own.reduce((sum, s) => sum + (s.end - s.start), 0);
}

/**
 * From the end of the last FTS or vector call to the start of the first rerank or
 * context call: fusion and query-time chunking. Undefined when either side is missing.
 */
function fuseChunkGap(spans: readonly Span[]): number | undefined {
  const retrieval = spans.filter((s) => s.stage === "fts" || s.stage === "vector");
  const after = spans.filter((s) => s.stage === "rerank" || s.stage === "context");
  if (retrieval.length === 0 || after.length === 0) return undefined;
  const from = Math.max(...retrieval.map((s) => s.end));
  const to = Math.min(...after.map((s) => s.start));
  return Math.max(0, to - from);
}

/**
 * Per-stage totals, the fusion-and-chunking gap, the whole trace, and `other`: the
 * total less every top-level stage and the gap. `rerankModel` is inside `rerank`, so
 * it is reported but not subtracted.
 */
export function stageTimes(trace: Pick<Trace, "spans" | "end">): StageTimes {
  const out: StageTimes = {};
  for (const stage of [...TOP_LEVEL, "rerankModel" as const]) {
    const ms = sumOf(trace.spans, stage);
    if (ms !== undefined) out[stage] = ms;
  }
  const gap = fuseChunkGap(trace.spans);
  if (gap !== undefined) out.fuseChunk = gap;
  if (trace.end === undefined) return out;
  out.total = trace.end;
  const accounted = TOP_LEVEL.reduce((sum, stage) => sum + (out[stage] ?? 0), 0) + (gap ?? 0);
  out.other = Math.max(0, trace.end - accounted);
  return out;
}
