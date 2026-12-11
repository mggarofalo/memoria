/**
 * The in-memory vector index (src/vector-index.ts) against QMD's own searchVec, on a real
 * index with synthetic vectors and no models. See integration.test.ts for how to opt in.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { compareHits, type Hit } from "../bench/vector-compare.ts";
import { openBackend } from "../src/store.ts";
import { installVectorIndex, scopedNames, type SearchVec } from "../src/vector-index.ts";
import { tempDir } from "./helpers.ts";

const enabled = process.env.MEMORIA_QMD_INTEGRATION === "1";
const DIM = 16;

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    return s / 2 ** 32 - 0.5;
  };
}

interface Internal {
  db: { exec(sql: string): unknown; prepare(sql: string): { all(...a: unknown[]): unknown[]; run(...a: unknown[]): unknown } };
  searchVec: SearchVec;
  insertEmbedding(hash: string, seq: number, pos: number, embedding: Float32Array, model: string, embeddedAt: string): void;
  ensureVecTable(dimensions: number): void;
}

/**
 * Three collections: `big` past QMD's 20,000-chunk exact-scan limit, `small` and `tiny` under
 * it, one document whose content `big` holds too, and vectors no document holds.
 */
async function buildIndex(root: string): Promise<string> {
  const dbPath = path.join(root, "index.sqlite");
  const sizes: Record<string, number> = { big: 60, small: 40, tiny: 5 };
  const collections: Record<string, { path: string; pattern: string }> = {};
  for (const [name, count] of Object.entries(sizes)) {
    const dir = path.join(root, name);
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < count; i++) await writeFile(path.join(dir, `doc${i}.md`), `# ${name} ${i}\n\nThe ${name} note number ${i}.\n`, "utf8");
    collections[name] = { path: dir, pattern: "**/*.md" };
  }
  await writeFile(path.join(root, "small", "twin.md"), "# big 3\n\nThe big note number 3.\n", "utf8");
  const qmd = await import("@tobilu/qmd");
  const builder = await qmd.createStore({ dbPath, config: { collections } });
  await builder.update();
  const internal = builder.internal as unknown as Internal;
  internal.ensureVecTable(DIM);
  const next = rng(7);
  const hashes = internal.db.prepare("SELECT DISTINCT d.hash, d.collection FROM documents d WHERE d.active = 1 ORDER BY d.collection, d.path").all() as Array<{ hash: string; collection: string }>;
  internal.db.exec("BEGIN");
  for (const { hash, collection } of hashes) {
    const chunks = collection === "big" ? 340 : 30;
    for (let seq = 0; seq < chunks; seq++) internal.insertEmbedding(hash, seq, seq * 100, Float32Array.from({ length: DIM }, next), "test", "2026-01-01");
  }
  for (let seq = 0; seq < 50; seq++) internal.insertEmbedding("feedfacefeedface", seq, 0, Float32Array.from({ length: DIM }, next), "test", "2026-01-01");
  internal.db.exec("COMMIT");
  await builder.close();
  return dbPath;
}

const SCOPES: Array<string | string[] | undefined> = [undefined, ["big"], ["small"], ["tiny"], "small", ["big", "small", "tiny"], ["small", "tiny"], [" ", "tiny"], []];

async function assertSameAsQmd(stock: SearchVec, index: SearchVec, seed: number, label: string): Promise<void> {
  const next = rng(seed);
  for (let q = 0; q < 6; q++) {
    const embedding = Array.from({ length: DIM }, next);
    for (const scope of SCOPES) {
      for (const limit of [20, 3]) {
        const expected = (await stock("q", "test", limit, scope, undefined, embedding)) as Hit[];
        const got = (await index("q", "test", limit, scope, undefined, embedding)) as Hit[];
        const c = compareHits(expected, got);
        assert.notEqual(c.verdict, "different", `${label}: query ${q}, scope ${JSON.stringify(scope)}, limit ${limit}: ${c.detail}`);
      }
    }
  }
}

