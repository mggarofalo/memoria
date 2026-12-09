## 1. Rerank input

- [x] 1.1 Candidate choice and passage cleaning as pure functions (`sidecar/src/passage.ts`), with unit tests
- [x] 1.2 The `searchVec` and `rerank` wraps with a per-search scope (`sidecar/src/rerank-input.ts`), with tests through the SDK's own `hybridQuery`, and a pin on the SDK details they rely on in `test/llm-surface.test.ts`
- [x] 1.3 `MEMORIA_QMD_RERANK_INPUT` in the config, wired in `openBackend`, with a config test and an integration test through a mock worker
- [x] 1.4 Document the setting in the sidecar README
- [ ] 1.5 Relevance gate on the benchmark's test split and before/after reranked latency
