import assert from "node:assert/strict";
import { test } from "node:test";
import { activeTrace, instrumentSearch, stageTimes, timed, traced, Trace, wrapMethod, type Span } from "../src/spans.ts";

/** A clock that moves only when told, so durations are exact. */
function clock(start = 1000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

test("outside a trace, timed and wrapped calls run straight through and record nothing", async () => {
  assert.equal(activeTrace(), undefined);
  assert.equal(timed("fts", () => 7), 7);
  const target = { calls: 0, run(x: number) { this.calls++; return x * 2; } };
  wrapMethod(target as never, "run", "fts");
  assert.equal(target.run(4), 8);
  assert.equal(target.calls, 1, "the original runs bound to its object");
});

test("traced returns the value and a trace that spans the work", async () => {
  const c = clock();
  const { value, trace } = await traced(async () => {
    c.advance(25);
    return "done";
  }, c.now);
  assert.equal(value, "done");
  assert.equal(trace.origin, 1000);
  assert.equal(trace.end, 25);
});

test("traced still closes the trace when the work throws", async () => {
  await assert.rejects(traced(async () => {
    throw new Error("boom");
  }), /boom/);
});

test("timed records synchronous work and lets observe count its result", async () => {
  const c = clock();
  const { trace } = await traced(async () => {
    timed("fts", () => {
      c.advance(5);
      return [1, 2, 3];
    }, (rows, t) => t.count("rows", rows.length), c.now);
  }, c.now);
  assert.deepEqual(trace.spans, [{ stage: "fts", start: 0, end: 5 }]);
  assert.deepEqual(trace.counters, { rows: 3 });
});

test("timed records a promise until it settles, rejected or not", async () => {
  const c = clock();
  const { trace } = await traced(async () => {
    await timed("embed", async () => {
      c.advance(10);
      return 1;
    }, undefined, c.now);
    await assert.rejects(timed("rerank", async () => {
      c.advance(3);
      throw new Error("worker down");
    }, undefined, c.now), /worker down/);
  }, c.now);
  assert.deepEqual(trace.spans, [
    { stage: "embed", start: 0, end: 10 },
    { stage: "rerank", start: 10, end: 13 },
  ]);
});

test("searches running together keep their own traces", async () => {
  const slow = traced(async () => {
    await new Promise((r) => setTimeout(r, 15));
    timed("fts", () => 1);
  });
  const fast = traced(async () => {
    timed("vector", () => 1);
    timed("vector", () => 1);
  });
  const [a, b] = await Promise.all([slow, fast]);
  assert.deepEqual(a.trace.spans.map((s) => s.stage), ["fts"]);
  assert.deepEqual(b.trace.spans.map((s) => s.stage), ["vector", "vector"]);
});

test("instrumentSearch times each call hybridQuery makes, and counts what retrieval and rerank handled", async () => {
  const store = {
    searchFTS: (_q: string) => [{ body: "abc" }, { body: "de" }, {}],
    searchVec: async () => [{ body: "xyz1" }],
    rerank: async (_q: string, docs: Array<{ text: string }>) => docs.map((_, i) => ({ i })),
    getContextForFile: (f: string) => `ctx:${f}`,
  };
  const llm = { embedBatch: async (texts: string[]) => texts.map(() => [0]), rerank: async () => ({ results: [] }) };
  instrumentSearch(store as never, llm as never);
  const { value, trace } = await traced(async () => {
    store.searchFTS("q");
    await store.searchVec();
    await llm.embedBatch(["q"]);
    await llm.rerank();
    const scored = await store.rerank("q", [{ text: "aaaa" }, { text: "bb" }]);
    return [scored.length, store.getContextForFile("f")];
  });
  assert.deepEqual(value, [2, "ctx:f"]);
  assert.deepEqual(trace.spans.map((s) => s.stage), ["fts", "vector", "embed", "rerankModel", "rerank", "context"]);
  assert.deepEqual(trace.counters, { ftsRows: 3, ftsBodyChars: 5, vecRows: 1, vecBodyChars: 4, rerankDocs: 2, rerankChars: 6 });
});

test("instrumentSearch without an LLM wraps only the store, and a rerank outside a trace counts nothing", async () => {
  const store = { searchFTS: () => [], searchVec: async () => [], rerank: async () => [], getContextForFile: () => null };
  instrumentSearch(store as never, undefined);
  assert.deepEqual(await store.rerank(), []);
  const { trace } = await traced(async () => {
    await store.searchVec();
  });
  assert.deepEqual(trace.counters, { vecRows: 0, vecBodyChars: 0 });
});

const span = (stage: Span["stage"], start: number, end: number): Span => ({ stage, start, end });

test("stageTimes sums each stage, finds the fusion-and-chunking gap, and leaves the rest as other", () => {
  const spans = [
    span("fts", 0, 10),
    span("embed", 10, 20),
    span("vector", 20, 120),
    span("rerankModel", 135, 900),
    span("rerank", 130, 905),
    span("context", 905, 906),
    span("context", 906, 908),
    span("snippet", 910, 911),
  ];
  assert.deepEqual(stageTimes({ spans, end: 920 }), {
    fts: 10,
    embed: 10,
    vector: 100,
    rerank: 775,
    context: 3,
    snippet: 1,
    rerankModel: 765,
    fuseChunk: 10,
    total: 920,
    other: 11,
  });
});

test("stageTimes leaves out what it cannot know", () => {
  assert.deepEqual(stageTimes({ spans: [span("fts", 0, 4)], end: undefined }), { fts: 4 });
  assert.deepEqual(stageTimes({ spans: [span("context", 0, 1)], end: 2 }), { context: 1, total: 2, other: 1 });
  // Overlapping spans can account for more than the whole; other never goes negative.
  assert.deepEqual(stageTimes({ spans: [span("fts", 0, 5), span("vector", 0, 5), span("context", 1, 2)], end: 5 }), { fts: 5, vector: 5, context: 1, fuseChunk: 0, total: 5, other: 0 });
});

test("a Trace keeps spans relative to its origin and adds to counters", () => {
  const t = new Trace(100);
  t.record("fts", 110, 130);
  t.count("x", 2);
  t.count("x", 3);
  assert.deepEqual(t.spans, [{ stage: "fts", start: 10, end: 30 }]);
  assert.deepEqual(t.counters, { x: 5 });
});
