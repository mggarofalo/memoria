import assert from "node:assert/strict";
import { test } from "node:test";
import { compareGate, modesFrom, type GateLine } from "../bench/search-gate.ts";

const line = (id: string, rerank: boolean, files: string[], degraded: string[] = []): GateLine => ({
  id,
  rerank,
  degraded,
  hits: files.map((file, i) => ({ file, score: 1 / (i + 1), bestChunkPos: 0, line: 1, snippet: `about ${file}` })),
});

test("the search gate counts the same, names the different, and sets the degraded apart", () => {
  const before = [line("a", false, ["x", "y"]), line("a", true, ["x", "y"]), line("b", false, ["x"]), line("c", false, ["x"]), line("d", false, ["x"])];
  const after = [line("a", false, ["x", "y"]), line("a", true, ["y", "x"]), line("b", false, ["x"], ["no_rerank"]), line("c", false, ["x"]), line("e", false, ["x"])];
  assert.deepEqual(compareGate(before, after), { same: 2, different: ["a/rerank"], degraded: ["b/norerank"], missing: ["e/norerank", "d/norerank"] });
});

test("a snippet or score that moves is a difference, though the files stay", () => {
  const moved = line("a", false, ["x"]);
  moved.hits[0]!.snippet = "elsewhere";
  assert.deepEqual(compareGate([line("a", false, ["x"])], [moved]).different, ["a/norerank"]);
  const rescored = line("a", false, ["x"]);
  rescored.hits[0]!.score = 0.5;
  assert.deepEqual(compareGate([line("a", false, ["x"])], [rescored]).different, ["a/norerank"]);
});

test("the gate's modes are rerank and norerank, and nothing else passes for either", () => {
  assert.deepEqual(modesFrom("norerank, rerank"), [false, true]);
  assert.throws(() => modesFrom("norerank,reranked"), /got "reranked"/);
});
