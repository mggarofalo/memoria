## Context

QMD 2.8.3's `searchVec` (in `dist/store.js`) is the vector half of `hybridQuery`. `hybridQuery` reaches it as `store.searchVec`, a plain property, and always passes the query embedding it has already computed. The sidecar owns this wrap, as it already does for `expandQuery` (`withholdExpansion`). Neither the sidecar contract nor the index format changes, and the index needs no rebuild.

## Decisions

- **Owner:** the sidecar.
  - `src/vector-index.ts` (main thread) wraps `searchVec` and falls back to QMD's own.
  - `src/vector-index-worker.ts` (index thread) loads the vectors, keeps them fresh and answers searches.
  - `src/vector-search.ts` holds QMD's search semantics.
  - `src/vector-table.ts` and `src/vector-kernel.ts` hold the memory and the scan.
  - `src/store.ts` installs the wrap before the latency spans, so they time it.
- **A thread, not the main loop.** The index thread opens its own read-only connection (`PRAGMA query_only`). It answers the whole of `searchVec`, document lookup, bodies and context included, so the main thread only posts the embedding and awaits the hits.
- **Memory outside the heap.** The vectors live in a shared `WebAssembly.Memory`. It is not part of the V8 heap, so the sidecar's 4 GiB heap limit does not apply, and it grows in place as embeddings land.
- **A scan, not an approximate index.** One SIMD pass over every vector takes about 20 ms on one core for 225,000 vectors of 1,024 dimensions. Exact distances are what make `stock` reproduce QMD. An approximate index would need a recall argument and would change results.
  - The kernel is 16 instructions of WebAssembly, assembled in TypeScript, so no toolchain is needed.
- **QMD's semantics, chunk by chunk.**
  - The same branch at 20,000 chunks per collection.
  - The same k: 3×limit for exact scans, 30×limit for the global list, capped at 4096.
  - The same per-collection merge.
  - The same document, body and context lookups, read live from SQLite for the chunks chosen.
  - Chunks are visited nearest first, so the lookup stops at `limit` files instead of resolving 600 chunks.
- **Freshness.** `PRAGMA data_version` changes whenever any other connection commits, and the index thread's connection never writes, so an unchanged value means nothing has changed. When it changes:
  - added vectors are read as `vectors_vec_rowids` rows above the last rowid seen;
  - deletions show as a row count that disagrees, and are then reconciled against the ids;
  - active documents per collection are reread, about 4 ms for 25,000 documents.
  - A changed `schema_version`, such as the vector table being dropped and made again for another model, reloads everything.
  - A vector embedded again under the same id replaces its old row.
  - Dead rows are compacted in place once they pile up.
- **Modes.** `exact` exists because stock's global top 600 can starve a collection, and its 3×limit chunk window can return fewer files than asked. Making it the default changes rankings, so that waits for a relevance evaluation.

## Risks

- **Reliance on a sqlite-vec internal.** Freshness reads `vectors_vec_rowids`, a shadow table of sqlite-vec's `vec0`. sqlite-vec is pinned through QMD, and the integration test covers the read. If the table goes away, loading fails and QMD's own search answers.
- **Ties.** Chunks with identical vectors tie exactly, and their order can differ from sqlite-vec's. Scores agree within 1.4e-6.
- **Memory.** Memory grows by about 1.1 GB for today's index. The Colima VM has 8 GB, and the container sets no limit.
