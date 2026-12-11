import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { installFtsPool, leastBusy, type FtsSearchingStore, type SearchFts } from "../src/fts-pool.ts";
import { answer } from "../src/fts-worker.ts";
import { tempDir } from "./helpers.ts";

interface Db {
  prepare(sql: string): { run(...a: unknown[]): unknown };
}
const sdk = (await import(new URL("./store.js", import.meta.resolve("@tobilu/qmd")).href)) as {
  createStore(dbPath: string): { db: Db; searchFTS: SearchFts; close(): void };
};

/** An index of a few documents in two collections, and the SDK's store over it. */
async function fixture() {
  const dbPath = path.join(await tempDir("memoria-fts-pool-"), "index.sqlite");
  const store = sdk.createStore(dbPath);
  const addContent = store.db.prepare("INSERT INTO content (hash, doc, created_at) VALUES (?, ?, 'now')");
  const addDoc = store.db.prepare("INSERT INTO documents (collection, path, title, hash, created_at, modified_at, active) VALUES (?, ?, ?, ?, 'now', 'now', 1)");
  const bodies = ["alpha beta gamma", "alpha alpha delta", "beta gamma gamma", "delta epsilon alpha"];
  bodies.forEach((body, i) => {
    addContent.run(`h${i}`, body);
    addDoc.run(i % 2 ? "one" : "two", `doc${i}.md`, `doc ${i}`, `h${i}`);
  });
  return { dbPath, store };
}

test("leastBusy picks the usable thread with the fewest searches in hand", () => {
  const t = (usable: boolean, size: number) => ({ usable, pending: { size } });
  const threads = [t(true, 2), t(false, 0), t(true, 1), t(true, 1)];
  assert.equal(leastBusy(threads), threads[2]);
  assert.equal(leastBusy([t(false, 0)]), undefined);
  assert.equal(leastBusy([]), undefined);
});

test("a thread answers with the SDK's function, and reports what it throws", () => {
  const db = { tag: "db" };
  const seen: unknown[] = [];
  const search = (...a: unknown[]) => (seen.push(...a), [{ hit: 1 }]);
  assert.deepEqual(answer(search, db, { id: 3, query: "q", limit: 5, collections: ["a"] }), { type: "result", id: 3, hits: [{ hit: 1 }] });
  assert.deepEqual(seen, [db, "q", 5, ["a"]]);
  const throwing = (thrown: unknown) => () => {
    throw thrown;
  };
  assert.deepEqual(answer(throwing(new Error("bad")), db, { id: 4, query: "q", limit: undefined, collections: undefined }), { type: "error", id: 4, error: "bad" });
  assert.deepEqual(answer(throwing("plain"), db, { id: 5, query: "q", limit: undefined, collections: undefined }), { type: "error", id: 5, error: "plain" });
});

test("keyword search on threads answers as the SDK does on the main thread", async () => {
  const { dbPath, store } = await fixture();
  const stock = store.searchFTS;
  const holder: FtsSearchingStore = { searchFTS: stock };
  const warnings: string[] = [];
  const pool = installFtsPool(holder, dbPath, 2, (m) => warnings.push(m));
  try {
    assert.equal(await pool.ready, true);
    for (const query of ["alpha", "gamma beta", "delta", "absent"])
      for (const scope of [undefined, "one", ["one", "two"]]) {
        const [a, b] = await Promise.all([holder.searchFTS(query, 3, scope), holder.searchFTS(query, 3, scope)]);
        assert.deepEqual(a, stock(query, 3, scope), `${query} in ${String(scope)}`);
        assert.deepEqual(b, a);
      }
    // A search that fails on its thread is tried on the main thread, which fails the same way.
    await assert.rejects(Promise.resolve(holder.searchFTS("alpha", "x" as never)), /no such column: x/);
    assert.match(warnings.join("\n"), /failed on its thread, QMD's keyword search answered: .*no such column/);
  } finally {
    await pool.close();
    store.close();
  }
  assert.equal(holder.searchFTS, stock, "closed, the SDK's own search is back");
});

test("threads that cannot open the index leave keyword search to the main thread", async () => {
  const { store } = await fixture();
  const holder: FtsSearchingStore = { searchFTS: store.searchFTS };
  const warnings: string[] = [];
  const pool = installFtsPool(holder, path.join(await tempDir("memoria-fts-missing-"), "no", "such", "index.sqlite"), 2, (m) => warnings.push(m));
  try {
    assert.equal(await pool.ready, false);
    assert.equal((await holder.searchFTS("alpha", 5)).length, 3);
    assert.deepEqual(warnings, ["keyword search threads unavailable, QMD's keyword search answers on the main thread"]);
  } finally {
    await pool.close();
    store.close();
  }
});

test("a search in flight when the threads close is answered on the main thread, not left hanging", async () => {
  const { dbPath, store } = await fixture();
  const holder: FtsSearchingStore = { searchFTS: store.searchFTS };
  const pool = installFtsPool(holder, dbPath, 1);
  try {
    assert.equal(await pool.ready, true);
    const inFlight = Promise.resolve(holder.searchFTS("alpha", 5));
    await pool.close();
    // Its thread's failure sends it to the SDK's own search, which answers.
    assert.equal((await inFlight).length, 3);
  } finally {
    store.close();
  }
});