/** Each file at its nearest chunk, nearest first: the true answer exact mode must give. */
function bruteForce(db: Internal["db"], embedding: number[], collection: string, limit: number): string[] {
  // Two steps, as QMD does: sqlite-vec's table must not be joined.
  const rows = db.prepare(`SELECT 'qmd://' || d.collection || '/' || d.path AS file, cv.hash || '_' || cv.seq AS id
    FROM documents d JOIN content_vectors cv ON cv.hash = d.hash WHERE d.active = 1 AND d.collection = ?`).all(collection) as Array<{ file: string; id: string }>;
  const distance = db.prepare("SELECT vec_distance_cosine(embedding, ?) AS d FROM vectors_vec WHERE hash_seq = ?");
  const best = new Map<string, number>();
  for (const r of rows) {
    const [hit] = distance.all(new Float32Array(embedding), r.id) as Array<{ d: number }>;
    if (hit) best.set(r.file, Math.min(best.get(r.file) ?? Infinity, hit.d));
  }
  return [...best].sort((a, b) => a[1] - b[1]).slice(0, limit).map(([file]) => file);
}

test("the vector index answers as QMD's searchVec does, and follows writes", { skip: enabled ? false : "set MEMORIA_QMD_INTEGRATION=1", timeout: 180_000 }, async () => {
  const root = await tempDir("memoria-qmd-vector-");
  const dbPath = await buildIndex(root);
  const qmd = await import("@tobilu/qmd");
  const store = await qmd.createStore({ dbPath });
  const internal = store.internal as unknown as Internal;
  const stock = internal.searchVec;
  const warnings: string[] = [];
  const refreshes: Array<{ added: number; removed: number }> = [];
  const stockMode = { searchVec: stock };
  const exactMode = { searchVec: stock };
  const indexes = [installVectorIndex(stockMode, dbPath, "stock", { onWarning: (m) => warnings.push(m), onRefresh: (r) => refreshes.push(r) }), installVectorIndex(exactMode, dbPath, "exact")];
  try {
    assert.deepEqual(await Promise.all(indexes.map((i) => i.ready)), [true, true]);
    await assertSameAsQmd(stock, stockMode.searchVec, 11, "loaded");

    // Exact mode gives each collection its true nearest files, which stock's global list can miss.
    const next = rng(5);
    for (let q = 0; q < 4; q++) {
      const embedding = Array.from({ length: DIM }, next);
      for (const collection of ["big", "small"]) {
        const got = (await exactMode.searchVec("q", "test", 20, [collection], undefined, embedding)) as Hit[];
        assert.deepEqual(got.map((h) => h.filepath), bruteForce(internal.db, embedding, collection, 20));
      }
    }

    // Writes from another connection: new vectors, a re-embedded chunk, deletions, a document set inactive.
    const writer = await qmd.createStore({ dbPath });
    const w = writer.internal as unknown as Internal;
    const add = rng(9);
    const smallHash = (w.db.prepare("SELECT hash FROM documents WHERE collection = 'small' ORDER BY path LIMIT 1").all() as Array<{ hash: string }>)[0]!.hash;
    for (let seq = 30; seq < 60; seq++) w.insertEmbedding(smallHash, seq, seq * 100, Float32Array.from({ length: DIM }, add), "test", "2026-01-02");
    w.insertEmbedding(smallHash, 0, 0, Float32Array.from({ length: DIM }, add), "test", "2026-01-02");
    await assertSameAsQmd(stock, stockMode.searchVec, 12, "after embeds");
    // 30 chunks new, one embedded again in place of its old vector.
    assert.deepEqual(refreshes.map(({ added, removed }) => ({ added, removed })), [{ added: 31, removed: 0 }]);
    const doomed = w.db.prepare("SELECT hash, seq FROM content_vectors WHERE hash IN (SELECT hash FROM documents WHERE collection = 'tiny') AND seq < 20").all() as Array<{ hash: string; seq: number }>;
    for (const { hash, seq } of doomed) {
      w.db.prepare("DELETE FROM vectors_vec WHERE hash_seq = ?").run(`${hash}_${seq}`);
      w.db.prepare("DELETE FROM content_vectors WHERE hash = ? AND seq = ?").run(hash, seq);
    }
    w.db.prepare("UPDATE documents SET active = 0 WHERE collection = 'big' AND path = 'doc7.md'").run();
    await assertSameAsQmd(stock, stockMode.searchVec, 13, "after deletes");
    assert.equal(refreshes.at(-1)?.removed, 100);
    await writer.close();

    // No embedding from the caller: QMD answers, as before. Closing puts QMD's back.
    let asked = 0;
    const own: SearchVec = async () => {
      asked++;
      return [];
    };
    const holder = { searchVec: own };
    const third = installVectorIndex(holder, dbPath, "stock");
    assert.equal(await third.ready, true);
    assert.equal((await holder.searchVec("q", "test", 5, ["small"], undefined, Array.from({ length: DIM }, add))).length, 5);
    assert.equal(asked, 0);
    assert.deepEqual(await holder.searchVec("q", "test", 5, ["small"]), []);
    assert.equal(asked, 1);
    // A search still waiting on the thread when the index closes settles, through QMD's.
    const inFlight = holder.searchVec("q", "test", 5, ["small"], undefined, Array.from({ length: DIM }, add));
    await third.close();
    assert.deepEqual(await inFlight, []);
    assert.equal(asked, 2);
    assert.equal(holder.searchVec, own);
    assert.deepEqual(warnings, []);
  } finally {
    for (const i of indexes) await i.close();
    await store.close();
  }
});

