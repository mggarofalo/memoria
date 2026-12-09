import type { StageTimes } from "../src/spans.ts";

/**
 * The latency benchmark's pure parts, apart from opening an index so they can be
 * tested alone. bench/latency.ts runs them against a real index and worker.
 */

/** cold: `llm_cache` emptied before each pass. warm: a pass first fills it. norerank: no reranker. */
export type Mode = "cold" | "warm" | "norerank";
export const MODES: readonly Mode[] = ["cold", "warm", "norerank"];

export interface LatencyQuery {
  id: string;
  query: string;
}

/** What the worker's rerank llama-server did during one search, seen by the tap. */
export interface TapPhases {
  /** Wall time with at least one /tokenize or /detokenize call open. */
  tokenizeMs: number;
  /** Wall time with a /completion call open. */
  completionMs: number;
  completionCalls: number;
  tokenizeCalls: number;
  /** Prompt tokens llama-server evaluated, over every scored document. */
  promptTokens: number;
  /** llama-server's own prompt-processing time, summed per document. Exceeds wall time when slots run together. */
  promptMsSum: number;
}

export interface Sample {
  type: "sample";
  run: string;
  sha: string;
  topology: string;
  mode: Mode;
  concurrency: number;
  rep: number;
  id: string;
  hits: number;
  /** The hits' files, in order: what a change that should not alter results is checked against. */
  files?: string[];
  stages: StageTimes;
  counters: Record<string, number>;
  tap?: TapPhases;
  /** The search's start and end, in epoch milliseconds: what the tap's log is matched against. */
  window?: [number, number];
  /** The host's one-minute load average as the search ended: other work on the machine skews every stage. */
  load1?: number;
  error?: string;
}

export interface StageSummary {
  n: number;
  p50: number;
  p95: number;
  mean: number;
}

export interface GroupSummary {
  type: "summary";
  run: string;
  sha: string;
  topology: string;
  mode: Mode;
  concurrency: number;
  samples: number;
  errors: number;
  /** Queries finished per second over the whole group. */
  throughputQps: number;
  stages: Record<string, StageSummary>;
}

/** Linear interpolation between closest ranks, as numpy's default. Null for no values. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (rank - lo);
}

export function summarizeValues(values: readonly number[]): StageSummary | null {
  if (values.length === 0) return null;
  return {
    n: values.length,
    p50: percentile(values, 50)!,
    p95: percentile(values, 95)!,
    mean: values.reduce((a, b) => a + b, 0) / values.length,
  };
}

/** Every value a sample carries, flattened to one name each: stages, tap phases and counters. */
export function sampleMetrics(sample: Pick<Sample, "stages" | "tap" | "counters" | "load1">): Record<string, number> {
  const out: Record<string, number> = {};
  if (sample.load1 !== undefined) out.load1 = sample.load1;
  for (const [name, ms] of Object.entries(sample.stages)) if (ms !== undefined) out[name] = ms;
  for (const [name, value] of Object.entries(sample.tap ?? {})) out[`tap.${name}`] = value;
  for (const [name, value] of Object.entries(sample.counters)) out[`n.${name}`] = value;
  return out;
}

/** One summary over a group's samples. Failed samples are counted, not measured. */
export function summarizeGroup(samples: readonly Sample[], wallMs: number): Omit<GroupSummary, "type" | "run" | "sha" | "topology" | "mode" | "concurrency"> {
  const ok = samples.filter((s) => s.error === undefined);
  const byMetric = new Map<string, number[]>();
  for (const sample of ok) {
    for (const [name, value] of Object.entries(sampleMetrics(sample))) {
      byMetric.set(name, [...(byMetric.get(name) ?? []), value]);
    }
  }
  const stages: Record<string, StageSummary> = {};
  for (const [name, values] of [...byMetric].sort(([a], [b]) => a.localeCompare(b))) stages[name] = summarizeValues(values)!;
  return {
    samples: samples.length,
    errors: samples.length - ok.length,
    throughputQps: wallMs > 0 ? (ok.length * 1000) / wallMs : 0,
    stages,
  };
}

/** Runs `work` over `items` with at most `limit` in flight, keeping input order in the output. */
export async function runPool<T, R>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
  return out;
}

/** Total length covered by a set of possibly overlapping intervals. */
export function unionMs(intervals: ReadonlyArray<readonly [number, number]>): number {
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let open: [number, number] | undefined;
  for (const [start, end] of sorted) {
    if (open && start <= open[1]) {
      open[1] = Math.max(open[1], end);
      continue;
    }
    if (open) total += open[1] - open[0];
    open = [start, end];
  }
  return open ? total + open[1] - open[0] : total;
}

export interface TapEvent {
  path: string;
  start: number;
  end: number;
  promptTokens: number;
  promptMs: number;
}

