/**
 * Scores recorded runs against the judgments and applies the relevance gate.
 *
 *   node bench/quality/score-cli.ts --queries queries.jsonl --runs-dir runs/ --judgments judgments.jsonl \
 *     [--baseline default] [--split dev|test|all] [--kind real|bench|known-item] [--style keywords|question|recall|paraphrase]
 *
 * Prints three sections, each with a metric table per configuration and split and a gate
 * row for every configuration against the baseline:
 * - judged relevance: nDCG@10 and friends from the LLM grades, gated on nDCG@10;
 * - known items: MRR@10 and recall of each known-item query's source document, gated on MRR@10;
 * - behavioural positives: the same for documents a session opened after its search.
 * Then the agreement between the two judges, and how the primary judge graded the source
 * documents, which are right answers by construction. Only aggregate numbers are
 * printed, never query or document text.
 */
import { parseArgs } from "node:util";
import { qrelsFrom, readJsonl, readQueries, readRunsDir } from "./io.ts";
import { cohenKappa } from "./kappa.ts";
import { judgeAccuracy, knownQrels } from "./known.ts";
import { compareRuns, gateTable, knownTable, scoreRun, summarizeRun, summaryTable, type GateMetric } from "./report.ts";
import type { Judgment, QualityQuery, Qrels, RunRecord, Split } from "./types.ts";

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

interface Section {
  title: string;
  queries: QualityQuery[];
  qrels: Qrels;
  metric: GateMetric;
  table: typeof summaryTable;
}

/** One block of output: the metric table per configuration and split, then the gate rows against the baseline. */
function printSection({ title, queries, qrels, metric, table }: Section, runs: RunRecord[], configs: string[], splits: ReadonlyArray<Split | "all">, baseline: string): void {
  const summaries = [];
  const gates = [];
  for (const split of splits) {
    const only = split === "all" ? undefined : split;
    const base = scoreRun(queries, runs, qrels, baseline, only);
    for (const config of configs) {
      const scores = scoreRun(queries, runs, qrels, config, only);
      if (scores.size === 0) continue;
      summaries.push({ config, split, summary: summarizeRun(scores) });
      if (config !== baseline && base.size > 0) gates.push({ baseline, candidate: config, split, gate: compareRuns(base, scores, undefined, metric) });
    }
  }
  console.log(`## ${title}\n`);
  console.log(table(summaries));
  console.log("");
  console.log(gateTable(gates, metric));
  console.log("");
}

function accuracy(queries: readonly QualityQuery[], judgments: readonly Judgment[]): string {
  const a = judgeAccuracy(queries, judgments);
  const share = a.relevantShare === null ? "–" : `${(a.relevantShare * 100).toFixed(1)}%`;
  return [
    `Known documents the primary judge graded: ${a.graded} (${a.ungraded} never pooled).`,
    `Graded relevant (≥2): ${share}. By grade 0/1/2/3: ${a.byGrade.join(" / ")}.`,
  ].join("\n");
}

function main(): number {
  const { values } = parseArgs({ options: { queries: { type: "string" }, "runs-dir": { type: "string" }, judgments: { type: "string" }, baseline: { type: "string", default: "default" }, split: { type: "string" }, kind: { type: "string" }, style: { type: "string" } } });
  if (!values.queries || !values["runs-dir"] || !values.judgments) {
    console.error("--queries, --runs-dir and --judgments are required");
    return 2;
  }
  const baseline = values.baseline!;
  const queries = readQueries(values.queries).filter((q) => (!values.kind || q.kind === values.kind) && (!values.style || q.style === values.style));
  const runs = readRunsDir(values["runs-dir"]);
  const judgments = readJsonl<Judgment>(values.judgments);
  const configs = [...new Set(runs.map((r) => r.config))].sort((a, b) => Number(b === baseline) - Number(a === baseline) || a.localeCompare(b));
  // "all" reads dev and test together: more queries, a narrower interval, but the gate is no longer held out.
  const splits: Array<Split | "all"> = values.split ? [values.split as Split | "all"] : ["dev", "test"];

  const withTarget = queries.filter((q) => q.target);
  const withPositives = queries.filter((q) => q.positives?.length);
  const sections: Section[] = [
    { title: "Judged relevance (LLM grades)", queries, qrels: qrelsFrom(judgments), metric: "ndcg10", table: summaryTable },
    { title: "Known items (source document, no judge)", queries: withTarget, qrels: knownQrels(withTarget), metric: "mrr", table: knownTable },
    { title: "Behavioural positives (documents opened after the search, no judge)", queries: withPositives, qrels: knownQrels(withPositives), metric: "mrr", table: knownTable },
  ];
  for (const section of sections) if (section.qrels.size > 0) printSection(section, runs, configs, splits, baseline);

  console.log("## Judges\n");
  console.log(agreement(judgments));
  console.log(accuracy(withTarget, judgments));
  return 0;
}

process.exit(main());
