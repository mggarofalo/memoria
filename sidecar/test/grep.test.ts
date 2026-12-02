import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { buildApp, type App } from "../src/app.ts";
import type { SidecarConfig } from "../src/config.ts";
import { batches, GREP_HASH_BYTES, runGrep, sha256File } from "../src/grep.ts";
import { insideRoot, selectTargets, type GrepTarget } from "../src/grep-select.ts";
import { MetadataIndex } from "../src/metadata.ts";
import type { Ripgrep, RipgrepStatus } from "../src/ripgrep.ts";
import { FakeBackend, FRONTMATTER_DOC } from "./fake-backend.ts";
import { realRg, sha256, skipWithoutRg, writeCorpus, type CorpusFile } from "./grep-helpers.ts";
import { authHeaders, testConfig } from "./helpers.ts";

const AVAILABLE: RipgrepStatus = { version: "ripgrep 13.0.0", reason: null };

const session = (date: string, project: string, body: string): string => FRONTMATTER_DOC({ date, start_time: `${date}T10:00:00+00:00`, project }, body);

function corpus(): CorpusFile[] {
  return [
    { collection: "claude-sessions", path: "2026-11-01_old.md", body: session("2026-11-01", "Memoria", "# Old\n\nfirst ECONNRESET: socket hang up\nnothing\n") },
    { collection: "claude-sessions", path: "2026-11-20_new.md", body: session("2026-11-20", "Receipts", "# New\n\ncall foo.bar(1)\nthen ECONNRESET: again\n") },
    { collection: "claude-sessions", path: "undated.md", body: "# Undated\n\nECONNRESET: with no frontmatter\n" },
    { collection: "codex-sessions", path: "2026-11-25_codex.md", body: session("2026-11-25", "Memoria", "# Codex\n\nECONNRESET: in codex\n") },
  ];
}

interface GrepApp {
  app: App;
  backend: FakeBackend;
  dir: string;
  grep(body: Record<string, unknown>): Promise<{ status: number; json: Record<string, any>; headers: Record<string, unknown> }>;
}

async function grepApp(options: { files?: CorpusFile[]; rg?: Ripgrep; status?: RipgrepStatus; config?: Partial<SidecarConfig> } = {}): Promise<GrepApp> {
  const { dir, collections, docs } = await writeCorpus(options.files ?? corpus());
  const backend = new FakeBackend({ collections, docs });
  const app = await buildApp({ backend, config: testConfig(options.config), grep: { rg: options.rg ?? realRg, status: options.status ?? AVAILABLE } });
  return {
    app,
    backend,
    dir,
    grep: async (body) => {
      const res = await app.inject({ method: "POST", url: "/grep", headers: authHeaders, payload: body });
      return { status: res.statusCode, json: res.json(), headers: res.headers };
    },
  };
}

// --- requests that never reach rg ------------------------------------------------------------------

test("without a usable rg, /grep is 501 and /ready says why", async () => {
  const { app, grep } = await grepApp({ status: { version: null, reason: "rg --version failed: spawn rg ENOENT" } });
  const res = await grep({ pattern: "x", allCollections: true });
  assert.equal(res.status, 501);
  assert.equal(res.json.error, "grep_unavailable");
  const ready = (await app.inject({ method: "GET", url: "/ready", headers: authHeaders })).json();
  assert.deepEqual(ready.grep, { available: false, version: null, reason: "rg --version failed: spawn rg ENOENT" });
  await app.close();
});

test("/ready reports rg's version when grep can run", async () => {
  const { app } = await grepApp();
  const ready = (await app.inject({ method: "GET", url: "/ready", headers: authHeaders })).json();
  assert.deepEqual(ready.grep, { available: true, version: "ripgrep 13.0.0", reason: null });
  await app.close();
});

test("an app built without rg answers 501", async () => {
  const app = await buildApp({ backend: new FakeBackend({ collections: [], docs: [] }), config: testConfig() });
  const res = await app.inject({ method: "POST", url: "/grep", headers: authHeaders, payload: { pattern: "x", allCollections: true } });
  assert.equal(res.statusCode, 501);
  await app.close();
});