test("the vector index falls back to QMD when it cannot load, and the backend wires it on request", { skip: enabled ? false : "set MEMORIA_QMD_INTEGRATION=1", timeout: 120_000 }, async () => {
  const root = await tempDir("memoria-qmd-vector-fallback-");
  const warnings: string[] = [];
  let calls = 0;
  const holder = { searchVec: (async () => { calls++; return []; }) as SearchVec };
  const broken = installVectorIndex(holder, path.join(root, "missing", "index.sqlite"), "stock", { onWarning: (m) => warnings.push(m) });
  assert.equal(await broken.ready, false);
  assert.deepEqual(await holder.searchVec("q", "m", 5, undefined, undefined, [1, 2]), []);
  assert.equal(calls, 1);
  assert.match(warnings[0] ?? "", /vector index unavailable/);
  await broken.close();

  const dbPath = await buildIndex(root);
  let ready: { rows: number } | undefined;
  const backend = await openBackend({ dbPath, keepWarm: false, vectorIndex: "stock", onVectorIndexReady: (info) => (ready = info) });
  try {
    assert.equal(await backend.vectorIndexReady, true);
    assert.ok((ready?.rows ?? 0) > 20_000);
  } finally {
    await backend.close();
  }
  const off = await openBackend({ dbPath, keepWarm: false });
  try {
    assert.equal(await off.vectorIndexReady, false);
  } finally {
    await off.close();
  }
  assert.deepEqual(scopedNames(undefined), undefined);
});

test("a reload that fails leaves QMD answering every search until it succeeds", { skip: enabled ? false : "set MEMORIA_QMD_INTEGRATION=1", timeout: 120_000 }, async () => {
  const root = await tempDir("memoria-qmd-vector-reload-");
  const dbPath = await buildIndex(root);
  const qmd = await import("@tobilu/qmd");
  const store = await qmd.createStore({ dbPath });
  const stock = (store.internal as unknown as Internal).searchVec;
  const warnings: string[] = [];
  const holder = { searchVec: stock };
  const index = installVectorIndex(holder, dbPath, "stock", { onWarning: (m) => warnings.push(m) });
  const writer = await qmd.createStore({ dbPath });
  try {
    assert.equal(await index.ready, true);
    // Vectors of 8 dimensions, which the index cannot hold: the schema changes, and the reload throws.
    const w = writer.internal as unknown as Internal;
    w.db.exec("DROP TABLE vectors_vec");
    w.ensureVecTable(8);
    const hash = (w.db.prepare("SELECT hash FROM documents WHERE collection = 'tiny' ORDER BY path LIMIT 1").all() as Array<{ hash: string }>)[0]!.hash;
    w.insertEmbedding(hash, 0, 0, Float32Array.from({ length: 8 }, (_, i) => i + 1), "test", "2026-01-03");
    const query = Array.from({ length: 8 }, (_, i) => 8 - i);
    const expected = await stock("q", "test", 5, undefined, undefined, query);
    assert.equal(expected.length, 1);
    // Each search, not only the first after the change, falls back rather than finding nothing.
    for (let i = 0; i < 3; i++) assert.deepEqual(await holder.searchVec("q", "test", 5, undefined, undefined, query), expected);
    assert.equal(warnings.filter((m) => /not a positive multiple of 16/.test(m)).length, 3);
  } finally {
    await writer.close();
    await index.close();
    await store.close();
  }
});
