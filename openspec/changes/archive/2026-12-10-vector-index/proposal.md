## Why

A default search spends about two seconds in vector retrieval before any reranking. QMD 2.8.3 runs `searchVec` once per requested collection. For each collection of more than 20,000 chunks it brute-forces every vector in the index with sqlite-vec, keeps the nearest 600 and drops the other collections' chunks. Searching three collections therefore scans the whole index twice. The scan runs on the sidecar's main thread, so searches made at the same time wait for each other's scans.

## What Changes

- The sidecar keeps every vector of the index in memory, outside the V8 heap, on a thread of its own. It answers QMD's `searchVec` there with a SIMD scan, so the scan no longer blocks the main thread.
- The default mode, `stock`, gives QMD's own answer: the same files in the same order, with the same fields and scores within float rounding.
- `MEMORIA_QMD_VECTOR_INDEX` selects the mode:
  - `stock` (the default);
  - `exact`: each collection's true nearest files, which stock's global top 600 and its 3×limit chunk window can miss;
  - `off`: QMD's sqlite-vec scan, as before.
- The index loads in the background when the sidecar starts. QMD's own scan answers until loading finishes, and again if the index thread ever fails.
- Before each search the index checks SQLite's `data_version`. When the index has changed, it picks up new and deleted vectors and changed documents before answering.

Out of scope: lexical search, reranking, query embedding, and making `exact` the default. Changing the default would change rankings, so it waits for a relevance evaluation.

## Impact

- **Memory:** about 4.9 KB per chunk vector at 1,024 dimensions, with 25% headroom. That is about 1.1 GB for 225,000 vectors. It sits outside the V8 heap, so the `--max-old-space-size` limit does not cover it. One wasm32 memory holds at most 4 GiB, about 1 million vectors of 1,024 dimensions; past that, QMD's own scan answers.
- **Startup:** loading takes about 8–25 seconds for 225,000 vectors, depending on load. Searches are served throughout.
- **Contracts:** neither `src/Memoria.Api/openapi.json` nor `sidecar/openapi.json` changes. The CLI, MCP tools and older clients are unaffected.
- **Exposure:** nothing new can reach a caller, a log, an error or the audit trail. The index serves the same scoped search, holds only vectors and ids, and logs only counts, sizes and timings.