test("/grep needs the shared secret", async () => {
  const { app } = await grepApp();
  const res = await app.inject({ method: "POST", url: "/grep", payload: { pattern: "x", allCollections: true } });
  assert.equal(res.statusCode, 401);
  await app.close();
});

test("a grep names its collections, or asks for all of them in so many words", async () => {
  const { app, grep } = await grepApp();
  for (const body of [{ pattern: "x" }, { pattern: "x", collections: ["claude-sessions"], allCollections: true }, { pattern: "x", allCollections: false }]) {
    const res = await grep(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.json.error, "validation");
  }
  assert.equal((await grep({ pattern: "x", collections: [] })).status, 400, "an empty list never means all");
  const unknown = await grep({ pattern: "x", collections: ["claude-sessions", "nope"] });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.json.error, "unknown_collection");
  await app.close();
});

test("patterns with a NUL or a line break, empty or too long, and unknown fields are refused", async () => {
  const { app, grep } = await grepApp();
  for (const pattern of ["", "a\nb", "a\rb", "a\u0000b", "x".repeat(1025)]) {
    const res = await grep({ pattern, allCollections: true });
    assert.equal(res.status, 400, JSON.stringify(pattern));
  }
  assert.equal((await grep({ pattern: "x", allCollections: true, json: true })).status, 400);
  assert.equal((await grep({ pattern: "x", allCollections: true, context: 4 })).status, 400);
  assert.equal((await grep({ pattern: "x", allCollections: true, maxMatches: 1001 })).status, 400);
  assert.equal((await grep({ pattern: "x", allCollections: true, maxPerDocument: 101 })).status, 400);
  await app.close();
});

test("a glob outside the grammar and a bad date are 400s", async () => {
  const { app, grep } = await grepApp();
  const glob = await grep({ pattern: "x", allCollections: true, paths: ["claude-sessions/{a,b}.md"] });
  assert.equal(glob.status, 400);
  assert.match(glob.json.message, /^Invalid path glob/);
  const date = await grep({ pattern: "x", allCollections: true, filters: { since: "yesterday" } });
  assert.equal(date.status, 400);
  await app.close();
});

// --- the real rg ---------------------------------------------------------------------------------------

test("finds exact text the index cannot, newest first, with lines that match get", { skip: skipWithoutRg }, async () => {
  const { app, grep } = await grepApp();
  const res = await grep({ pattern: "ECONNRESET:", fixed: true, allCollections: true });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.matches.map((m: { file: string }) => m.file), [
    "codex-sessions/2026-11-25_codex.md",
    "claude-sessions/2026-11-20_new.md",
    "claude-sessions/2026-11-01_old.md",
    "claude-sessions/undated.md",
  ]);
  assert.equal(res.json.documentsSearched, 4);
  assert.equal(res.json.documentsMatched, 4);
  assert.equal(res.json.truncated, false);
  assert.equal(res.json.truncatedReason, null);
  for (const m of res.json.matches) {
    assert.equal(m.stale, false, m.file);
    const doc = await app.inject({ method: "GET", url: `/docs/${m.file}:${m.line}:1`, headers: authHeaders });
    assert.equal(doc.json().body, m.text, `${m.file}:${m.line} reads the same line through get`);
    assert.equal(m.path, m.file.slice(m.collection.length + 1));
  }
  const first = res.json.matches[0];
  assert.equal(first.docid, app.ctx.backend instanceof FakeBackend ? (await app.ctx.backend.listDocumentRefs()).find((r) => `${r.collection}/${r.path}` === first.file)!.hash.slice(0, 6) : "");
  await app.close();
});

test("searches only the collections named, and only documents the index holds", { skip: skipWithoutRg }, async () => {
  const { app, grep, dir } = await grepApp();
  // On disk in the root, but not in the index: a temporary file, the root marker, a stray.
  writeFileSync(path.join(dir, "claude-sessions", ".tmp-ingest.md"), "ECONNRESET: temporary\n");
  writeFileSync(path.join(dir, "claude-sessions", "stray.md"), "ECONNRESET: stray\n");
  const res = await grep({ pattern: "ECONNRESET", collections: ["claude-sessions"] });
  assert.deepEqual(res.json.matches.map((m: { file: string }) => m.file).sort(), ["claude-sessions/2026-11-01_old.md", "claude-sessions/2026-11-20_new.md", "claude-sessions/undated.md"]);
  await app.close();
});

