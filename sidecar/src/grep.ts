import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { HttpError } from "./errors.ts";
import { OutputCollector, type RawMatch } from "./grep-output.ts";
import type { GrepTarget } from "./grep-select.ts";
import { patternProblem, rgArgs, type Ripgrep, type RgSearch } from "./ripgrep.ts";

/**
 * One grep over files the index selected: `rg` runs over them in batches, newest first, and
 * stops at the first limit. What it found so far is the answer, marked truncated.
 */

export interface GrepQuery {
  pattern: string;
  fixed: boolean;
  ignoreCase: boolean;
  word: boolean;
  context: number;
  /** One match per document, the first, and no context. */
  filesOnly: boolean;
  maxMatches: number;
  maxPerDocument: number;
}

export interface GrepLimits {
  deadlineMs: number;
  maxResponseBytes: number;
  maxFileBytes: number;
  /** Most paths in one `rg` run. */
  batchPaths: number;
  /** Most bytes of paths in one `rg` run, as a command line has a limit. */
  batchBytes: number;
  /** Most bytes the stale check reads; files past it are reported stale, as unchecked. */
  hashBytes: number;
}

export const GREP_BATCH_PATHS = 1000;
/** Windows allows a command line of 32,767 characters; Linux allows far more. */
export const GREP_BATCH_BYTES = process.platform === "win32" ? 24_000 : 512_000;
export const GREP_HASH_BYTES = 256 * 1_048_576;

export type TruncatedReason = "max_matches" | "bytes" | "timeout";

export interface GrepMatch {
  file: string;
  collection: string;
  path: string;
  docid: string;
  line: number;
  text: string;
  before: string[];
  after: string[];
  /** The file differs from what the index holds, or was not checked, so `get` at `line` may not show `text` yet. */
  stale: boolean;
}

export interface GrepResult {
  matches: GrepMatch[];
  documentsSearched: number;
  documentsMatched: number;
  documentsSkipped: number;
  truncated: boolean;
  truncatedReason: TruncatedReason | null;
  tookMs: number;
}

interface Progress {
  searched: number;
  skipped: number;
  sizes: Map<string, number>;
}

export async function runGrep(rg: Ripgrep, targets: readonly GrepTarget[], query: GrepQuery, limits: GrepLimits, gone: AbortSignal): Promise<GrepResult> {
  const started = Date.now();
  const run = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    run.abort();
  }, limits.deadlineMs);
  const leave = (): void => run.abort();
  gone.addEventListener("abort", leave, { once: true });
  const collector = new OutputCollector({ maxMatches: query.maxMatches, maxBytes: limits.maxResponseBytes, context: searchFor(query, limits).context });
  const progress: Progress = { searched: 0, skipped: 0, sizes: new Map() };
  try {
    for (const batch of batches(targets, limits.batchPaths, limits.batchBytes)) {
      if (collector.stopReason !== null || run.signal.aborted) break;
      await searchBatch(rg, batch, searchFor(query, limits), collector, progress, run.signal);
    }
  } finally {
    clearTimeout(timer);
    gone.removeEventListener("abort", leave);
  }
  const reason = collector.stopReason ?? (timedOut ? "timeout" : null);
  const matches = await resolveMatches(collector.matches, targets, progress.sizes, limits.hashBytes);
  return {
    matches,
    documentsSearched: progress.searched,
    documentsMatched: new Set(matches.map((m) => m.file)).size,
    documentsSkipped: progress.skipped,
    truncated: reason !== null,
    truncatedReason: reason,
    tookMs: Date.now() - started,
  };
}

function searchFor(query: GrepQuery, limits: GrepLimits): RgSearch {
  return {
    pattern: query.pattern,
    fixed: query.fixed,
    ignoreCase: query.ignoreCase,
    word: query.word,
    context: query.filesOnly ? 0 : query.context,
    maxPerDocument: query.filesOnly ? 1 : query.maxPerDocument,
    maxFileBytes: limits.maxFileBytes,
  };
}