/**
 * The tap's calls that start inside [from, to], as phases. Only meaningful with one
 * search in flight. Matched on start alone: the tap and the benchmark are separate
 * processes, and their clocks disagree by milliseconds, so a call's end can land just
 * past the search's.
 */
export function tapPhases(events: readonly TapEvent[], from: number, to: number): TapPhases {
  const inside = events.filter((e) => e.start >= from && e.start <= to);
  const tokenizing = inside.filter((e) => e.path === "/tokenize" || e.path === "/detokenize");
  const completing = inside.filter((e) => e.path === "/completion");
  return {
    tokenizeMs: unionMs(tokenizing.map((e) => [e.start, e.end] as const)),
    completionMs: unionMs(completing.map((e) => [e.start, e.end] as const)),
    completionCalls: completing.length,
    tokenizeCalls: tokenizing.length,
    promptTokens: completing.reduce((sum, e) => sum + e.promptTokens, 0),
    promptMsSum: completing.reduce((sum, e) => sum + e.promptMs, 0),
  };
}

/** The tap's log: one JSON event per line. Blank lines and a torn last line are skipped. */
export function parseTapLog(text: string): TapEvent[] {
  const events: TapEvent[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      events.push(JSON.parse(line) as TapEvent);
    } catch {
      // The tap may be writing the last line as this reads it.
    }
  }
  return events;
}

/** Prompt tokens and prompt time from a /completion response: one object, or one per prompt. */
export function completionTimings(body: unknown): { promptTokens: number; promptMs: number } {
  const items = Array.isArray(body) ? body : [body];
  let promptTokens = 0;
  let promptMs = 0;
  for (const item of items) {
    const t = (item as { timings?: { prompt_n?: unknown; prompt_ms?: unknown } } | null)?.timings;
    if (typeof t?.prompt_n === "number") promptTokens += t.prompt_n;
    if (typeof t?.prompt_ms === "number") promptMs += t.prompt_ms;
  }
  return { promptTokens, promptMs };
}

/** The queries file: an array of objects with at least `id` and `query`. bench/queries.json fits. */
export function parseQueries(raw: unknown): LatencyQuery[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("The queries file must be a non-empty JSON array");
  return raw.map((entry, i) => {
    const { id, query } = (entry ?? {}) as { id?: unknown; query?: unknown };
    if (typeof query !== "string" || query.trim() === "") throw new Error(`Query ${i} has no \`query\` text`);
    return { id: typeof id === "string" && id !== "" ? id : `q${i}`, query };
  });
}

export function parseModes(raw: string): Mode[] {
  const modes = raw.split(",").map((m) => m.trim()).filter((m) => m !== "");
  const unknown = modes.filter((m) => !(MODES as readonly string[]).includes(m));
  if (unknown.length > 0 || modes.length === 0) throw new Error(`--modes takes ${MODES.join(", ")}; got ${raw}`);
  return modes as Mode[];
}

export function parseConcurrency(raw: string): number[] {
  const values = raw.split(",").map((c) => Number(c.trim()));
  if (values.length === 0 || values.some((c) => !Number.isInteger(c) || c < 1 || c > 64)) throw new Error(`--concurrency takes whole numbers 1 to 64; got ${raw}`);
  return values;
}

/** The collections a search names, as the service picks them for a request that names none (src/routes.ts). */
export function defaultCollections(defaults: readonly string[], all: readonly string[]): string[] {
  return defaults.length > 0 ? [...defaults] : [...all];
}

/**
 * `--collections`: unset searches what the service would, `none` passes no filter at
 * all (QMD then scans vectors once, unfiltered), and a comma list names them.
 */
export function chooseCollections(raw: string | undefined, service: readonly string[]): string[] | undefined {
  if (raw === undefined) return [...service];
  if (raw === "none") return undefined;
  const named = raw.split(",").map((c) => c.trim()).filter((c) => c !== "");
  if (named.length === 0) throw new Error("--collections takes a comma list or none");
  return named;
}

const fmt = (v: number | undefined): string => (v === undefined ? "" : v >= 100 ? v.toFixed(0) : v.toFixed(1));

/** A Markdown table: one row per group, p50/p95 per metric. */
export function markdownTable(groups: readonly GroupSummary[], metrics: readonly string[]): string {
  const head = `| topology | mode | conc | n | qps | ${metrics.map((m) => `${m} p50/p95`).join(" | ")} |`;
  const rule = `|${" --- |".repeat(5 + metrics.length)}`;
  const rows = groups.map((g) => {
    const cells = metrics.map((m) => {
      const s = g.stages[m];
      return s ? `${fmt(s.p50)} / ${fmt(s.p95)}` : "–";
    });
    return `| ${g.topology} | ${g.mode} | ${g.concurrency} | ${g.samples - g.errors} | ${g.throughputQps.toFixed(2)} | ${cells.join(" | ")} |`;
  });
  return [head, rule, ...rows].join("\n");
}