test("path globs and frontmatter filters narrow the documents before rg reads them", { skip: skipWithoutRg }, async () => {
  const { app, grep } = await grepApp();
  const glob = await grep({ pattern: "ECONNRESET", allCollections: true, paths: ["claude-sessions/2026-11-*.md"] });
  assert.equal(glob.json.documentsSearched, 2);
  assert.deepEqual(glob.json.matches.map((m: { file: string }) => m.file), ["claude-sessions/2026-11-20_new.md", "claude-sessions/2026-11-01_old.md"]);
  const filtered = await grep({ pattern: "ECONNRESET", allCollections: true, filters: { project: "memoria", since: "2026-11-10" } });
  assert.deepEqual(filtered.json.matches.map((m: { file: string }) => m.file), ["codex-sessions/2026-11-25_codex.md"]);
  assert.equal(filtered.json.documentsSearched, 1);
  await app.close();
});

test("regex, case, word and literal options do what rg does", { skip: skipWithoutRg }, async () => {
  const { app, grep } = await grepApp();
  const regex = await grep({ pattern: "foo\\.bar\\(\\d\\)", allCollections: true });
  assert.deepEqual(regex.json.matches.map((m: { text: string }) => m.text), ["call foo.bar(1)"]);
  const literal = await grep({ pattern: "foo.bar(", fixed: true, allCollections: true });
  assert.equal(literal.json.matches.length, 1);
  assert.equal((await grep({ pattern: "econnreset", allCollections: true })).json.matches.length, 0);
  assert.equal((await grep({ pattern: "econnreset", ignoreCase: true, allCollections: true })).json.matches.length, 4);
  assert.equal((await grep({ pattern: "ECONN", word: true, allCollections: true })).json.matches.length, 0);
  await app.close();
});

test("a pattern rg cannot use is a 400 that names the problem and no path", { skip: skipWithoutRg }, async () => {
  const { app, grep, dir } = await grepApp();
  const invalid = await grep({ pattern: "(a)\\1", allCollections: true });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.error, "invalid_pattern");
  assert.ok(!invalid.json.message.includes(dir));
  const complex = await grep({ pattern: "a{1000}{1000}", allCollections: true });
  assert.equal(complex.status, 400);
  assert.equal(complex.json.error, "pattern_too_complex");
  await app.close();
});

test("a file two collections share comes back once; a bad pattern is a 400 even when nothing is selected", { skip: skipWithoutRg }, async () => {
  const { dir, collections, docs } = await writeCorpus([{ collection: "a", path: "x.md", body: "ECONNRESET: once\n" }]);
  const backend = new FakeBackend({ collections: [...collections, { name: "b", root: path.join(dir, "a") }], docs: [...docs, { ...docs[0]!, collection: "b" }] });
  const app = await buildApp({ backend, config: testConfig(), grep: { rg: realRg, status: AVAILABLE } });
  const grep = async (body: Record<string, unknown>) => app.inject({ method: "POST", url: "/grep", headers: authHeaders, payload: body });
  const shared = (await grep({ pattern: "ECONNRESET", allCollections: true })).json();
  assert.deepEqual(shared.matches.map((m: { file: string }) => m.file), ["b/x.md"]);
  assert.equal(shared.documentsSearched, 1);
  const none = await grep({ pattern: "(a", collections: ["a"], filters: { since: "2099-01-01" } });
  assert.equal(none.statusCode, 400);
  assert.equal(none.json().error, "invalid_pattern");
  await app.close();
});

test("context, files only, and the per-document cap", { skip: skipWithoutRg }, async () => {
  const body = session("2026-11-01", "Memoria", ["one", "hit 1", "two", "three", "four", "hit 2", "five"].join("\n"));
  const { app, grep } = await grepApp({ files: [{ collection: "c", path: "a.md", body }] });
  const context = await grep({ pattern: "hit", allCollections: true, context: 1 });
  assert.deepEqual(context.json.matches.map((m: { text: string; before: string[]; after: string[] }) => [m.text, m.before, m.after]), [
    ["hit 1", ["one"], ["two"]],
    ["hit 2", ["four"], ["five"]],
  ]);
  const files = await grep({ pattern: "hit", allCollections: true, filesOnly: true, context: 2 });
  assert.deepEqual(files.json.matches.map((m: { text: string; before: string[] }) => [m.text, m.before]), [["hit 1", []]]);
  const capped = await grep({ pattern: "hit", allCollections: true, maxPerDocument: 1 });
  assert.equal(capped.json.matches.length, 1);
  assert.equal(capped.json.truncated, false, "the per-document cap is a choice, not a truncation");
  await app.close();
});

