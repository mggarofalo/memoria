import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { FEATURES, featureRows, terms, type RankCandidate } from "../src/ranker/features.ts";
import { installLearnedRanker, type RankingStore } from "../src/ranker/learned.ts";
import { bundledModel, checkModel, ensembleValue, rankShares, scoreRows, treeValue, type RankerModel, type Tree } from "../src/ranker/model.ts";

interface FixtureCandidate {
  doc: string;
  title: string;
  rrfRank: number;
  body: string;
  bestChunk: string;
  bestChunkPos: number;
  chunks: { pos: number; sim: number }[];
  explain: { rrf: { totalScore: number; topRankBonus: number; contributions: { source: string; rank: number; backendScore: number }[] } };
}

/** Synthetic candidates and the feature rows the training code computed for them. */
const fixture = JSON.parse(readFileSync(new URL("./fixtures/ranker-features.json", import.meta.url), "utf8")) as {
  features: string[];
  cases: { query: string; intent: string | null; cands: FixtureCandidate[]; rows: number[][] }[];
};

function candidate(c: FixtureCandidate): RankCandidate {
  const fts = c.explain.rrf.contributions.find((x) => x.source === "fts");
  const vec = c.explain.rrf.contributions.find((x) => x.source === "vec");
  return {
    displayPath: c.doc,
    title: c.title,
    body: c.body,
    bestChunk: c.bestChunk,
    bestChunkPos: c.bestChunkPos,
    rrfRank: c.rrfRank,
    rrfTotal: c.explain.rrf.totalScore,
    topBonus: c.explain.rrf.topRankBonus,
    ...(fts ? { fts: { rank: fts.rank, score: fts.backendScore } } : {}),
    ...(vec ? { vec: { rank: vec.rank, score: vec.backendScore } } : {}),
    chunks: c.chunks,
  };
}

test("the features are the training code's, column for column", () => {
  assert.deepEqual([...FEATURES], fixture.features);
  for (const c of fixture.cases) {
    const rows = featureRows(c.query, c.intent ?? undefined, c.cands.map(candidate));
    assert.equal(rows.length, c.rows.length);
    rows.forEach((row, i) =>
      row.forEach((v, j) => assert.ok(Math.abs(v - c.rows[i]![j]!) < 1e-9, `${c.query} candidate ${i} ${FEATURES[j]}: ${v} vs ${c.rows[i]![j]}`)),
    );
  }
  assert.deepEqual(featureRows("q", undefined, []), []);
});

test("query words are distinct, lowercase, longer than two characters and not stop words", () => {
  assert.deepEqual(terms("How does the API key rotate? Rotate keys, API!"), ["api", "key", "rotate", "keys"]);
});

const stump = (threshold: number, low: number, high: number): Tree => ({ f: [0], t: [threshold], l: [~0], r: [~1], v: [low, high] });

test("a tree goes left when the feature is at most the threshold", () => {
  const tree: Tree = { f: [0, 1], t: [0.5, 2], l: [1, ~1], r: [~0, ~2], v: [10, 20, 30] };
  assert.equal(treeValue(tree, [0.9, 0]), 10);
  assert.equal(treeValue(tree, [0.5, 2]), 20);
  assert.equal(treeValue(tree, [0.1, 3]), 30);
  assert.equal(treeValue({ f: [], t: [], l: [], r: [], v: [7] }, [1]), 7);
  assert.equal(ensembleValue([[stump(0, 1, 2), stump(0, 1, 2)], [stump(0, 3, 4)]], [1]), (4 + 4) / 2);
});

test("rank shares run from 0 to 1, ties in position order", () => {
  assert.deepEqual(rankShares([3, 1, 2]), [1, 0, 0.5]);
  assert.deepEqual(rankShares([1, 1]), [0, 1]);
  assert.deepEqual(rankShares([5]), [0]);
});

function toyModel(): RankerModel {
  const judged = [[{ f: [0], t: [1.5], l: [~1], r: [~0], v: [0, 1] }]];
  const distilled = [[{ f: [1], t: [0.5], l: [~0], r: [~1], v: [0, 1] }]];
  return { version: 1, features: [...FEATURES], blend: { judged: 0.6, distilled: 0.4 }, judged, distilled } as unknown as RankerModel;
}

test("scores blend each ensemble's rank shares", () => {
  const rows = [
    [1, 0],
    [2, 1],
    [3, 0],
  ].map((r) => [...r, ...new Array<number>(FEATURES.length - 2).fill(0)]);
  const scores = scoreRows(toyModel(), rows);
  // judged: row 0 high, rows 1-2 low (ties by position); distilled: row 1 high.
  assert.deepEqual(scores.map((s) => Math.round(s * 1000) / 1000), [0.6 * 1 + 0.4 * 0, 0.6 * 0 + 0.4 * 1, 0.6 * 0.5 + 0.4 * 0.5]);
});