/** Consecutive runs of targets, each within both limits, in order. */
export function batches(targets: readonly GrepTarget[], maxPaths: number, maxBytes: number): GrepTarget[][] {
  const out: GrepTarget[][] = [];
  let current: GrepTarget[] = [];
  let bytes = 0;
  for (const target of targets) {
    const size = Buffer.byteLength(target.diskPath, "utf8") + 1;
    if (current.length > 0 && (current.length >= maxPaths || bytes + size > maxBytes)) {
      out.push(current);
      current = [];
      bytes = 0;
    }
    current.push(target);
    bytes += size;
  }
  if (current.length > 0) out.push(current);
  return out;
}

async function searchBatch(rg: Ripgrep, batch: readonly GrepTarget[], search: RgSearch, collector: OutputCollector, progress: Progress, signal: AbortSignal): Promise<void> {
  const kept = await withinSize(batch, search.maxFileBytes, progress);
  if (kept.length === 0 || signal.aborted) return;
  progress.searched += kept.length;
  collector.reset();
  const outcome = await rg.run(rgArgs(search, kept.map((t) => t.diskPath)), (chunk) => collector.push(chunk), signal);
  if (!outcome.stopped) collector.finish();
  const problem = outcome.exitCode === 2 ? patternProblem(outcome.stderr) : null;
  if (problem) throw new HttpError(400, problem.code, problem.message);
  if (outcome.exitCode === null && !outcome.stopped) throw new HttpError(500, "grep_failed", "rg did not finish. See the sidecar's logs.");
}

/** Files gone since the index listed them are left out; files over the limit are counted. */
async function withinSize(batch: readonly GrepTarget[], maxFileBytes: number, progress: Progress): Promise<GrepTarget[]> {
  const sizes = await Promise.all(batch.map((t) => stat(t.diskPath).then((s) => (s.isFile() ? s.size : null), () => null)));
  const kept: GrepTarget[] = [];
  batch.forEach((target, i) => {
    const size = sizes[i];
    if (size === null || size === undefined) return;
    if (size > maxFileBytes) {
      progress.skipped++;
      return;
    }
    progress.sizes.set(target.diskPath, size);
    kept.push(target);
  });
  return kept;
}

/**
 * `get` reads the index, not the file. Between a write and the scan that follows it they
 * differ, and a line number from the file may not match. Each matched file is hashed once
 * and compared with the index, as QMD hashes the whole file.
 */
async function resolveMatches(raw: readonly RawMatch[], targets: readonly GrepTarget[], sizes: ReadonlyMap<string, number>, hashBytes: number): Promise<GrepMatch[]> {
  const byPath = new Map(targets.map((t) => [t.diskPath, t]));
  const fresh = await freshFiles(new Set(raw.map((m) => m.path)), byPath, sizes, hashBytes);
  const matches: GrepMatch[] = [];
  for (const m of raw) {
    const target = byPath.get(m.path);
    if (!target) continue;
    const { ref } = target;
    matches.push({ file: target.file, collection: ref.collection, path: ref.path, docid: ref.hash.slice(0, 6), line: m.line, text: m.text, before: m.before, after: m.after, stale: !fresh.has(m.path) });
  }
  return matches;
}

async function freshFiles(paths: ReadonlySet<string>, byPath: ReadonlyMap<string, GrepTarget>, sizes: ReadonlyMap<string, number>, hashBytes: number): Promise<Set<string>> {
  const fresh = new Set<string>();
  let budget = hashBytes;
  for (const diskPath of paths) {
    const target = byPath.get(diskPath);
    const size = sizes.get(diskPath) ?? Number.POSITIVE_INFINITY;
    if (!target || size > budget) continue;
    budget -= size;
    if ((await sha256File(diskPath)) === target.ref.hash) fresh.add(diskPath);
  }
  return fresh;
}

/** The file's SHA-256, as QMD hashes it, or null when it cannot be read. */
export async function sha256File(file: string): Promise<string | null> {
  const hash = createHash("sha256");
  try {
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  } catch {
    return null;
  }
  return hash.digest("hex");
}