test("maxMatches truncates, saying so", { skip: skipWithoutRg }, async () => {
  const { app, grep } = await grepApp();
  const res = await grep({ pattern: "ECONNRESET", allCollections: true, maxMatches: 2 });
  assert.equal(res.json.matches.length, 2);
  assert.equal(res.json.truncated, true);
  assert.equal(res.json.truncatedReason, "max_matches");
  await app.close();
});

test("the response budget truncates, and a long line comes back as rg's preview", { skip: skipWithoutRg }, async () => {
  const long = "needle " + "x".repeat(5000);
  const files = Array.from({ length: 30 }, (_, i) => ({ collection: "c", path: `d${String(i).padStart(2, "0")}.md`, body: `${long}\n` }));
  const { app, grep } = await grepApp({ files, config: { grepMaxResponseBytes: 8192 } });
  const res = await grep({ pattern: "needle", allCollections: true });
  assert.equal(res.json.truncatedReason, "bytes");
  assert.ok(res.json.matches.length > 0 && res.json.matches.length < 30);
  for (const m of res.json.matches) {
    assert.ok(Buffer.byteLength(m.text) < 500, "the line is cut to a preview");
    assert.match(m.text, /omitted/);
  }
  await app.close();
});

test("a file changed since the scan is flagged stale; one deleted is left out; one too large is skipped", { skip: skipWithoutRg }, async () => {
  const files: CorpusFile[] = [
    { collection: "c", path: "changed.md", body: "needle one\n" },
    { collection: "c", path: "gone.md", body: "needle gone\n", missing: true },
    { collection: "c", path: "huge.md", body: `needle ${"y".repeat(4096)}\n` },
    { collection: "c", path: "same.md", body: "needle same\n" },
  ];
  const { app, grep, dir } = await grepApp({ files, config: { grepMaxFileBytes: 1024 } });
  writeFileSync(path.join(dir, "c", "changed.md"), "inserted\nneedle one\n");
  const res = await grep({ pattern: "needle", allCollections: true });
  assert.deepEqual(res.json.matches.map((m: { path: string; line: number; stale: boolean }) => [m.path, m.line, m.stale]), [
    ["same.md", 1, false],
    ["changed.md", 2, true],
  ]);
  assert.equal(res.json.documentsSkipped, 1);
  assert.equal(res.json.documentsSearched, 2);
  await app.close();
});

test("a collection whose root is gone is searched as empty", { skip: skipWithoutRg }, async () => {
  const { app, grep, dir } = await grepApp();
  rmSync(path.join(dir, "codex-sessions"), { recursive: true });
  const res = await grep({ pattern: "ECONNRESET", collections: ["codex-sessions"] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.matches, []);
  assert.equal(res.json.documentsSearched, 0);
  await app.close();
});

// --- deadlines, failures and the gate, with a scripted rg ----------------------------------------------

/** An rg that writes what it is told, then waits for the signal, or ends with the given outcome. */
function scriptedRg(script: { stdout?: (args: readonly string[]) => string; exitCode?: number | null; stderr?: string; hang?: boolean }): Ripgrep & { runs: number } {
  const rg = {
    runs: 0,
    run: (args: readonly string[], onData: (chunk: Buffer) => boolean, signal: AbortSignal) => {
      rg.runs++;
      if (script.stdout) onData(Buffer.from(script.stdout(args)));
      if (!script.hang) return Promise.resolve({ exitCode: script.exitCode === undefined ? 0 : script.exitCode, stderr: script.stderr ?? "", stopped: false });
      return new Promise<{ exitCode: number | null; stderr: string; stopped: boolean }>((resolve) => {
        const stop = () => resolve({ exitCode: null, stderr: "", stopped: true });
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true });
      });
    },
  };
  return rg;
}

