import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { CONFIGS, configNamed, POOL_DEPTH } from "../bench/quality/configs.ts";
import { pairedBootstrap, pairedDeltas, relevanceGate, seededRandom } from "../bench/quality/gate.ts";
import { appendJsonl, latestRuns, qrelsFrom, readJsonl, readQueries, readRunsDir } from "../bench/quality/io.ts";
import { controlBatch, pickControls, shuffled, summarizeControls } from "../bench/quality/controls.ts";
import { batches, buildJudgePrompt, parseGrades, PRIMARY_JUDGE, SECOND_JUDGE, toJudgments } from "../bench/quality/judge.ts";
import { inParallel, judgeQuery, stratifiedSample, unjudged } from "../bench/quality/judging.ts";
import { cohenKappa } from "../bench/quality/kappa.ts";
import { gain, judgedAt, mean, ndcgAt, recallAt, reciprocalRank, scoreQuery, summarizeScores } from "../bench/quality/metrics.ts";
import { buildPools, frontmatterSession, leaks, rankedDocs, type PoolEntry } from "../bench/quality/pool.ts";
import { judgeAccuracy, knownDocs, knownQrels } from "../bench/quality/known.ts";
import { compareRuns, gateTable, knownTable, scoreRun, summarizeRun, summaryTable } from "../bench/quality/report.ts";
import { assignSplits, splitFor } from "../bench/quality/split.ts";
import type { Judgment, QualityQuery, Qrels, RunHit, RunRecord } from "../bench/quality/types.ts";
import { tempDir } from "./helpers.ts";

const close = (a: number | null | undefined, b: number, eps = 1e-9) => assert.ok(a !== null && a !== undefined && Math.abs(a - b) < eps, `${a} is not ${b}`);
const grades = (entries: Record<string, number>) => new Map(Object.entries(entries));
const hit = (doc: string, session: string | null = null): RunHit => ({ doc, title: `T ${doc}`, score: 1, chunk: `chunk of ${doc}`, session });
const run = (config: string, queryId: string, docs: string[], extra: Partial<RunRecord> = {}): RunRecord => ({ config, queryId, tookMs: 1, hits: docs.map((d) => hit(d)), ...extra });
const query = (id: string, extra: Partial<QualityQuery> = {}): QualityQuery => ({ id, kind: "known-item", query: `q ${id}`, group: id, ...extra });

// --- metrics -----------------------------------------------------------------

test("gain is exponential in the grade", () => {
  assert.deepEqual([0, 1, 2, 3].map(gain), [0, 1, 3, 7]);
});

test("nDCG@k is 1 for the ideal order, lower for worse ones, and null with nothing relevant", () => {
  const judged = grades({ a: 3, b: 2, c: 0 });
  close(ndcgAt(["a", "b", "c"], judged, 10), 1);
  // b first, then a: (3/1 + 7/log2 3) / (7/1 + 3/log2 3)
  close(ndcgAt(["b", "a"], judged, 10), (3 + 7 / Math.log2(3)) / (7 + 3 / Math.log2(3)));
  // Unjudged documents count as 0.
  close(ndcgAt(["x", "a"], judged, 10), (7 / Math.log2(3)) / (7 + 3 / Math.log2(3)));
  // Only the first k count, on both sides.
  close(ndcgAt(["c", "a"], judged, 1), 0);
  assert.equal(ndcgAt(["a"], grades({ a: 0 }), 10), null);
  assert.equal(ndcgAt([], new Map(), 10), null);
});

test("reciprocal rank finds the first document graded relevant, within k", () => {
  const judged = grades({ a: 1, b: 2, c: 3 });
  assert.equal(reciprocalRank(["a", "b", "c"], judged), 0.5);
  assert.equal(reciprocalRank(["c"], judged), 1);
  assert.equal(reciprocalRank(["a", "x"], judged), 0);
  assert.equal(reciprocalRank(["a", "b"], judged, 1), 0);
});

test("recall counts relevant documents found among those known, and is null when none are known", () => {
  const judged = grades({ a: 3, b: 2, c: 1 });
  assert.equal(recallAt(["a", "c"], judged, 10), 0.5);
  assert.equal(recallAt(["c", "a", "b"], judged, 2), 0.5);
  assert.equal(recallAt(["a", "b"], judged, 10), 1);
  assert.equal(recallAt(["a"], grades({ a: 1 }), 10), null);
});

