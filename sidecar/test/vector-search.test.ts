import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { VectorSearch, type VectorHit } from "../src/vector-search.ts";
import { VectorTable, type TableDb } from "../src/vector-table.ts";

const DIM = 16;

/** A unit vector along axis `axis`, tilted towards axis 15 by `tilt`: farther from the query as tilt grows. */
function along(tilt: number): Uint8Array {
  const v = new Float32Array(DIM);
  v[0] = 1;
  v[15] = tilt;
  return new Uint8Array(v.buffer);
}

const QUERY = [1, ...new Array<number>(DIM - 1).fill(0)];

interface Fixture {
  db: DatabaseSync;
  table: VectorTable;
  search: VectorSearch;
}

/**
 * Documents as [collection, path, hash, active]; chunks as [hash, seq, tilt, hasContentRow].
 * A chunk's distance from QUERY grows with its tilt.
 */
function fixture(documents: Array<[string, string, string, number]>, chunks: Array<[string, number, number, boolean?]>): Fixture {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE documents (id INTEGER PRIMARY KEY, collection TEXT, path TEXT, title TEXT, hash TEXT, active INTEGER);
    CREATE TABLE content (hash TEXT PRIMARY KEY, doc TEXT);
    CREATE TABLE content_vectors (hash TEXT, seq INTEGER, pos INTEGER, PRIMARY KEY (hash, seq));
  `);
  const doc = db.prepare("INSERT INTO documents (collection, path, title, hash, active) VALUES (?, ?, ?, ?, ?)");
  const content = db.prepare("INSERT OR IGNORE INTO content (hash, doc) VALUES (?, ?)");
  for (const [collection, path, hash, active] of documents) {
    doc.run(collection, path, `Title ${path}`, hash, active);
    content.run(hash, `body of ${hash}`);
  }
  const table = new VectorTable(DIM, chunks.length);
  const cv = db.prepare("INSERT INTO content_vectors (hash, seq, pos) VALUES (?, ?, ?)");
  for (const [hash, seq, tilt, hasRow] of chunks) {
    table.append(`${hash}_${seq}`, along(tilt));
    if (hasRow !== false) cv.run(hash, seq, seq * 100);
  }
  const search = new VectorSearch(db as unknown as TableDb, table, (_db, filepath) => `context of ${filepath}`);
  search.refreshHoldings();
  return { db, table, search };
}

const files = (hits: VectorHit[]) => hits.map((h) => h.filepath);

test("a hit carries every field QMD's searchVec gives it", () => {
  const { search } = fixture([["notes", "a.md", "aaaaaaaa", 1]], [["aaaaaaaa", 0, 0.5], ["aaaaaaaa", 1, 0.1]]);
  const [hit] = search.search(QUERY, 5, ["notes"], "stock");
  assert.deepEqual(hit, {
    filepath: "qmd://notes/a.md",
    displayPath: "notes/a.md",
    title: "Title a.md",
    hash: "aaaaaaaa",
    docid: "aaaaaa",
    collectionName: "notes",
    modifiedAt: "",
    bodyLength: "body of aaaaaaaa".length,
    body: "body of aaaaaaaa",
    context: "context of qmd://notes/a.md",
    score: hit!.score,
    source: "vec",
    chunkPos: 100,
  });
  assert.ok(Math.abs(hit!.score - 1 / Math.sqrt(1.01)) < 1e-6);
});

test("a small collection is searched among its own chunks, nearest file first", () => {
  const { search } = fixture(
    [["a", "near.md", "h1", 1], ["a", "far.md", "h2", 1], ["b", "nearest.md", "h3", 1], ["a", "gone.md", "h4", 0]],
    [["h1", 0, 0.2], ["h2", 0, 0.9], ["h3", 0, 0.0], ["h4", 0, 0.0], ["h1", 1, 0.05, false]],
  );
  assert.deepEqual(files(search.search(QUERY, 10, ["a"], "stock")), ["qmd://a/near.md", "qmd://a/far.md"]);
  assert.deepEqual(files(search.search(QUERY, 10, undefined, "stock")), ["qmd://b/nearest.md", "qmd://a/near.md", "qmd://a/far.md"]);
  assert.deepEqual(files(search.search(QUERY, 10, ["b", "a"], "stock")), ["qmd://b/nearest.md", "qmd://a/near.md", "qmd://a/far.md"]);
  assert.deepEqual(files(search.search(QUERY, 1, ["a", "b"], "stock")), ["qmd://b/nearest.md"]);
  assert.deepEqual(search.search(QUERY, 10, ["missing"], "stock"), []);
  assert.deepEqual(search.search(QUERY, 0, ["a"], "stock"), []);
});

test("stock looks at 3·limit chunks only, exact widens until it has limit files", () => {
  // One file's ten chunks are nearer than any other file's.
  const chunks: Array<[string, number, number]> = Array.from({ length: 10 }, (_, i) => ["h1", i, 0.01 * i]);
  chunks.push(["h2", 0, 0.5], ["h3", 0, 0.6]);
  const { search } = fixture([["a", "one.md", "h1", 1], ["a", "two.md", "h2", 1], ["a", "three.md", "h3", 1]], chunks);
  assert.deepEqual(files(search.search(QUERY, 2, ["a"], "stock")), ["qmd://a/one.md"]);
  assert.deepEqual(files(search.search(QUERY, 2, ["a"], "exact")), ["qmd://a/one.md", "qmd://a/two.md"]);
  assert.deepEqual(files(search.search(QUERY, 2, undefined, "stock")), ["qmd://a/one.md"]);
  assert.deepEqual(files(search.search(QUERY, 2, undefined, "exact")), ["qmd://a/one.md", "qmd://a/two.md"]);
  assert.deepEqual(files(search.search(QUERY, 5, ["a"], "exact")), ["qmd://a/one.md", "qmd://a/two.md", "qmd://a/three.md"]);
});

test("a collection of more than 20,000 chunks keeps only its share of the global nearest", () => {
  // 21 documents hold one 1,000-chunk content: QMD counts 21,000 chunks, past its exact-scan limit.
  const documents: Array<[string, string, string, number]> = Array.from({ length: 21 }, (_, i) => ["big", `copy${i}.md`, "shared", 1]);
  documents.push(["small", "close.md", "close", 1]);
  const chunks: Array<[string, number, number]> = Array.from({ length: 1000 }, (_, i) => ["shared", i, 0.5]);
  for (let i = 0; i < 40; i++) chunks.push(["close", i, 0.01]);
  const { search } = fixture(documents, chunks);
  // limit 1: the global 30 nearest are all the small collection's, so stock finds nothing in big.
  assert.deepEqual(search.search(QUERY, 1, ["big"], "stock"), []);
  assert.deepEqual(files(search.search(QUERY, 1, ["big"], "exact")), ["qmd://big/copy0.md"]);
  // limit 2: 60 nearest reach past the 40 close chunks.
  assert.equal(search.search(QUERY, 2, ["big"], "stock").length, 2);
  assert.deepEqual(files(search.search(QUERY, 2, ["big", "small"], "stock")), ["qmd://small/close.md", "qmd://big/copy0.md"]);
});

test("changes to which documents are active show after refreshHoldings", () => {
  const { db, search } = fixture([["a", "x.md", "h1", 1], ["a", "y.md", "h2", 1]], [["h1", 0, 0.1], ["h2", 0, 0.2]]);
  db.exec("UPDATE documents SET active = 0 WHERE path = 'x.md'");
  // The documents themselves are read live; the holdings decide which chunks a collection has.
  assert.deepEqual(files(search.search(QUERY, 5, ["a"], "stock")), ["qmd://a/y.md"]);
  search.refreshHoldings();
  assert.deepEqual(files(search.search(QUERY, 5, ["a"], "stock")), ["qmd://a/y.md"]);
  db.exec("UPDATE documents SET active = 0");
  search.refreshHoldings();
  assert.deepEqual(search.search(QUERY, 5, ["a"], "stock"), []);
});

test("an empty table answers nothing", () => {
  const { search, table } = fixture([["a", "x.md", "h1", 1]], [["h1", 0, 0.1]]);
  table.remove("h1_0");
  assert.deepEqual(search.search(QUERY, 5, undefined, "stock"), []);
});

test("collection scopes are read as QMD reads them", async () => {
  const { scopedNames } = await import("../src/vector-index.ts");
  assert.equal(scopedNames(undefined), undefined);
  assert.deepEqual(scopedNames(" notes "), ["notes"]);
  assert.deepEqual(scopedNames(["a", " ", "b "]), ["a", "b"]);
  assert.equal(scopedNames([" "]), undefined);
  assert.equal(scopedNames([]), undefined);
});

test("candidate similarities come back per hash, with each chunk's offset and the feedback", () => {
  const { search } = fixture([["c", "a.md", "ha", 1]], [["ha", 1, 0.5], ["ha", 0, 0], ["hb", 0, 1, false]]);
  const [a, b, none] = search.candidateSims(QUERY, ["ha", "hb", "zz"]);
  assert.deepEqual(a!.chunks.map((c) => c.pos), [0, 100]);
  assert.ok(Math.abs(a!.chunks[0]!.sim - 1) < 1e-6 && a!.chunks[1]!.sim < a!.chunks[0]!.sim);
  assert.deepEqual(b!.chunks.map((c) => c.pos), [0]);
  assert.deepEqual(none!.chunks, []);
  assert.deepEqual(none!.feedback, { prf3: 0, prf3n: 0, prfs5: 0, cent: 0 });
  // A chunk at the query scores about 1 against the query moved toward itself.
  assert.ok(a!.feedback.prf3 > 0.9 && a!.feedback.prf3 <= 1 + 1e-6);
});