const firstPathMatch = (args: readonly string[]): string => `${args[args.indexOf("--") + 1]}\x001:needle\n`;

test("at the deadline rg is stopped, and what it found comes back as a timeout, unchecked and so stale", async () => {
  const rg = scriptedRg({ stdout: firstPathMatch, hang: true });
  const { app, grep } = await grepApp({ files: [{ collection: "c", path: "a.md", body: "needle\n" }], rg, config: { grepDeadlineMs: 100 } });
  const res = await grep({ pattern: "needle", allCollections: true });
  assert.equal(res.status, 200);
  assert.equal(res.json.truncatedReason, "timeout");
  assert.deepEqual(res.json.matches.map((m: { file: string; stale: boolean }) => [m.file, m.stale]), [["c/a.md", true]], "the deadline covers the stale check too");
  await app.close();
});

const runLimits = { deadlineMs: 10_000, maxResponseBytes: 1_048_576, maxFileBytes: 1_048_576, batchPaths: 1000, batchBytes: 512_000, hashBytes: GREP_HASH_BYTES };
const runQuery = { pattern: "needle", fixed: true, ignoreCase: false, word: false, context: 0, filesOnly: false, maxMatches: 100, maxPerDocument: 10 };

test("a caller that left while the grep was queued never starts rg", async () => {
  const { dir } = await writeCorpus([{ collection: "c", path: "a.md", body: "needle\n" }]);
  const rg = scriptedRg({ stdout: firstPathMatch });
  const left = new AbortController();
  left.abort();
  const result = await runGrep(rg, [{ ...target("a.md"), diskPath: path.join(dir, "c", "a.md") }], runQuery, runLimits, left.signal);
  assert.equal(rg.runs, 0);
  assert.deepEqual(result.matches, []);
});

test("with nothing to read, rg still judges the pattern, once", async () => {
  const rg = scriptedRg({ exitCode: 2, stderr: "regex parse error:\n    (a\n    ^\nerror: unclosed group" });
  await assert.rejects(runGrep(rg, [], runQuery, runLimits, new AbortController().signal), (err: { statusCode: number; code: string }) => err.statusCode === 400 && err.code === "invalid_pattern");
  const fine = scriptedRg({ exitCode: 1 });
  assert.equal((await runGrep(fine, [], runQuery, runLimits, new AbortController().signal)).documentsSearched, 0);
  assert.equal(fine.runs, 1);
});

test("rg that dies on its own is a 500, and its other errors are not the caller's", async () => {
  const died = await grepApp({ rg: scriptedRg({ exitCode: null }) });
  const res = await died.grep({ pattern: "x", allCollections: true });
  assert.equal(res.status, 500);
  assert.equal(res.json.error, "grep_failed");
  await died.app.close();
  const fileErrors = await grepApp({ rg: scriptedRg({ exitCode: 2, stderr: "/corpus/a.md: Permission denied (os error 13)" }) });
  assert.equal((await fileErrors.grep({ pattern: "x", allCollections: true })).status, 200);
  await fileErrors.app.close();
});

test("documents run in batches, one rg each, stopping once a limit is reached", async () => {
  const files = Array.from({ length: 5 }, (_, i) => ({ collection: "c", path: `d${i}.md`, body: "needle\n" }));
  const rg = scriptedRg({ stdout: firstPathMatch });
  const { app, grep } = await grepApp({ files, rg });
  const many = await grep({ pattern: "needle", allCollections: true, maxMatches: 2 });
  assert.equal(rg.runs, 1, "five paths fit one batch");
  assert.equal(many.json.matches.length, 1);
  await app.close();
});

test("past the queue, a grep is a 503 grep_busy with Retry-After, and search is not held up", async () => {
  const rg = scriptedRg({ hang: true });
  const { app, grep } = await grepApp({ rg, config: { grepConcurrency: 1, grepQueue: 0, grepDeadlineMs: 500 } });
  const held = grep({ pattern: "x", allCollections: true });
  while (rg.runs === 0) await new Promise((r) => setImmediate(r));
  const busy = await grep({ pattern: "x", allCollections: true });
  assert.equal(busy.status, 503);
  assert.equal(busy.json.error, "grep_busy");
  assert.equal(busy.headers["retry-after"], "2");
  const search = await app.inject({ method: "POST", url: "/search", headers: authHeaders, payload: { query: "ECONNRESET", rerank: false } });
  assert.equal(search.statusCode, 200);
  await app.close();
  await held;
});

