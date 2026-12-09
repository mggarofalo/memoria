import { relevanceGate, type GateOptions, type GateResult } from "./gate.ts";
import { scoreQuery, summarizeScores, type QueryScores, type RunSummary } from "./metrics.ts";
import { rankedDocs } from "./pool.ts";
import type { QualityQuery, Qrels, RunRecord, Split } from "./types.ts";

/** Per-query scores for one configuration, over queries of one split that it answered without error. */
export function scoreRun(queries: readonly QualityQuery[], runs: readonly RunRecord[], qrels: Qrels, config: string, split?: Split): Map<string, QueryScores> {
  const byQuery = new Map(runs.filter((r) => r.config === config && !r.error).map((r) => [r.queryId, r]));
  const scores = new Map<string, QueryScores>();
  for (const query of queries) {
    if (split && query.split !== split) continue;
    const run = byQuery.get(query.id);
    const judged = qrels.get(query.id);
    if (!run || !judged) continue;
    scores.set(query.id, scoreQuery(rankedDocs(run, query), judged));
  }
  return scores;
}

export function summarizeRun(scores: ReadonlyMap<string, QueryScores>): RunSummary {
  return summarizeScores([...scores.values()]);
}

/** The per-query metrics a gate can compare, with the names the tables print. */
export const GATE_METRICS = { ndcg10: "nDCG@10", mrr: "MRR@10" } as const;
export type GateMetric = keyof typeof GATE_METRICS;

/** Gates on nDCG@10 by default; known-item runs gate on MRR@10, since they have one right answer. */
export function compareRuns(baseline: ReadonlyMap<string, QueryScores>, candidate: ReadonlyMap<string, QueryScores>, options?: GateOptions, metric: GateMetric = "ndcg10"): GateResult {
  const pick = (m: ReadonlyMap<string, QueryScores>) => new Map([...m].map(([id, s]) => [id, s[metric]]));
  return relevanceGate(pick(baseline), pick(candidate), { metric: GATE_METRICS[metric], ...options });
}

const fmt = (v: number | null, digits = 3): string => (v === null ? "–" : v.toFixed(digits));

/** Known-item runs have no grades to show, so their table drops nDCG and judged@10. */
export function knownTable(rows: ReadonlyArray<{ config: string; split: string; summary: RunSummary }>): string {
  const lines = ["| config | split | queries | MRR@10 | Recall@10 | Recall@40 |", "|---|---|---:|---:|---:|---:|"];
  for (const { config, split, summary: s } of rows) lines.push(`| ${config} | ${split} | ${s.queries} | ${fmt(s.mrr)} | ${fmt(s.recall10)} | ${fmt(s.recall40)} |`);
  return lines.join("\n");
}

export function summaryTable(rows: ReadonlyArray<{ config: string; split: string; summary: RunSummary }>): string {
  const lines = ["| config | split | queries | nDCG@10 | MRR@10 | Recall@10 | Recall@40 | judged@10 |", "|---|---|---:|---:|---:|---:|---:|---:|"];
  for (const { config, split, summary: s } of rows) {
    lines.push(`| ${config} | ${split} | ${s.queries} | ${fmt(s.ndcg10)} | ${fmt(s.mrr)} | ${fmt(s.recall10)} | ${fmt(s.recall40)} | ${fmt(s.judged10, 2)} |`);
  }
  return lines.join("\n");
}

export function gateTable(rows: ReadonlyArray<{ baseline: string; candidate: string; split: string; gate: GateResult }>, metric: GateMetric = "ndcg10"): string {
  const lines = [`| baseline → candidate | split | queries | mean Δ${GATE_METRICS[metric]} | 95% CI | regressed / improved | gate |`, "|---|---|---:|---:|---|---:|---|"];
  for (const { baseline, candidate, split, gate: g } of rows) {
    const sign = g.meanDelta >= 0 ? "+" : "";
    lines.push(`| ${baseline} → ${candidate} | ${split} | ${g.queries} | ${sign}${g.meanDelta.toFixed(4)} | [${g.lower.toFixed(4)}, ${g.upper.toFixed(4)}] | ${g.regressed} / ${g.improved} | ${g.pass ? "pass" : "fail"} |`);
  }
  return lines.join("\n");
}
