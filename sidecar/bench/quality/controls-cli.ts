/**
 * Measures the judge's false-positive rate with controls it grades blind.
 *
 *   node bench/quality/controls-cli.ts --queries queries.jsonl --runs-dir runs/ --random-docs random.jsonl \
 *     --out controls.jsonl [--count 100] [--fillers 9] [--model opus] [--parallel 4] [--seed 7]
 *
 * `--random-docs` holds one `{"doc", "title", "chunk"}` per line: passages from random
 * documents of the index, drawn outside this script. `--count` controls of each kind are
 * hidden among `--fillers` real pooled results of their query and graded with the primary
 * prompt. Every control grade, and every real result's second grade, goes to `--out`; the
 * summary printed at the end holds only aggregate numbers. All files here are private.
 */
import { parseArgs } from "node:util";
import { claudeCall } from "./claude-call.ts";
import { controlBatch, pickControls, summarizeControls, type ControlGrade } from "./controls.ts";
import { seededRandom } from "./gate.ts";
import { appendJsonl, readJsonl, readQueries, readRunsDir } from "./io.ts";
import { buildJudgePrompt, parseGrades, PRIMARY_JUDGE } from "./judge.ts";
import { inParallel } from "./judging.ts";
import { buildPools, type PoolEntry } from "./pool.ts";
import type { Judgment } from "./types.ts";

interface ControlRecord extends ControlGrade {
  /** "control" for the planted document, "retest" for a real result graded again. */
  role: "control" | "retest";
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      queries: { type: "string" },
      "runs-dir": { type: "string" },
      "random-docs": { type: "string" },
      judgments: { type: "string" },
      out: { type: "string" },
      count: { type: "string", default: "100" },
      fillers: { type: "string", default: "9" },
      model: { type: "string", default: "opus" },
      parallel: { type: "string", default: "4" },
      seed: { type: "string", default: "7" },
    },
  });
  if (!values.queries || !values["runs-dir"] || !values["random-docs"] || !values.out) {
    console.error("--queries, --runs-dir, --random-docs and --out are required");
    return 2;
  }
  const random = seededRandom(Number(values.seed));
  const queries = readQueries(values.queries);
  const byId = new Map(queries.map((q) => [q.id, q]));
  const pools = buildPools(queries, readRunsDir(values["runs-dir"]));
  const randomDocs = readJsonl<Omit<PoolEntry, "queryId" | "seenBy">>(values["random-docs"]).map((d) => ({ ...d, queryId: "", seenBy: {} }));
  const controls = pickControls(queries, pools, randomDocs, Number(values.count), random);
  const batches = controls.map((c) => controlBatch(c, pools.get(c.queryId)!, Number(values.fillers), random));
  const done = new Set(readJsonl<ControlRecord>(values.out).filter((r) => r.role === "control").map((r) => `${r.queryId}\u0000${r.kind}`));
  const call = claudeCall(values.model!);
  let failed = 0;
  await inParallel(batches.filter((b) => !done.has(`${b.control.queryId}\u0000${b.control.kind}`)), Number(values.parallel), async (batch) => {
    const query = byId.get(batch.control.queryId)!;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const grades = parseGrades(await call(buildJudgePrompt(query, batch.entries, PRIMARY_JUDGE)), batch.entries.length);
        batch.entries.forEach((e, i) => appendJsonl(values.out!, { queryId: query.id, kind: batch.control.kind, doc: e.doc, grade: grades[i]!, role: i === batch.at ? "control" : "retest" } satisfies ControlRecord));
        return;
      } catch (err) {
        if (attempt === 2) {
          failed++;
          console.error(`${query.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  });

  const records = readJsonl<ControlRecord>(values.out);
  const grades = records.filter((r) => r.role === "control");
  for (const kind of [undefined, "random", "other-query"] as const) {
    const s = summarizeControls(grades, kind);
    console.log(`${kind ?? "all"}: ${s.controls} controls, false-positive rate (graded ≥2) ${s.falsePositiveRate === null ? "–" : `${(s.falsePositiveRate * 100).toFixed(1)}%`}, by grade 0/1/2/3: ${s.byGrade.join(" / ")}`);
  }
  if (values.judgments) {
    const first = new Map(readJsonl<Judgment>(values.judgments).filter((j) => j.judge === PRIMARY_JUDGE.name).map((j) => [`${j.queryId}\u0000${j.doc}`, j.grade]));
    const pairs = records.filter((r) => r.role === "retest" && first.has(`${r.queryId}\u0000${r.doc}`));
    const same = pairs.filter((r) => first.get(`${r.queryId}\u0000${r.doc}`) === r.grade).length;
    const sameSide = pairs.filter((r) => first.get(`${r.queryId}\u0000${r.doc}`)! >= 2 === r.grade >= 2).length;
    console.log(`retest: ${pairs.length} real results graded twice; same grade ${((same / pairs.length) * 100).toFixed(1)}%, same side of relevant ${((sameSide / pairs.length) * 100).toFixed(1)}%`);
  }
  console.log(`${failed} batches failed`);
  return failed > 0 ? 1 : 0;
}

process.exit(await main());