test("judgedAt reports how much of the top k carries a judgment", () => {
  assert.equal(judgedAt(["a", "x", "b", "y"], grades({ a: 0, b: 1 }), 4), 0.5);
  assert.equal(judgedAt(["a", "x"], grades({ a: 0 }), 1), 1);
  assert.equal(judgedAt([], grades({ a: 0 }), 10), null);
});

test("scoreQuery and summarizeScores average only queries with something relevant", () => {
  const good = scoreQuery(["a"], grades({ a: 3 }));
  assert.deepEqual(good, { ndcg10: 1, mrr: 1, recall10: 1, recall40: 1, judged10: 1 });
  const none = scoreQuery(["a"], grades({ a: 0 }));
  assert.equal(none.ndcg10, null);
  const bad = scoreQuery(["x"], grades({ a: 3 }));
  const summary = summarizeScores([good, none, bad]);
  assert.equal(summary.queries, 2);
  close(summary.ndcg10, 0.5);
  close(summary.mrr, 0.5);
  close(summary.judged10, 0.5);
  assert.deepEqual(summarizeScores([]), { queries: 0, ndcg10: null, mrr: null, recall10: null, recall40: null, judged10: null });
  assert.equal(mean([null, 2, 4]), 3);
  assert.equal(mean([null]), null);
});

// --- gate --------------------------------------------------------------------

test("seededRandom repeats for one seed, differs across seeds, and stays in [0, 1)", () => {
  const a = seededRandom(7);
  const b = seededRandom(7);
  const c = seededRandom(8);
  const xs = Array.from({ length: 1000 }, () => a());
  assert.deepEqual(xs.slice(0, 5), Array.from({ length: 5 }, () => b()));
  assert.notEqual(xs[0], c());
  assert.ok(xs.every((x) => x >= 0 && x < 1));
  close(mean(xs), 0.5, 0.05);
});

test("pairedBootstrap gives the mean and an interval around it, deterministically", () => {
  const deltas = [0.1, -0.05, 0.02, 0, 0.03, -0.01, 0.04, 0.02];
  const one = pairedBootstrap(deltas, 2000, 3);
  const two = pairedBootstrap(deltas, 2000, 3);
  assert.deepEqual(one, two);
  close(one.mean, 0.01875);
  assert.ok(one.lower < one.mean && one.mean < one.upper);
  const flat = pairedBootstrap([0.2, 0.2, 0.2], 100);
  close(flat.lower, 0.2);
  close(flat.upper, 0.2);
  assert.throws(() => pairedBootstrap([]), /No paired queries/);
});

test("pairedDeltas pairs by query and skips undefined or missing ones", () => {
  const before = new Map<string, number | null>([["a", 0.5], ["b", null], ["c", 0.2], ["d", 1]]);
  const after = new Map<string, number | null>([["a", 0.7], ["b", 0.4], ["c", null]]);
  const deltas = pairedDeltas(before, after);
  assert.equal(deltas.length, 1);
  close(deltas[0], 0.2);
});

test("the gate passes an unchanged or better run and fails a real loss or a spread of regressions", () => {
  const ids = Array.from({ length: 40 }, (_, i) => `q${i}`);
  const base = new Map(ids.map((id) => [id, 0.6] as [string, number | null]));
  const same = relevanceGate(base, new Map(base));
  assert.equal(same.pass, true);
  assert.deepEqual([same.regressed, same.improved, same.queries], [0, 0, 40]);

  const worse = relevanceGate(base, new Map(ids.map((id) => [id, 0.55] as [string, number | null])));
  assert.equal(worse.pass, false);
  assert.match(worse.reasons.join(), /lower bound/);

  // Same mean, but ten clear losses against five clear wins.
  const mixed = new Map(ids.map((id, i) => [id, i < 10 ? 0.5 : i < 15 ? 0.8 : 0.6] as [string, number | null]));
  const result = relevanceGate(base, mixed, { maxLoss: 1 });
  assert.equal(result.pass, false);
  assert.deepEqual([result.regressed, result.improved], [10, 5]);
  assert.match(result.reasons.join(), /10 queries regressed/);
});

