import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Judgment, QualityQuery, Qrels, RunRecord } from "./types.ts";

/** JSON Lines: one record per line, appended as each is made so a long run can resume. */
export function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as T);
}

export function appendJsonl(file: string, record: unknown): void {
  appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
}

export function readQueries(file: string): QualityQuery[] {
  const queries = readJsonl<QualityQuery>(file);
  const ids = new Set<string>();
  for (const q of queries) {
    if (!q.id || ids.has(q.id)) throw new Error(`Bad or repeated query id: ${String(q.id)}`);
    if (!q.query?.trim()) throw new Error(`${q.id}: no query`);
    ids.add(q.id);
  }
  return queries;
}

/** The last record wins for a (config, query) pair, so a rerun of one query replaces it. */
export function latestRuns(records: readonly RunRecord[]): RunRecord[] {
  const latest = new Map<string, RunRecord>();
  for (const r of records) latest.set(`${r.config}\u0000${r.queryId}`, r);
  return [...latest.values()];
}

/**
 * The latest successful run of every configuration in a directory of `<config>.jsonl` files.
 * The default configuration comes first, so where several surface a document, its passage
 * is the one a judge reads.
 */
export function readRunsDir(dir: string): RunRecord[] {
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  files.sort((a, b) => Number(b === "default.jsonl") - Number(a === "default.jsonl") || a.localeCompare(b));
  return latestRuns(files.flatMap((f) => readJsonl<RunRecord>(path.join(dir, f)))).filter((r) => !r.error);
}

/** Judgments from one judge as qrels; a later judgment for the same pair replaces an earlier one. */
export function qrelsFrom(judgments: readonly Judgment[], judge = "primary"): Qrels {
  const qrels: Qrels = new Map();
  for (const j of judgments) {
    if (j.judge !== judge) continue;
    const forQuery = qrels.get(j.queryId) ?? new Map<string, number>();
    forQuery.set(j.doc, j.grade);
    qrels.set(j.queryId, forQuery);
  }
  return qrels;
}