test("the bundled model loads and a model trained on other features is refused", () => {
  const model = bundledModel();
  assert.equal(model.judged.length, 3);
  assert.equal(model.distilled.length, 3);
  assert.throws(() => checkModel({ ...model, features: ["x"] }), /other features/);
  assert.throws(() => checkModel({ ...model, version: 2 } as unknown as RankerModel), /version/);
  const rows = featureRows(fixture.cases[0]!.query, undefined, fixture.cases[0]!.cands.map(candidate));
  for (const s of scoreRows(model, rows)) assert.ok(s >= 0 && s <= 1);
});

// --- the rerank hook ---------------------------------------------------------------

interface Hit {
  filepath: string;
  displayPath: string;
  title: string;
  hash: string;
  body: string;
  score: number;
}

const hit = (i: number): Hit => ({ filepath: `qmd://c/${i}.md`, displayPath: `c/${i}.md`, title: `T${i}`, hash: `h${i}`, body: `body ${i} alpha bravo`, score: 1 - i / 10 });

function fakeStore() {
  const calls: { query: string; files: string[] }[] = [];
  const store: RankingStore = {
    searchFTS: (() => [hit(0), hit(1), hit(2)]) as RankingStore["searchFTS"],
    searchVec: async () => [hit(2), hit(3)],
    rerank: async (query, documents) => {
      calls.push({ query, files: documents.map((d) => d.file) });
      // The model likes later files better.
      return documents.map((d) => ({ file: d.file, score: Number(/(\d+)\.md/.exec(d.file)![1]) / 10 })).sort((a, b) => b.score - a.score);
    },
  };
  return { store, calls };
}

const chunkSource = (answer: "ok" | "none" = "ok") => ({
  chunkSims: async (_embedding: number[], hashes: string[]) => (answer === "none" ? undefined : hashes.map((h, i) => [{ pos: 0, sim: 0.5 + i / 100 + (h === "h3" ? 0.3 : 0) }])),
});

/** What hybridQuery does with the store: both lists, then a rerank of the fused candidates. */
async function search(store: RankingStore, embed = true): Promise<{ file: string; score: number }[]> {
  await store.searchFTS("alpha");
  await store.searchVec("alpha", "m", 20, undefined, undefined, embed ? [1, 0] : undefined);
  return store.rerank("alpha", [0, 1, 2, 3].map((i) => ({ file: `qmd://c/${i}.md`, text: `body ${i}` })));
}

test("outside a learned scope, the model reranks as before", async () => {
  const { store, calls } = fakeStore();
  const ranker = installLearnedRanker(store, chunkSource(), { shortlist: 0, model: toyModel() });
  await search(store);
  assert.equal(calls.length, 1);
  ranker.close();
});

test("with no shortlist the learned ranker answers alone, scores in [0, 1]", async () => {
  const { store, calls } = fakeStore();
  const ranker = installLearnedRanker(store, chunkSource(), { shortlist: 0 });
  const out = await ranker.run(() => search(store));
  assert.equal(calls.length, 0);
  assert.deepEqual(out.map((r) => r.file).sort(), [0, 1, 2, 3].map((i) => `qmd://c/${i}.md`));
  for (const r of out) assert.ok(r.score >= 0 && r.score <= 1);
  assert.ok(out.every((r, i) => i === 0 || out[i - 1]!.score >= r.score));
});

test("with a shortlist the model orders only the learned top K, above the rest", async () => {
  const { store, calls } = fakeStore();
  const ranker = installLearnedRanker(store, chunkSource(), { shortlist: 2 });
  const out = await ranker.run(() => search(store));
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.files.length, 2);
  const top = out.slice(0, 2);
  assert.deepEqual(new Set(top.map((r) => r.file)), new Set(calls[0]!.files));
  assert.ok(top[0]!.score >= top[1]!.score && top[1]!.score >= 0.5);
  assert.ok(out.slice(2).every((r) => r.score < 0.5));
});

test("a search missing what the ranker needs falls back to the model, and says why", async () => {
  for (const [name, source, embed] of [["no index", chunkSource("none"), true], ["no embedding", chunkSource(), false]] as const) {
    const { store, calls } = fakeStore();
    const reasons: string[] = [];
    const ranker = installLearnedRanker(store, source, { shortlist: 0, onFallback: (r) => reasons.push(r) });
    await ranker.run(() => search(store, embed));
    assert.equal(calls.length, 1, name);
    assert.equal(reasons.length, 1, name);
  }
  const { store, calls } = fakeStore();
  const reasons: string[] = [];
  const ranker = installLearnedRanker(store, chunkSource(), { shortlist: 0, onFallback: (r) => reasons.push(r) });
  await ranker.run(async () => {
    await store.searchVec("alpha", "m", 20, undefined, undefined, [1, 0]);
    return store.rerank("alpha", [{ file: "qmd://c/9.md", text: "x" }]);
  });
  assert.equal(calls.length, 1);
  assert.match(reasons[0]!, /no recorded list/);
});

test("closing puts the store's own methods back", async () => {
  const { store } = fakeStore();
  const own = { fts: store.searchFTS, vec: store.searchVec, rerank: store.rerank };
  installLearnedRanker(store, chunkSource(), { shortlist: 0 }).close();
  assert.equal(store.searchFTS, own.fts);
  assert.equal(store.searchVec, own.vec);
  assert.equal(store.rerank, own.rerank);
});
