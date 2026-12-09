import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseCandidates, cleanPassage, RERANK_DEPTH, RERANK_HEAD } from "../src/passage.ts";
import { installRerankInput, type RerankingStore } from "../src/rerank-input.ts";

/**
 * What the reranker is asked to score. The pure choices first, then the wrap through the
 * installed SDK's own `hybridQuery`, with only the store under it scripted, as in
 * rerank-blend.test.ts.
 */

const file = (i: number): string => `qmd://c/doc${i}.md`;
const candidates = (n: number) => Array.from({ length: n }, (_, i) => ({ file: file(i + 1), text: `text ${i + 1}` }));

test("the first RERANK_HEAD candidates are always scored, deeper ones only when vector search found them", () => {
  assert.equal(RERANK_HEAD, 15);
  assert.equal(RERANK_DEPTH, 30);
  const vector = new Set([file(3), file(16), file(20), file(30), file(31), file(40)]);
  const chosen = chooseCandidates(candidates(40), vector, false).map((c) => c.file);
  const expected = [...Array.from({ length: 15 }, (_, i) => file(i + 1)), file(16), file(20), file(30)];
  assert.deepEqual(chosen, expected);
});

test("fewer candidates than the head are all scored, and a caller's own limit scores every one", () => {
  assert.equal(chooseCandidates(candidates(9), new Set(), false).length, 9);
  assert.equal(chooseCandidates(candidates(40), new Set(), true).length, 40);
  assert.equal(chooseCandidates([], new Set(), false).length, 0);
});

test("cleaning replaces ids, hashes and opaque strings, and squeezes rules and blanks", () => {
  const text = [
    "session 82760cd2-0735-4175-b73d-92e4b01f51cc ran toolu_01Xu4KfgJa4JsE3ZbBqDa9FH and call_abcdef1234",
    "commit 1ef7c2a9d48e77e0b1c2d3e4f5a6b7c8 then sha256:" + "Ab9_".repeat(12),
    "|------|=====|",
    "a    b\t\tc",
    "",
    "",
    "",
    "end",
  ].join("\n");
  assert.equal(cleanPassage(text), ["session <id> ran <id> and <id>", "commit <hex> then sha256:<blob>", "|---|===|", "a b c", "", "end"].join("\n"));
});

test("cleaning leaves ordinary prose, code and short ids alone", () => {
  const text = "The fix in store.ts adds `await store.searchFTS(q, 20)`; see PR #201 and commit d12d271.\n\n- one\n- two";
  assert.equal(cleanPassage(text), text);
});

// --- through the SDK ------------------------------------------------------------------------------

interface Hit {
  file: string;
  score: number;
}

const sdkUrl = new URL("./store.js", import.meta.resolve("@tobilu/qmd")).href;
const sdk = (await import(sdkUrl)) as {
  hybridQuery(store: unknown, query: string, options: { limit: number; minScore?: number; candidateLimit?: number }): Promise<Hit[]>;
};

interface Scripted extends RerankingStore {
  sent: Array<{ file: string; text: string }[]>;
}

/**
 * Keyword search finds docs 1..`fts`; vector search finds the files in `vector`, after them in
 * fused order. The reranker scores each document by its number, so its order is the reverse
 * of the fused one and the scores show which documents it saw.
 */
function scriptedStore(fts: number, vector: number[]): Scripted {
  const row = (i: number, score: number) => ({ filepath: file(i), displayPath: `c/doc${i}.md`, title: "", body: `body ${i} 82760cd2-0735-4175-b73d-92e4b01f51cc`, score, docid: `d${i}` });
  const sent: Scripted["sent"] = [];
  return {
    sent,
    db: { prepare: () => ({ get: () => ({ name: "vectors_vec" }) }) },
    llm: { embedModelName: "e", embedBatch: async (texts: string[]) => texts.map(() => ({ embedding: [1] })) },
    searchFTS: async () => Array.from({ length: fts }, (_, i) => row(i + 1, 0.1)),
    searchVec: async () => vector.map((i) => row(i, 0.5)),
    expandQuery: async () => [],
    rerank: async (_query: string, documents: Array<{ file: string; text: string }>) => {
      sent.push(documents);
      return documents.map((d) => ({ file: d.file, score: Number(/doc(\d+)/.exec(d.file)![1]) / 100 }));
    },
    getContextForFile: () => undefined,
    invalidateExpansionCache: () => {},
  } as unknown as Scripted;
}

