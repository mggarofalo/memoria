/**
 * Grades pooled results with an LLM judge through the `claude` CLI, so the passages go
 * only to the provider that already reads these transcripts.
 *
 *   node bench/quality/judge-cli.ts --queries queries.jsonl --runs-dir runs/ --judgments judgments.jsonl \
 *     [--judge primary|second] [--model opus] [--split dev] [--batch 15] [--parallel 4] [--sample 100]
 *
 * The primary judge grades every pooled document; judgments are appended as they come in
 * and a rerun skips what is already graded. `--judge second` grades a sample of the
 * primary judge's judgments, spread over grades, with a different prompt, so agreement
 * can be measured. Every file named here holds private text: keep them outside the repository.
 */
import { parseArgs } from "node:util";
import { claudeCall } from "./claude-call.ts";
import { seededRandom } from "./gate.ts";
import { appendJsonl, readJsonl, readQueries, readRunsDir } from "./io.ts";
import { PRIMARY_JUDGE, SECOND_JUDGE } from "./judge.ts";
import { inParallel, judgeQuery, stratifiedSample, unjudged } from "./judging.ts";
import { buildPools, type PoolEntry } from "./pool.ts";
import type { Judgment } from "./types.ts";

function sampled(pools: Map<string, PoolEntry[]>, judgments: Judgment[], size: number, seed: number): Map<string, PoolEntry[]> {
  const pick = stratifiedSample(judgments.filter((j) => j.judge === PRIMARY_JUDGE.name), size, seededRandom(seed));
  const wanted = new Set(pick.map((j) => `${j.queryId}\u0000${j.doc}`));
  return new Map([...pools].map(([id, entries]) => [id, entries.filter((e) => wanted.has(`${id}\u0000${e.doc}`))]));
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      queries: { type: "string" },
      "runs-dir": { type: "string" },
      judgments: { type: "string" },
      judge: { type: "string", default: "primary" },
      model: { type: "string", default: "opus" },
      split: { type: "string" },
      depth: { type: "string", default: "20" },
      batch: { type: "string", default: "15" },
      parallel: { type: "string", default: "4" },
      sample: { type: "string", default: "100" },
      seed: { type: "string", default: "1" },
    },
  });
  if (!values.queries || !values["runs-dir"] || !values.judgments) {
    console.error("--queries, --runs-dir and --judgments are required");
    return 2;
  }
  const style = values.judge === "second" ? SECOND_JUDGE : PRIMARY_JUDGE;
  const queries = readQueries(values.queries).filter((q) => !values.split || q.split === values.split);
  let pools = buildPools(queries, readRunsDir(values["runs-dir"]), Number(values.depth));
  const existing = readJsonl<Judgment>(values.judgments);
  if (style === SECOND_JUDGE) pools = sampled(pools, existing, Number(values.sample), Number(values.seed));

  const call = claudeCall(values.model!);
  const work = queries.map((q) => ({ query: q, entries: unjudged(pools.get(q.id) ?? [], existing, style.name) })).filter((w) => w.entries.length > 0);
  const total = work.reduce((n, w) => n + w.entries.length, 0);
  console.error(`${work.length} queries, ${total} documents to judge with ${style.name} (${values.model})`);
  let judged = 0;
  let failedBatches = 0;
  await inParallel(work, Number(values.parallel), async ({ query, entries }) => {
    failedBatches += await judgeQuery(query, entries, {
      style,
      call,
      batchSize: Number(values.batch),
      onJudged: (js) => {
        for (const j of js) appendJsonl(values.judgments!, j);
        judged += js.length;
        console.error(`judged ${judged}/${total}`);
      },
      onError: (id, message) => console.error(`${id}: gave up on a batch: ${message}`),
    });
  });
  console.error(`done: ${judged} judged, ${failedBatches} batches failed`);
  return failedBatches > 0 ? 1 : 0;
}

process.exit(await main());
