/**
 * Grep against the real QMD SDK and the real rg, on a throwaway index with no models. The line
 * rg reports must be the line `get` serves, which reads the index rather than the file, and a
 * file written after the last scan must come back stale.
 *
 * Opt in with MEMORIA_QMD_INTEGRATION=1 (CI sets it; `npm test` does not).
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { buildApp } from "../src/app.ts";
import { probeRipgrep } from "../src/ripgrep.ts";
import { openBackend } from "../src/store.ts";
import { FRONTMATTER_DOC } from "./fake-backend.ts";
import { realRg, skipWithoutRg } from "./grep-helpers.ts";
import { authHeaders, tempDir, testConfig } from "./helpers.ts";

const skip = process.env.MEMORIA_QMD_INTEGRATION === "1" ? skipWithoutRg : "set MEMORIA_QMD_INTEGRATION=1";

test("a grep hit's file and line are what get serves from the real index, until the file changes", { skip }, async () => {
  const root = await tempDir("memoria-qmd-it-");
  const corpus = path.join(root, "sessions");
  await mkdir(corpus, { recursive: true });
  const dbPath = path.join(root, "index.sqlite");
  const crlf = ["# Windows", "", "line with ECONNRESET: here", "tail"].join("\r\n");
  await writeFile(path.join(corpus, "2026-11-20_a.md"), FRONTMATTER_DOC({ date: "2026-11-20", project: "Memoria" }, "# A\n\ncall foo.bar(1)\n\nthen ECONNRESET: socket hang up\n"), "utf8");
  await writeFile(path.join(corpus, "2026-11-01_b.md"), crlf, "utf8");

  const qmd = await import("@tobilu/qmd");
  const store = await qmd.createStore({ dbPath, config: { collections: { sessions: { path: corpus, pattern: "**/*.md" } } } });
  assert.equal((await store.update()).indexed, 2);
  await store.close();

  const backend = await openBackend({ dbPath, keepWarm: false });
  const app = await buildApp({ backend, config: testConfig({ reindexDebounceMs: 0 }), logger: false, grep: { rg: realRg, status: await probeRipgrep(realRg) } });
  try {
    const grep = async (pattern: string) => (await app.inject({ method: "POST", url: "/grep", headers: authHeaders, payload: { pattern, fixed: true, collections: ["sessions"] } })).json();
    const get = async (file: string, line: number) => (await app.inject({ method: "GET", url: `/docs/${file}:${line}:1`, headers: authHeaders })).json();

    const hits = await grep("ECONNRESET:");
    assert.equal(hits.matches.length, 2);
    for (const m of hits.matches) {
      assert.equal(m.stale, false, m.file);
      assert.equal((await get(m.file, m.line)).body.replace(/\r$/, ""), m.text, `${m.file}:${m.line}`);
      assert.equal(m.docid, (await get(m.file, m.line)).docid);
    }
    assert.equal(hits.matches[0].file, "sessions/2026-11-20_a.md", "the dated document first");

    // Written after the scan: rg sees the new line numbers, get still serves the old ones.
    await writeFile(path.join(corpus, "2026-11-20_a.md"), FRONTMATTER_DOC({ date: "2026-11-20", project: "Memoria" }, "# A\n\ninserted\ncall foo.bar(1)\n"), "utf8");
    const changed = await grep("foo.bar(");
    assert.deepEqual(changed.matches.map((m: { stale: boolean }) => m.stale), [true]);
  } finally {
    await app.close();
    await backend.close();
  }
});
