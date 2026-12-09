/**
 * Keyword search on threads of its own (src/fts-pool.ts), wired through `openBackend`, against
 * the same search on the main thread. A real index with no vectors and no models. See
 * integration.test.ts for how to opt in.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { openBackend } from "../src/store.ts";
import { tempDir } from "./helpers.ts";

const enabled = process.env.MEMORIA_QMD_INTEGRATION === "1";

async function buildIndex(root: string): Promise<string> {
  const dbPath = path.join(root, "index.sqlite");
  const collections: Record<string, { path: string; pattern: string }> = {};
  const words = ["retry", "backoff", "flaky", "test", "sqlite", "lock", "worker", "thread"];
  for (const name of ["notes", "sessions", "issues"]) {
    const dir = path.join(root, name);
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < 30; i++) {
      // Repeated bodies tie on bm25, within a collection and across them.
      const body = Array.from({ length: 6 }, (_, k) => words[(i * 3 + k) % words.length]).join(" ");
      await writeFile(path.join(dir, `note${i}.md`), `# ${name} ${i % 7}\n\n${body} ${i % 5}\n`, "utf8");
    }
    collections[name] = { path: dir, pattern: "**/*.md" };
  }
  const qmd = await import("@tobilu/qmd");
  const builder = await qmd.createStore({ dbPath, config: { collections } });
  await builder.update();
  await builder.close();
  return dbPath;
}

test("searches answer the same with keyword search on its threads as on the main thread", { skip: enabled ? false : "set MEMORIA_QMD_INTEGRATION=1", timeout: 120_000 }, async () => {
  const dbPath = await buildIndex(await tempDir("memoria-qmd-fts-pool-"));
  const main = await openBackend({ dbPath, keepWarm: false });
  const threaded = await openBackend({ dbPath, keepWarm: false, ftsThreads: 2 });
  try {
    assert.equal(await main.ftsThreadsReady, false);
    assert.equal(await threaded.ftsThreadsReady, true);
    let hits = 0;
    for (const query of ["retry backoff", "flaky test", "sqlite", "worker thread lock", "absent"])
      for (const collections of [undefined, ["notes"], ["notes", "sessions", "issues"]]) {
        const o = { query, expand: false, limit: 10, minScore: 0, rerank: false, ...(collections ? { collections } : {}) };
        const [a, b] = await Promise.all([threaded.search(o), threaded.search(o)]);
        assert.deepEqual(a, await main.search(o), `${query} in ${String(collections)}`);
        assert.deepEqual(b, a);
        hits += a.length;
      }
    assert.ok(hits > 50, "the queries find something to compare");
  } finally {
    await threaded.close();
    await main.close();
  }
});
