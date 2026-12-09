## Why

A reranked search spends most of its time in the reranker: about 8 seconds of a 10–12 second cold search. The cost grows with the prompt tokens sent, about 900 for each candidate's 3,600-character chunk, and QMD sends up to 40 candidates. The serving side is already near the hardware's limit, so the remaining lever is to send fewer tokens without making the ranking worse.

## What Changes

- A reranked search scores the first 15 candidates in fused order, and deeper candidates up to 30th place only when vector search found them too. Deep candidates that only keyword search found rarely reach the top ten, and dropping them from scoring did not lower relevance on the benchmark.
- Each passage sent to the reranker has ids, hashes and long opaque strings replaced by short placeholders, which cost the reranker many tokens and say nothing about relevance.
- Candidates that are not scored come after the scored ones, in fused order, with a score of 0.
- A request that sets `candidateLimit` still has every candidate scored.
- `MEMORIA_QMD_RERANK_INPUT` chooses `shaped` (the default) or `qmd`, QMD's own input as before.

Out of scope: the reranker model, its serving settings, query expansion, keyword and vector retrieval, and the snippet and best chunk a hit returns. Shorter windows of the chunk were measured and lost relevance, so they are not part of this change.

## Impact

- **Results:** rankings of reranked searches change. On the relevance benchmark's held-out queries the change passed the relevance gate against the current default (see design.md).
- **Scores:** a candidate that is not scored now gets 0, where before every returned candidate had a reranker score. A request with a positive `minScore` drops it.
- **Contracts:** neither `src/Memoria.Api/openapi.json` nor `sidecar/openapi.json` changes. The CLI, MCP tools and older clients are unaffected.
- **Exposure:** nothing new can reach a caller, a log, an error or the audit trail. The reranker, which already receives these passages, receives less of them.
- **Cache:** reranker scores are cached by passage text, so scores cached before the change are not reused for cleaned passages. Nothing needs to be cleared.