// --- pieces ----------------------------------------------------------------------------------------------

const target = (diskPath: string): GrepTarget => ({ ref: { collection: "c", path: diskPath, hash: "" }, file: `c/${diskPath}`, diskPath });

test("batches keep order and hold to both the path count and the byte budget", () => {
  const targets = ["aaaa", "bbbb", "cccc", "dddd", "eeee"].map(target);
  assert.deepEqual(batches(targets, 2, 1000).map((b) => b.map((t) => t.diskPath)), [["aaaa", "bbbb"], ["cccc", "dddd"], ["eeee"]]);
  assert.deepEqual(batches(targets, 100, 11).map((b) => b.length), [2, 2, 1], "five bytes a path, eleven a batch");
  assert.deepEqual(batches([target("x".repeat(50))], 100, 10).map((b) => b.length), [1], "one path longer than the budget still runs, alone");
  assert.deepEqual(batches([], 10, 10), []);
});

test("a path from the index that would leave its root is never searched", () => {
  const root = path.resolve("/corpus/c");
  assert.equal(insideRoot(root, "a/b.md"), path.join(root, "a", "b.md"));
  assert.equal(insideRoot(root, "..foo.md"), path.join(root, "..foo.md"));
  assert.equal(insideRoot(root, "../d/x.md"), null);
  assert.equal(insideRoot(root, ".."), null);
  assert.equal(insideRoot(root, ""), null);
  assert.equal(insideRoot(root, path.resolve("/etc/passwd")), null);
});

test("documents whose collection has no root, or whose path leaves it, are not selected", async () => {
  const backend = new FakeBackend({
    collections: [{ name: "c", root: path.resolve("/corpus/c") }],
    docs: [
      { collection: "c", path: "a.md", body: "a" },
      { collection: "c", path: "../escape.md", body: "b" },
      { collection: "rootless", path: "b.md", body: "c" },
    ],
  });
  const targets = await selectTargets(backend, new MetadataIndex(backend), { collections: ["c", "rootless"], globs: [], filters: undefined });
  assert.deepEqual(targets.map((t) => t.file), ["c/a.md"]);
});

test("a file's hash is QMD's, and one that cannot be read has none", async () => {
  const { dir } = await writeCorpus([{ collection: "c", path: "a.md", body: "héllo\n" }]);
  assert.equal(await sha256File(path.join(dir, "c", "a.md")), sha256("héllo\n"));
  assert.equal(await sha256File(path.join(dir, "c", "missing.md")), null);
  const gone = new AbortController();
  gone.abort();
  assert.equal(await sha256File(path.join(dir, "c", "a.md"), gone.signal), null, "a fired signal stops it");
});

test("a file that is not UTF-8 hashes as QMD reads it, with U+FFFD for the bad bytes", async () => {
  const { dir } = await writeCorpus([]);
  const file = path.join(dir, "latin1.md");
  // Latin-1 é, a lone continuation byte, and a four-byte character, past the stream's first chunk.
  const bytes = Buffer.concat([Buffer.from("caf"), Buffer.from([0xe9, 0x80]), Buffer.alloc(70_000, 0x61), Buffer.from("😀\n")]);
  writeFileSync(file, bytes);
  assert.equal(await sha256File(file), sha256(bytes.toString("utf8")));
});

test("a file two collections index is searched once, as the first of its documents", async () => {
  const root = path.resolve("/corpus/shared");
  const backend = new FakeBackend({
    collections: [{ name: "a", root }, { name: "b", root }, { name: "nested", root: path.join(root, "sub") }],
    docs: [
      { collection: "a", path: "x.md", body: "x" },
      { collection: "b", path: "x.md", body: "x" },
      { collection: "a", path: "sub/y.md", body: "y" },
      { collection: "nested", path: "y.md", body: "y" },
    ],
  });
  const targets = await selectTargets(backend, new MetadataIndex(backend), { collections: ["a", "b", "nested"], globs: [], filters: undefined });
  assert.deepEqual(targets.map((t) => t.file), ["nested/y.md", "b/x.md"]);
});
