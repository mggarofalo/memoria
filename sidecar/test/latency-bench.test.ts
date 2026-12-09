import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import {
  completionTimings,
  chooseCollections,
  defaultCollections,
  markdownTable,
  parseConcurrency,
  parseModes,
  parseQueries,
  parseTapLog,
  percentile,
  runPool,
  sampleMetrics,
  summarizeGroup,
  summarizeValues,
  tapPhases,
  unionMs,
  type GroupSummary,
  type Sample,
  type TapEvent,
} from "../bench/latency-core.ts";
import { startTap } from "../bench/llama-tap.ts";

test("percentile interpolates between closest ranks and is null for nothing", () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([7], 95), 7);
  assert.equal(percentile([4, 1, 3, 2], 50), 2.5);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 95), 10.5);
  assert.equal(percentile([1, 2], 0), 1);
  assert.equal(percentile([1, 2], 100), 2);
});

test("summarizeValues gives n, p50, p95 and mean", () => {
  assert.equal(summarizeValues([]), null);
  assert.deepEqual(summarizeValues([1, 3]), { n: 2, p50: 2, p95: 2.9, mean: 2 });
});

const sample = (over: Partial<Sample>): Sample => ({ type: "sample", run: "r", sha: "s", topology: "native", mode: "cold", concurrency: 1, rep: 0, id: "q", hits: 1, stages: {}, counters: {}, ...over });

test("sampleMetrics flattens stages, tap phases, counters and load under one name each", () => {
  const tap = { tokenizeMs: 1, completionMs: 2, completionCalls: 1, tokenizeCalls: 3, promptTokens: 4, promptMsSum: 5 };
  assert.deepEqual(sampleMetrics(sample({ stages: { total: 9, fts: undefined } as never, tap, counters: { rerankDocs: 40 }, load1: 2.5 })), {
    load1: 2.5,
    total: 9,
    "tap.tokenizeMs": 1,
    "tap.completionMs": 2,
    "tap.completionCalls": 1,
    "tap.tokenizeCalls": 3,
    "tap.promptTokens": 4,
    "tap.promptMsSum": 5,
    "n.rerankDocs": 40,
  });
});

test("summarizeGroup measures only searches that succeeded, and counts the rest", () => {
  const g = summarizeGroup([sample({ stages: { total: 10 } }), sample({ stages: { total: 30, fts: 2 } }), sample({ stages: { total: 999 }, error: "degraded: no_rerank" })], 2000);
  assert.equal(g.samples, 3);
  assert.equal(g.errors, 1);
  assert.equal(g.throughputQps, 1);
  assert.deepEqual(Object.keys(g.stages), ["fts", "total"]);
  assert.deepEqual(g.stages.total, { n: 2, p50: 20, p95: 29, mean: 20 });
  assert.equal(summarizeGroup([], 0).throughputQps, 0);
});

test("runPool keeps order and never runs more than its limit at once", async () => {
  let running = 0;
  let peak = 0;
  const out = await runPool([5, 1, 4, 2, 3], 2, async (n, i) => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, n));
    running--;
    return `${i}:${n}`;
  });
  assert.deepEqual(out, ["0:5", "1:1", "2:4", "3:2", "4:3"]);
  assert.equal(peak, 2);
  assert.deepEqual(await runPool([], 4, async () => 1), []);
});

test("unionMs counts overlapping time once", () => {
  assert.equal(unionMs([]), 0);
  assert.equal(unionMs([[0, 10]]), 10);
  assert.equal(unionMs([[5, 15], [0, 10], [20, 25]]), 20);
  assert.equal(unionMs([[0, 10], [10, 12]]), 12);
});

const ev = (path: string, start: number, end: number, promptTokens = 0, promptMs = 0): TapEvent => ({ path, start, end, promptTokens, promptMs });

test("tapPhases keeps only calls that start inside the window and splits tokenizing from scoring", () => {
  const events = [ev("/health", 0, 1), ev("/tokenize", 99, 110), ev("/tokenize", 100, 110), ev("/tokenize", 105, 120), ev("/detokenize", 125, 130), ev("/completion", 130, 1205, 900, 1500), ev("/completion", 1201, 2100, 5, 5)];
  // The first /completion ends past the window: the tap's clock is another process's.
  assert.deepEqual(tapPhases(events, 100, 1200), { tokenizeMs: 25, completionMs: 1075, completionCalls: 1, tokenizeCalls: 3, promptTokens: 900, promptMsSum: 1500 });
});

test("completionTimings sums per-prompt timings and ignores what has none", () => {
  assert.deepEqual(completionTimings([{ timings: { prompt_n: 10, prompt_ms: 4.5 } }, { timings: { prompt_n: 5, prompt_ms: 0.5 } }, null, {}]), { promptTokens: 15, promptMs: 5 });
  assert.deepEqual(completionTimings({ timings: { prompt_n: 3, prompt_ms: "x" } }), { promptTokens: 3, promptMs: 0 });
});