const numbers = (files: Array<{ file: string }>): number[] => files.map((f) => Number(/doc(\d+)/.exec(f.file)![1]));

test("a search scores the chosen candidates on cleaned text and puts the rest after them, in fused order", async () => {
  // Fused order interleaves the two lists: doc1, doc31, doc2, doc32, ...; 20 + 4 candidates.
  const store = scriptedStore(20, [31, 32, 33, 34]);
  const input = installRerankInput(store);
  const hits = await input.run(false, () => sdk.hybridQuery(store, "alpha", { limit: 40, minScore: 0 }));
  assert.equal(store.sent.length, 1);
  const sent = store.sent[0]!;
  assert.ok(sent.every((d) => !d.text.includes("82760cd2") && d.text.includes("<id>")), "cleaned");
  // The four vector hits are fused into the first eight places, so all of them are within the head.
  const fusedOrder = numbers(hits.filter((h) => h.score === 0));
  assert.deepEqual(numbers(sent).sort((a, b) => a - b), [...Array.from({ length: 11 }, (_, i) => i + 1), 31, 32, 33, 34]);
  assert.deepEqual(fusedOrder, Array.from({ length: 9 }, (_, i) => i + 12));
  assert.deepEqual(numbers(hits.slice(0, 15)), [34, 33, 32, 31, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
});

test("a positive minScore drops the candidates that were not scored", async () => {
  const store = scriptedStore(20, [31]);
  const input = installRerankInput(store);
  const hits = await input.run(false, () => sdk.hybridQuery(store, "alpha", { limit: 40, minScore: 0.001 }));
  assert.equal(hits.length, store.sent[0]!.length);
  assert.ok(hits.every((h) => h.score > 0));
});

test("a caller's own candidate limit scores every candidate, still cleaned", async () => {
  const store = scriptedStore(30, [31]);
  const input = installRerankInput(store);
  const hits = await input.run(true, () => sdk.hybridQuery(store, "alpha", { limit: 40, minScore: 0, candidateLimit: 40 }));
  assert.equal(store.sent[0]!.length, 31);
  assert.ok(store.sent[0]!.every((d) => d.text.includes("<id>")));
  assert.ok(hits.every((h) => h.score > 0));
});

test("outside a search's scope the reranker gets QMD's own input", async () => {
  const store = scriptedStore(30, [31]);
  installRerankInput(store);
  await sdk.hybridQuery(store, "alpha", { limit: 40, minScore: 0 });
  assert.equal(store.sent[0]!.length, 31);
  assert.ok(store.sent[0]!.every((d) => d.text.includes("82760cd2")));
});

test("searches running together keep their own vector hits", async () => {
  const a = scriptedStore(40, [41]);
  const input = installRerankInput(a);
  // Two searches on one store, interleaved: each sees only the vector hits made in its scope.
  const [first, second] = await Promise.all([
    input.run(false, () => sdk.hybridQuery(a, "alpha", { limit: 40, minScore: 0 })),
    input.run(false, () => sdk.hybridQuery(a, "beta", { limit: 40, minScore: 0 })),
  ]);
  assert.equal(first.length, 40);
  assert.equal(second.length, 40);
  for (const sent of a.sent) assert.deepEqual(numbers(sent).sort((x, y) => x - y), [...Array.from({ length: 14 }, (_, i) => i + 1), 41].sort((x, y) => x - y));
});
