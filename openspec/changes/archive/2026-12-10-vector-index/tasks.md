## 1. Vector index

- [x] 1.1 SIMD kernel, table and selection (`src/vector-kernel.ts`, `src/vector-table.ts`, `src/vector-select.ts`), with unit tests
- [x] 1.2 QMD's search semantics on the table, in `stock` and `exact` modes (`src/vector-search.ts`), with unit tests on a synthetic schema
- [x] 1.3 The index thread, its freshness checks and the `searchVec` wrap with fallback (`src/vector-index-worker.ts`, `src/vector-index.ts`), with an integration test against QMD's own `searchVec` before and after writes
- [x] 1.4 `MEMORIA_QMD_VECTOR_INDEX` in the config, wired in `openBackend`, logged on load, with a config test
- [x] 1.5 Fidelity gate `bench/vector-gate.ts` on a real index, and before/after latency with `bench/latency.ts`
- [x] 1.6 Document the setting and the memory cost in the sidecar README