// --- kappa -------------------------------------------------------------------

test("Cohen's kappa: 1 for agreement, about 0 for chance, and weighted variants credit near misses", () => {
  assert.equal(cohenKappa([0, 1, 2, 3], [0, 1, 2, 3], 4), 1);
  // A textbook 2x2: po = 0.7, pe = 0.5, kappa = 0.4.
  const a = [1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
  const b = [1, 1, 1, 1, 0, 1, 0, 0, 0, 1];
  close(cohenKappa(a, b, 2), 0.4);
  const near = cohenKappa([0, 1, 2, 3], [1, 2, 3, 3], 4, "quadratic")!;
  const linear = cohenKappa([0, 1, 2, 3], [1, 2, 3, 3], 4, "linear")!;
  const plain = cohenKappa([0, 1, 2, 3], [1, 2, 3, 3], 4)!;
  assert.ok(near > linear && linear > plain);
  assert.equal(cohenKappa([], [], 4), null);
  assert.equal(cohenKappa([1, 1], [1, 1], 4), null);
  assert.throws(() => cohenKappa([1], [1, 2], 4), /same items/);
  assert.throws(() => cohenKappa([4], [1], 4), /outside/);
  assert.throws(() => cohenKappa([0.5], [1], 4), /outside/);
});

// --- split -------------------------------------------------------------------

test("splits are deterministic, follow the group, and land near the requested share", () => {
  assert.equal(splitFor("abc"), splitFor("abc"));
  const qs = Array.from({ length: 2000 }, (_, i) => query(`q${i}`, { group: `g${i}` }));
  const dev = assignSplits(qs).filter((q) => q.split === "dev").length;
  close(dev / 2000, 0.6, 0.04);
  const grouped = assignSplits([query("a", { group: "same" }), query("b", { group: "same" })]);
  assert.equal(grouped[0]!.split, grouped[1]!.split);
  assert.equal(splitFor("anything", 1), "dev");
  assert.equal(splitFor("anything", 0), "test");
});

// --- pooling and leakage -----------------------------------------------------

test("leaks matches by session UUID, in the session field or the path, and by exact name otherwise", () => {
  const uuid = "82760cd2-0735-4175-b73d-92e4b01f51cc";
  assert.equal(leaks(hit("c/a.md", uuid), [uuid.toUpperCase()]), true);
  assert.equal(leaks(hit(`codex/rollout-${uuid}.md`), [`rollout-2026-01-01-${uuid}`]), true);
  assert.equal(leaks(hit("c/a.md", "plain-name"), ["plain-name"]), true);
  assert.equal(leaks(hit("c/a.md", "other"), ["plain-name"]), false);
  assert.equal(leaks(hit("c/a.md", null), ["x"]), false);
  assert.equal(leaks(hit("c/a.md", "x"), undefined), false);
  assert.equal(leaks(hit("c/a.md", "x"), []), false);
});

test("rankedDocs drops leaked documents so they neither help nor hurt", () => {
  const record: RunRecord = { config: "c", queryId: "q", tookMs: 1, hits: [hit("a", "s1"), hit("b", "s2"), hit("c", null)] };
  assert.deepEqual(rankedDocs(record, { excludeSessions: ["s1"] }), ["b", "c"]);
  assert.deepEqual(rankedDocs(record, {}), ["a", "b", "c"]);
});

test("buildPools unions each run's top depth, keeps the first passage, and records who saw what", () => {
  const queries = [query("q1", { excludeSessions: ["bad"] }), query("q2")];
  const first: RunRecord = { config: "default", queryId: "q1", tookMs: 1, hits: [{ ...hit("a"), chunk: "from default" }, hit("leak", "bad"), hit("b"), hit("c")] };
  const second: RunRecord = { config: "other", queryId: "q1", tookMs: 1, hits: [{ ...hit("b"), chunk: "from other" }, { ...hit("a"), chunk: "from other" }, hit("d")] };
  const pools = buildPools(queries, [first, second, run("x", "unknown", ["z"]), run("x", "q2", ["e"])], 2);
  const q1 = pools.get("q1")!;
  assert.deepEqual(q1.map((e) => e.doc).sort(), ["a", "b"]);
  const a = q1.find((e) => e.doc === "a")!;
  assert.equal(a.chunk, "from default");
  assert.deepEqual(a.seenBy, { default: 1, other: 2 });
  assert.equal(pools.get("q2")!.length, 1);
  assert.equal(pools.has("unknown"), false);
});

test("frontmatterSession reads session_id from YAML frontmatter only", () => {
  assert.equal(frontmatterSession('---\nsession_id: "abc-1"\ndate: x\n---\n# body'), "abc-1");
  assert.equal(frontmatterSession("---\nsession_id: plain\n---\n"), "plain");
  assert.equal(frontmatterSession("---\ndate: x\n---\nsession_id: later"), null);
  assert.equal(frontmatterSession("# no frontmatter\nsession_id: x"), null);
  assert.equal(frontmatterSession("---\nsession_id: unterminated"), "unterminated");
});

// --- judging -----------------------------------------------------------------

const entry = (doc: string, chunk = `passage ${doc}`): PoolEntry => ({ queryId: "q1", doc, title: `Title ${doc}`, chunk, seenBy: { default: 1 } });

test("the judge prompt carries the query, intent, titles and clipped passages, and never configurations", () => {
  const prompt = buildJudgePrompt({ id: "q1", query: "find the thing", intent: "the reason" }, [entry("a"), entry("b", "x".repeat(50))], PRIMARY_JUDGE, 10);
  assert.match(prompt, /Query: find the thing/);
  assert.match(prompt, /What the searcher meant: the reason/);
  assert.match(prompt, /### Result 2\nTitle: Title b\nxxxxxxxxxx …/);
  assert.match(prompt, /JSON array of 2 integers/);
  assert.doesNotMatch(prompt, /default/);
  const second = buildJudgePrompt({ id: "q1", query: "plain" }, [entry("a")], SECOND_JUDGE);
  assert.doesNotMatch(second, /What the searcher meant/);
  assert.match(second, /how glad you would be/);
});

test("parseGrades accepts exactly one integer grade 0–3 per result", () => {
  assert.deepEqual(parseGrades("Sure: [0, 3, 2]", 3), [0, 3, 2]);
  assert.deepEqual(parseGrades("[\n1,\n2\n]", 2), [1, 2]);
  assert.throws(() => parseGrades("none", 1), /no array/);
  assert.throws(() => parseGrades("[1, 2]", 3), /2 grades for 3/);
  assert.throws(() => parseGrades("[4]", 1), /Bad grade/);
});

test("toJudgments and batches", () => {
  assert.deepEqual(toJudgments("q1", [entry("a"), entry("b")], [3, 0], "primary"), [
    { queryId: "q1", doc: "a", grade: 3, judge: "primary" },
    { queryId: "q1", doc: "b", grade: 0, judge: "primary" },
  ]);
  assert.deepEqual(batches([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(batches([], 3), []);
  assert.throws(() => batches([1], 0), /at least 1/);
});

test("judgeQuery batches, retries a bad answer, and reports a batch it gives up on", async () => {
  const saved: Judgment[] = [];
  const errors: string[] = [];
  let calls = 0;
  const failed = await judgeQuery(query("q1"), [entry("a"), entry("b"), entry("c")], {
    style: PRIMARY_JUDGE,
    batchSize: 2,
    attempts: 2,
    call: async (prompt) => {
      calls++;
      if (prompt.includes("Result 2")) return calls === 1 ? "garbage" : "[3, 1]";
      return "no";
    },
    onJudged: (js) => saved.push(...js),
    onError: (id, message) => errors.push(`${id}: ${message}`),
  });
  assert.equal(failed, 1);
  assert.equal(calls, 4);
  assert.deepEqual(saved.map((j) => [j.doc, j.grade]), [["a", 3], ["b", 1]]);
  assert.match(errors[0]!, /q1: The judge returned no array/);
  // A thrown error counts as a failed attempt too, and onError is optional.
  const thrown = await judgeQuery(query("q1"), [entry("a")], { style: PRIMARY_JUDGE, batchSize: 5, call: () => Promise.reject(new Error("down")), onJudged: () => {} });
  assert.equal(thrown, 1);
  const rejected = await judgeQuery(query("q1"), [entry("a")], { style: PRIMARY_JUDGE, batchSize: 5, attempts: 1, call: () => Promise.reject("text"), onJudged: () => {}, onError: (_, m) => errors.push(m) });
  assert.equal(rejected, 1);
  assert.equal(errors.at(-1), "text");
});

test("unjudged leaves out pairs this judge has graded, and only this judge's", () => {
  const done: Judgment[] = [{ queryId: "q1", doc: "a", grade: 1, judge: "primary" }, { queryId: "q1", doc: "b", grade: 1, judge: "second" }];
  assert.deepEqual(unjudged([entry("a"), entry("b")], done, "primary").map((e) => e.doc), ["b"]);
});

test("inParallel runs every item and never more than the limit at once", async () => {
  let active = 0;
  let peak = 0;
  const seen: number[] = [];
  await inParallel([1, 2, 3, 4, 5], 2, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    seen.push(n);
    active--;
  });
  assert.deepEqual(seen.sort(), [1, 2, 3, 4, 5]);
  assert.equal(peak, 2);
  await inParallel([], 3, () => Promise.reject(new Error("never called")));
});

test("stratifiedSample spreads the sample over grades and copes with a grade running short", () => {
  const js: Judgment[] = [
    ...Array.from({ length: 50 }, (_, i) => ({ queryId: `q${i}`, doc: "d", grade: 0, judge: "primary" })),
    ...Array.from({ length: 20 }, (_, i) => ({ queryId: `r${i}`, doc: "d", grade: 1, judge: "primary" })),
    ...Array.from({ length: 2 }, (_, i) => ({ queryId: `s${i}`, doc: "d", grade: 3, judge: "primary" })),
  ];
  const pick = stratifiedSample(js, 9, seededRandom(1));
  const count = (g: number) => pick.filter((j) => j.grade === g).length;
  assert.deepEqual([count(0), count(1), count(3)], [3, 3, 2]);
  assert.equal(new Set(pick.map((j) => j.queryId)).size, pick.length);
  assert.deepEqual(stratifiedSample([], 5, seededRandom(1)), []);
});

// --- io and configs ----------------------------------------------------------

test("JSON Lines round-trip, a missing file reads as empty, and queries are checked", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "x.jsonl");
  assert.deepEqual(readJsonl(file), []);
  appendJsonl(file, query("a"));
  appendJsonl(file, query("b"));
  assert.deepEqual(readQueries(file).map((q) => q.id), ["a", "b"]);
  writeFileSync(file, `${readFileSync(file, "utf8")}\n${JSON.stringify(query("a"))}\n`);
  assert.throws(() => readQueries(file), /repeated query id: a/);
  writeFileSync(file, `${JSON.stringify({ id: "c", query: " " })}\n`);
  assert.throws(() => readQueries(file), /c: no query/);
  writeFileSync(file, `${JSON.stringify({ query: "x" })}\n`);
  assert.throws(() => readQueries(file), /Bad or repeated query id/);
});

test("latestRuns keeps the last record per configuration and query; qrelsFrom keeps one judge's latest grade", () => {
  const runs = latestRuns([run("a", "q1", ["x"], { error: "degraded" }), run("a", "q1", ["y"]), run("b", "q1", ["z"])]);
  assert.equal(runs.length, 2);
  assert.deepEqual(runs.find((r) => r.config === "a")!.hits.map((h) => h.doc), ["y"]);
  const qrels = qrelsFrom([
    { queryId: "q1", doc: "a", grade: 1, judge: "primary" },
    { queryId: "q1", doc: "a", grade: 3, judge: "primary" },
    { queryId: "q1", doc: "b", grade: 2, judge: "second" },
  ]);
  assert.deepEqual([...qrels.get("q1")!], [["a", 3]]);
  assert.equal(qrelsFrom([], "second").size, 0);
});

test("each configuration asks for the pool depth, and the default one is unexpanded and reranked", () => {
  const q = query("q1", { query: "text", intent: "why" });
  const all = Object.keys(CONFIGS).map((name) => configNamed(name)(q, ["c1"]));
  assert.ok(all.every((o) => o.limit === POOL_DEPTH && o.minScore === 0 && o.collections?.[0] === "c1"));
  assert.deepEqual(configNamed("default")(q, ["c1"]), { query: "text", expand: false, intent: "why", collections: ["c1"], limit: POOL_DEPTH, minScore: 0, rerank: true });
  assert.equal(configNamed("no-rerank")(query("q2"), []).intent, undefined);
  assert.equal(configNamed("candidates-100")(q, []).candidateLimit, 100);
  assert.deepEqual(configNamed("bm25-only")(q, []).queries, [{ type: "lex", query: "text" }]);
  assert.deepEqual(configNamed("vector-only")(q, []).queries, [{ type: "vec", query: "text" }]);
  assert.throws(() => configNamed("nope"), /Unknown configuration nope/);
});

// --- report ------------------------------------------------------------------

test("scoreRun scores one configuration on one split, leaving out errors, unjudged queries and leaked documents", () => {
  const queries = [query("q1", { split: "dev", excludeSessions: ["s"] }), query("q2", { split: "dev" }), query("q3", { split: "test" }), query("q4", { split: "dev" })];
  const qrels: Qrels = new Map([
    ["q1", grades({ good: 3, leak: 3 })],
    ["q2", grades({ good: 3 })],
    ["q3", grades({ good: 3 })],
  ]);
  const runs = [
    { config: "base", queryId: "q1", tookMs: 1, hits: [hit("leak", "s"), hit("good")] },
    run("base", "q2", ["good"]),
    run("base", "q3", ["good"]),
    run("base", "q4", ["good"]),
    run("cand", "q1", ["good"], { error: "failed" }),
  ];
  const dev = scoreRun(queries, runs, qrels, "base", "dev");
  assert.deepEqual([...dev.keys()], ["q1", "q2"]);
  // The leaked document is removed from the ranking, so "good" is first; it still counts in the ideal.
  close(dev.get("q1")!.mrr, 1);
  assert.equal(scoreRun(queries, runs, qrels, "base").size, 3);
  assert.equal(scoreRun(queries, runs, qrels, "cand", "dev").size, 0);
  close(summarizeRun(dev).mrr, 1);
});

test("compareRuns gates on nDCG@10, and the tables format every row", () => {
  const scores = (v: number) => new Map(Array.from({ length: 10 }, (_, i) => [`q${i}`, scoreQuery(v === 1 ? ["a"] : ["x", "a"], grades({ a: 3 }))]));
  const gate = compareRuns(scores(1), scores(0));
  assert.equal(gate.pass, false);
  const table = gateTable([{ baseline: "default", candidate: "other", split: "dev", gate }, { baseline: "default", candidate: "same", split: "dev", gate: compareRuns(scores(1), scores(1)) }]);
  assert.match(table, /default → other \| dev \| 10 \| -0\.3691 .* \| fail \|/);
  assert.match(table, /default → same \| dev \| 10 \| \+0\.0000 .* \| pass \|/);
  const summary = summaryTable([{ config: "default", split: "dev", summary: summarizeRun(scores(1)) }, { config: "empty", split: "test", summary: summarizeScores([]) }]);
  assert.match(summary, /\| default \| dev \| 10 \| 1\.000 \| 1\.000 \| 1\.000 \| 1\.000 \| 1\.00 \|/);
  assert.match(summary, /\| empty \| test \| 0 \| – \| – \| – \| – \| – \|/);
});

test("known documents come from a target and behavioural positives, without duplicates", () => {
  assert.deepEqual(knownDocs({ target: "c/a.md", positives: ["c/a.md", "c/b.md"] }), ["c/a.md", "c/b.md"]);
  assert.deepEqual(knownDocs({}), []);
  const queries: QualityQuery[] = [
    { id: "k1", kind: "known-item", query: "a", group: "k1", target: "c/a.md" },
    { id: "r1", kind: "real", query: "b", group: "r1", positives: ["c/b.md"] },
    { id: "r2", kind: "real", query: "c", group: "r2" },
  ];
  const qrels = knownQrels(queries);
  assert.deepEqual([...qrels.keys()], ["k1", "r1"]);
  assert.equal(qrels.get("k1")!.get("c/a.md"), 3);
});

test("judgeAccuracy counts how the judge graded documents known to be right", () => {
  const queries: QualityQuery[] = [
    { id: "k1", kind: "known-item", query: "a", group: "k1", target: "c/a.md" },
    { id: "k2", kind: "known-item", query: "b", group: "k2", target: "c/b.md" },
    { id: "k3", kind: "known-item", query: "c", group: "k3", target: "c/c.md" },
  ];
  const judgments: Judgment[] = [
    { queryId: "k1", doc: "c/a.md", grade: 3, judge: "primary" },
    { queryId: "k2", doc: "c/b.md", grade: 1, judge: "primary" },
    { queryId: "k3", doc: "c/c.md", grade: 3, judge: "second" },
  ];
  assert.deepEqual(judgeAccuracy(queries, judgments), { graded: 2, ungraded: 1, byGrade: [0, 1, 0, 1], relevantShare: 0.5 });
  assert.equal(judgeAccuracy(queries, []).relevantShare, null);
});

test("known-item runs gate on MRR@10 and print a table without grades", () => {
  const queries: QualityQuery[] = Array.from({ length: 10 }, (_, i) => ({ id: `k${i}`, kind: "known-item", query: "q", group: `k${i}`, split: "test", target: "c/a.md" }));
  const hit = (doc: string): RunHit => ({ doc, title: doc, score: 1, chunk: "", session: null });
  const runs: RunRecord[] = queries.flatMap((q) => [
    { config: "base", queryId: q.id, tookMs: 1, hits: [hit("c/a.md")] },
    { config: "cand", queryId: q.id, tookMs: 1, hits: [hit("c/x.md"), hit("c/a.md")] },
  ]);
  const qrels = knownQrels(queries);
  const base = scoreRun(queries, runs, qrels, "base", "test");
  const cand = scoreRun(queries, runs, qrels, "cand", "test");
  const gate = compareRuns(base, cand, undefined, "mrr");
  assert.equal(gate.pass, false);
  close(gate.meanDelta, -0.5);
  assert.match(gate.reasons.join(), /ΔMRR@10/);
  assert.match(gateTable([{ baseline: "base", candidate: "cand", split: "test", gate }], "mrr"), /mean ΔMRR@10/);
  assert.match(knownTable([{ config: "cand", split: "test", summary: summarizeRun(cand) }]), /\| cand \| test \| 10 \| 0\.500 \| 1\.000 \| 1\.000 \|/);
});

test("readRunsDir keeps the latest successful run per pair and puts the default configuration first", async () => {
  const dir = await tempDir();
  const hit: RunHit = { doc: "c/a.md", title: "a", score: 1, chunk: "", session: null };
  appendJsonl(path.join(dir, "bm25-only.jsonl"), { config: "bm25-only", queryId: "q1", tookMs: 1, hits: [hit] });
  appendJsonl(path.join(dir, "default.jsonl"), { config: "default", queryId: "q1", tookMs: 1, hits: [hit] });
  appendJsonl(path.join(dir, "default.jsonl"), { config: "default", queryId: "q2", tookMs: 1, hits: [], error: "degraded" });
  appendJsonl(path.join(dir, "vector-only.jsonl"), { config: "vector-only", queryId: "q1", tookMs: 1, hits: [hit] });
  appendJsonl(path.join(dir, "a-first.jsonl"), { config: "a-first", queryId: "q1", tookMs: 1, hits: [hit] });
  writeFileSync(path.join(dir, "notes.txt"), "ignored");
  assert.deepEqual(readRunsDir(dir).map((r) => `${r.config}:${r.queryId}`), ["default:q1", "a-first:q1", "bm25-only:q1", "vector-only:q1"]);
});

test("shuffled is a seeded permutation that leaves its input alone", () => {
  const items = [1, 2, 3, 4, 5, 6];
  const once = shuffled(items, seededRandom(3));
  assert.deepEqual([...once].sort(), items);
  assert.deepEqual(shuffled(items, seededRandom(3)), once);
  assert.deepEqual(items, [1, 2, 3, 4, 5, 6]);
});

test("pickControls plants unrelated documents and hides each among real results", () => {
  const entry = (doc: string, queryId = ""): PoolEntry => ({ queryId, doc, title: doc, chunk: doc, seenBy: {} });
  const queries: QualityQuery[] = [
    { id: "a", kind: "real", query: "a", group: "g1", excludeSessions: ["deadbeef-0000"] },
    { id: "b", kind: "known-item", query: "b", group: "g2", target: "c/b-target.md" },
    { id: "c", kind: "real", query: "c", group: "g1" },
    { id: "d", kind: "real", query: "d", group: "g4" },
  ];
  const pools = new Map<string, PoolEntry[]>([
    ["a", [entry("c/a1.md", "a"), entry("c/a2.md", "a")]],
    ["b", [entry("c/b1.md", "b")]],
    ["c", [entry("c/c1.md", "c")]],
    ["d", []],
  ]);
  // Random documents that collide with a pool, a target or the issuing session are skipped.
  const randomDocs = [entry("c/a1.md"), entry("c/b-target.md"), entry("c/2026_deadbeef.md"), entry("c/free.md")];
  const controls = pickControls(queries, pools, randomDocs, 5, seededRandom(11));
  assert.ok(controls.length > 0);
  for (const c of controls) {
    const query = queries.find((q) => q.id === c.queryId)!;
    assert.notEqual(c.entry.doc, query.target);
    assert.ok(!pools.get(query.id)!.some((e) => e.doc === c.entry.doc));
    assert.ok(!c.entry.doc.includes("deadbeef") || query.id !== "a");
    assert.equal(c.entry.queryId, query.id);
    if (c.kind === "other-query") assert.ok(c.entry.doc !== "c/c1.md" || query.group !== "g1");
  }
  assert.ok(!controls.some((c) => c.queryId === "d"));
  assert.deepEqual(pickControls(queries, pools, [], 5, seededRandom(1)).filter((c) => c.kind === "random"), []);

  const batch = controlBatch(controls[0]!, pools.get(controls[0]!.queryId)!, 9, seededRandom(2));
  assert.equal(batch.entries[batch.at], controls[0]!.entry);
  assert.equal(batch.entries.length, pools.get(controls[0]!.queryId)!.length + 1);
});

test("summarizeControls reports the share of controls graded relevant", () => {
  const grades = [
    { queryId: "a", kind: "random" as const, doc: "x", grade: 0 },
    { queryId: "b", kind: "random" as const, doc: "y", grade: 2 },
    { queryId: "c", kind: "other-query" as const, doc: "z", grade: 1 },
  ];
  assert.deepEqual(summarizeControls(grades), { controls: 3, falsePositiveRate: 1 / 3, byGrade: [1, 1, 1, 0] });
  assert.deepEqual(summarizeControls(grades, "random"), { controls: 2, falsePositiveRate: 0.5, byGrade: [1, 0, 1, 0] });
  assert.equal(summarizeControls([]).falsePositiveRate, null);
});

test("pickControls never plants a behavioural positive, skips queries with no pool, and stops at count", () => {
  const entry = (doc: string): PoolEntry => ({ queryId: "", doc, title: doc, chunk: doc, seenBy: {} });
  const queries: QualityQuery[] = [
    { id: "p", kind: "real", query: "p", group: "gp", positives: ["c/pos.md"] },
    { id: "q", kind: "real", query: "q", group: "gq" },
    { id: "r", kind: "real", query: "r", group: "gr" },
    { id: "unpooled", kind: "real", query: "u", group: "gu" },
  ];
  const pools = new Map<string, PoolEntry[]>([["p", [entry("c/p1.md")]], ["q", [entry("c/q1.md")]], ["r", [entry("c/r1.md")]]]);
  const onlyPositive = pickControls(queries.slice(0, 1), pools, [entry("c/pos.md")], 5, seededRandom(5));
  assert.equal(onlyPositive.filter((c) => c.kind === "random").length, 0);
  const one = pickControls(queries, pools, [entry("c/free.md")], 1, seededRandom(5));
  assert.equal(one.filter((c) => c.kind === "random").length, 1);
  assert.ok(one.every((c) => c.queryId !== "unpooled"));
});
