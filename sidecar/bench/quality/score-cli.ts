/**
 * Scores recorded runs against the judgments and applies the relevance gate.
 *
 *   node bench/quality/score-cli.ts --queries queries.jsonl --runs-dir runs/ --judgments judgments.jsonl \
 *     [--baseline default] [--split dev|test] [--kind real|bench|known-item]
 *
 * Prints a Markdown table of nDCG@10, MRR@10, Recall@10 and Recall@40 per configuration
 * and split, a gate row for every configuration against the baseline, and the agreement
 * between the two judges where both graded the same pair. Only aggregate numbers are
 * printed, never query or document text.
 */
import { readdirSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { latestRuns, qrelsFrom, readJsonl, readQueries } from "./io.ts";
import { cohenKappa } from "./kappa.ts";
import { compareRuns, gateTable, scoreRun, summarizeRun, summaryTable } from "./report.ts";
import type { Judgment, RunRecord, Split } from "./types.ts";

function agreement(judgments: readonly Judgment[]): string {
  const second = new Map(judgments.filter((j) => j.judge === "second").map((j) => [`${j.queryId}\u0000${j.doc}`, j.grade]));
  const pairs = judgments.filter((j) => j.judge === "primary" && second.has(`${j.queryId}\u0000${j.doc}`));
  if (pairs.length === 0) return "No pairs graded by both judges.";
  const a = pairs.map((j) => j.grade);
  const b = pairs.map((j) => second.get(`${j.queryId}\u0000${j.doc}`)!);
  const binary = (g: number) => (g >= 2 ? 1 : 0);
  const fmt = (k: number | null) => (k === null ? "–" : k.toFixed(3));
  const exact = a.filter((g, i) => g === b[i]).length / a.length;
  return [
    `Pairs graded by both judges: ${pairs.length}; exact agreement ${(exact * 100).toFixed(1)}%.`,
    `Cohen's kappa (0–3, unweighted): ${fmt(cohenKappa(a, b, 4))}; linear-weighted: ${fmt(cohenKappa(a, b, 4, "linear"))}; quadratic-weighted: ${fmt(cohenKappa(a, b, 4, "quadratic"))}.`,
    `Cohen's kappa on relevant (≥2) versus not: ${fmt(cohenKappa(a.map(binary), b.map(binary), 2))}.`,
  ].join("\n");
}

function main(): number {
  const { values } = parseArgs({ options: { queries: { type: "string" }, "runs-dir": { type: "string" }, judgments: { type: "string" }, baseline: { type: "string", default: "default" }, split: { type: "string" }, kind: { type: "string" } } });
  if (!values.queries || !values["runs-dir"] || !values.judgments) {
    console.error("--queries, --runs-dir and --judgments are required");
    return 2;
  }
  const queries = readQueries(values.queries).filter((q) => !values.kind || q.kind === values.kind);
  const dir = values["runs-dir"];
  const runs = latestRuns(readdirSync(dir).filter((f) => f.endsWith(".jsonl")).flatMap((f) => readJsonl<RunRecord>(path.join(dir, f))));
  const judgments = readJsonl<Judgment>(values.judgments);
  const qrels = qrelsFrom(judgments);
  const configs = [...new Set(runs.map((r) => r.config))].sort((a, b) => Number(b === values.baseline) - Number(a === values.baseline) || a.localeCompare(b));
  const splits: Split[] = values.split ? [values.split as Split] : ["dev", "test"];

  const summaries = [];
  const gates = [];
  for (const split of splits) {
    const base = scoreRun(queries, runs, qrels, values.baseline!, split);
    for (const config of configs) {
      const scores = scoreRun(queries, runs, qrels, config, split);
      summaries.push({ config, split, summary: summarizeRun(scores) });
      if (config !== values.baseline && scores.size > 0 && base.size > 0) gates.push({ baseline: values.baseline!, candidate: config, split, gate: compareRuns(base, scores) });
    }
  }
  console.log(summaryTable(summaries));
  console.log("");
  console.log(gateTable(gates));
  console.log("");
  console.log(agreement(judgments));
  return 0;
}

process.exit(main());