test("parseTapLog skips blank lines and a torn last line", () => {
  assert.deepEqual(parseTapLog(`${JSON.stringify(ev("/tokenize", 1, 2))}\n\n{"path":"/compl`), [ev("/tokenize", 1, 2)]);
});

test("parseQueries takes bench/queries.json's shape and names unnamed queries", () => {
  assert.deepEqual(parseQueries([{ id: "a", query: "x", intent: "ignored" }, { query: "y" }, { id: "", query: "z" }]), [
    { id: "a", query: "x" },
    { id: "q1", query: "y" },
    { id: "q2", query: "z" },
  ]);
  assert.throws(() => parseQueries([]), /non-empty/);
  assert.throws(() => parseQueries({}), /non-empty/);
  assert.throws(() => parseQueries([{ id: "a", query: " " }]), /Query 0/);
  assert.throws(() => parseQueries([null]), /Query 0/);
});

test("parseModes and parseConcurrency refuse what they do not know", () => {
  assert.deepEqual(parseModes("cold, warm,norerank"), ["cold", "warm", "norerank"]);
  assert.throws(() => parseModes("hot"), /--modes/);
  assert.throws(() => parseModes(","), /--modes/);
  assert.deepEqual(parseConcurrency("1,4"), [1, 4]);
  assert.throws(() => parseConcurrency("0"), /--concurrency/);
  assert.throws(() => parseConcurrency("1.5"), /--concurrency/);
  assert.throws(() => parseConcurrency("65"), /--concurrency/);
});

test("defaultCollections picks as the service does for a request naming none", () => {
  assert.deepEqual(defaultCollections(["a"], ["a", "b"]), ["a"]);
  assert.deepEqual(defaultCollections([], ["a", "b"]), ["a", "b"]);
});

test("chooseCollections defaults to the service's choice, and takes none or a list", () => {
  assert.deepEqual(chooseCollections(undefined, ["a", "b"]), ["a", "b"]);
  assert.equal(chooseCollections("none", ["a"]), undefined);
  assert.deepEqual(chooseCollections(" a, b ,", ["x"]), ["a", "b"]);
  assert.throws(() => chooseCollections(",", ["a"]), /--collections/);
});

test("markdownTable gives one row per group and a dash for a metric a group lacks", () => {
  const g: GroupSummary = { type: "summary", run: "r", sha: "s", topology: "native", mode: "warm", concurrency: 4, samples: 3, errors: 1, throughputQps: 1.234, stages: { total: { n: 2, p50: 1234.4, p95: 99.94, mean: 0 } } };
  assert.equal(markdownTable([g], ["total", "fts"]), [
    "| topology | mode | conc | n | qps | total p50/p95 | fts p50/p95 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    "| native | warm | 4 | 2 | 1.23 | 1234 / 99.9 | – |",
  ].join("\n"));
});

async function listen(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: (server.address() as { port: number }).port };
}

test("the tap passes calls through untouched and records each, with /completion's timings", async () => {
  const upstream = await listen((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/completion") res.end(JSON.stringify([{ timings: { prompt_n: 7, prompt_ms: 2 } }]));
      else if (req.url === "/broken") res.end("not json");
      else res.end(JSON.stringify({ echo: body, auth: req.headers.authorization }));
    });
  });
  const events: TapEvent[] = [];
  const tap = await startTap(new URL(`http://127.0.0.1:${upstream.port}`), 0, (e) => events.push(e));
  const port = (tap.address() as { port: number }).port;
  try {
    const echo = await fetch(`http://127.0.0.1:${port}/tokenize?x=1`, { method: "POST", body: "hello", headers: { authorization: "Bearer k" } });
    assert.deepEqual(await echo.json(), { echo: "hello", auth: "Bearer k" });
    await (await fetch(`http://127.0.0.1:${port}/completion`, { method: "POST", body: "{}" })).text();
    await (await fetch(`http://127.0.0.1:${port}/completion`, { method: "POST", body: "{}", headers: { "x-broken": "1" } })).text();
    await (await fetch(`http://127.0.0.1:${port}/broken`)).text();
    assert.deepEqual(events.map((e) => [e.path, e.promptTokens, e.promptMs]), [["/tokenize", 0, 0], ["/completion", 7, 2], ["/completion", 7, 2], ["/broken", 0, 0]]);
    assert.ok(events.every((e) => e.end >= e.start && e.start > 1e12), "epoch milliseconds");
  } finally {
    tap.closeAllConnections();
    tap.close();
    upstream.server.closeAllConnections();
    upstream.server.close();
  }
});

test("the tap answers 502 when the upstream is gone", async () => {
  const gone = await listen(() => {});
  const port0 = gone.port;
  gone.server.close();
  const tap = await startTap(new URL(`http://127.0.0.1:${port0}`), 0, () => {});
  const port = (tap.address() as { port: number }).port;
  try {
    assert.equal((await fetch(`http://127.0.0.1:${port}/x`)).status, 502);
  } finally {
    tap.closeAllConnections();
    tap.close();
  }
});
