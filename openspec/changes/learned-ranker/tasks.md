## 1. Learned ranker

- [x] 1.1 Pass QMD's score trace through `BackendSearchOptions.explain`, for offline candidate extraction (`bench/ltr/extract.ts`)
- [x] 1.2 Features (`src/ranker/features.ts`) with a parity test against the training code's rows on synthetic candidates
- [x] 1.3 Tree-ensemble model and blend (`src/ranker/model.ts`, `model.json`), with unit tests
- [x] 1.4 Chunk similarities on the vector index thread (`VectorTable.similarities`, `VectorSearch.candidateSims`, `VectorIndex.candidateSims`), with unit tests
- [x] 1.5 The `rerank` hook with shortlist and fallbacks (`src/ranker/learned.ts`), with unit tests on a fake store
- [x] 1.6 `MEMORIA_QMD_RANKER` and `MEMORIA_QMD_RANKER_SHORTLIST` in the config, wired in `openBackend`, the degraded-search plan told when no rerank worker is needed, with config and integration tests
- [x] 1.7 Live check against the relevance benchmark (`bench/ltr/run.ts`) and latency with `bench/latency.ts`
- [x] 1.8 Document the settings in the sidecar README
