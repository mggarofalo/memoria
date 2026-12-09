## Context

A cold reranked search spends about 8 of its 10–12 seconds in the reranker (Qwen3-Reranker-0.6B, served by a memoria-worker). The prompt cost grows with tokens: QMD 2.8.3 sends up to 40 fused candidates, each as its keyword-picked 3,600-character chunk, about 900 tokens. Serving settings were measured separately and are already near the hardware's prefill limit, so the remaining lever is the input itself.

The reranker is worth keeping: on the relevance benchmark (`bench/quality`, Opus-graded, 302 queries split dev/test) it adds 0.07–0.10 nDCG@10 over the unreranked order.

## Goals / Non-Goals

**Goals:** send the reranker fewer tokens per search while the ranking stays as good, judged by gate R on the held-out split: the 95% lower bound of ΔnDCG@10 at −0.01 or better, and no more queries regressed than improved (by 0.05). A judge-free known-item test (MRR@10 of each query's source document) is reported alongside.

**Non-Goals:** a different reranker model, serving changes, retrieval changes, the snippet or best chunk a hit returns.

## Decisions

### Owner and contract

The sidecar owns all of it: `src/passage.ts` (pure choices), `src/rerank-input.ts` (the wraps), a setting in `src/config.ts`. The sidecar's HTTP contract and `openapi.json` do not change. Corpus files, the job queue and the control database are untouched, and the index needs no rebuild.

### Wrap two store properties, no SDK patch

`hybridQuery` reaches `store.searchVec` and `store.rerank` as plain properties of the store it is handed, as `withholdExpansion` already uses for `expandQuery`. Within an AsyncLocalStorage scope opened per search, the `searchVec` wrap notes which files vector search returned, and the `rerank` wrap chooses and cleans the documents before QMD's own `rerank` (and its cache) sees them. Unchosen candidates come back with a score of 0, so QMD's existing sort (score, then fused rank) puts them after every scored one, in fused order. `test/llm-surface.test.ts` pins the SDK details this relies on.

### What was measured (dev split, 186 queries)

Offline, from one capture of each query's fused candidates, scored with the real reranker for every passage variant (cached by query and passage), then ranked as QMD ranks. Replaying the current input this way matched the recorded default runs (ΔnDCG@10 −0.0006). Tokens are passage tokens per search, mean.

| input | tokens | nDCG@10 | ΔnDCG@10 (95% CI) | regressed / improved | gate R |
|---|---:|---:|---|---:|---|
| QMD today: 40 candidates, chunk | 22,635 | 0.821 | – | – | – |
| depth 30 | 20,979 | 0.822 | +0.001 (−0.004, +0.006) | 5 / 8 | pass |
| depth 20 | 17,756 | 0.812 | −0.009 (−0.018, −0.000) | 24 / 13 | fail |
| depth 10 | 8,893 | 0.766 | −0.055 (−0.072, −0.037) | 80 / 23 | fail |
| ids and hashes cleaned, 40 | 20,764 | 0.822 | +0.001 (−0.007, +0.009) | 19 / 21 | pass |
| head 15 + deeper vector hits to 30, chunk | 18,977 | 0.823 | +0.002 (−0.005, +0.009) | 10 / 15 | pass |
| **head 15 + deeper vector hits to 30, cleaned** | **17,366** | **0.824** | **+0.004 (−0.006, +0.013)** | **24 / 28** | **pass** |
| 2,560-char best keyword window, 40 | 17,209 | 0.820 | −0.001 (−0.013, +0.012) | 39 / 34 | fail |
| 2,048-char best keyword window, 40 | 13,764 | 0.810 | −0.010 (−0.024, +0.003) | 43 / 31 | fail |
| first 2,048 chars of the chunk, 40 | 14,169 | 0.802 | −0.019 | 52 / 32 | fail |
| 1,024-char best keyword window, 40 | 6,919 | 0.788 | −0.033 | 63 / 36 | fail |
| 1,024-char window in the vector-matched chunk, 40 | 6,883 | 0.747 | −0.074 | 92 / 24 | fail |
| 2,048-char best window anywhere in the body, 40 | 13,697 | 0.784 | −0.037 | 65 / 26 | fail |
| cascade: 1,024-char window for all, chunk for the top 15 | 20,271 | 0.821 | +0.000 | 18 / 22 | pass |
| title prepended to the chunk, 40 | 22,949 | 0.823 | +0.002 | 19 / 25 | pass |

Also measured and dropped: blending the fused rank back into the reranker score (no gain at any weight), and choosing deep candidates by vector similarity (no better than vector membership).

Shorter passages are the expensive loss: every window changes the score of almost every candidate, so many queries move in both directions and the interval widens past −0.01 even when the mean holds. Depth cuts touch few queries. Candidates past 15th place that only keyword search found rarely reach the top ten (11% of such candidates did, against 30% of deep vector hits), so they are the safest to skip.

### Why these numbers

Head 15 and depth 30 are the cheapest point on the dev curve that passes gate R and the known-item test; 10 and 20 were cheaper and failed. The cleaning rules remove only strings with no meaning for relevance (ids, hashes, base64-like runs, rule lines, runs of blanks); they cut about 9% of tokens.

### A caller's candidate limit is kept

`candidateLimit` is documented as the number of candidates passed to the reranker, so a request that sets it has all of them scored (still cleaned). The sidecar itself sets it for filtered searches that fetch more than 40, which keeps their behaviour.

### Held-out result and latency

Run once, through the implementation (`openBackend` with `rerankInput: "shaped"`), on the test split against the recorded default runs:

- **Gate R, Opus-judged:** 115 queries, nDCG@10 0.744 against 0.732, ΔnDCG@10 +0.012 (95% CI −0.001 to +0.026), 9 queries regressed and 24 improved. Passes.
- **Judge-free known-item test:** MRR@10 of each query's source document, reported as an estimate. See the PR for the final count.
- **Latency,** `bench/latency.ts`, the 24 benchmark queries, cold cache, concurrency 1, four rounds alternating `qmd` and `shaped` so that other GPU work fell on both alike (the GPU was shared throughout, so absolute times run about twice the quiet baseline): rerank p50 17.3 s to 13.5 s, a paired speedup of 1.27×; whole search p50 17.6 s to 14.1 s (1.24×), p95 23.3 s to 17.8 s. These queries send 23 documents instead of 37 and 1.63× fewer characters; time falls less than tokens because each document also costs a fixed share.

## Risks / Trade-offs

- **Unscored candidates score 0.** A caller with a positive `minScore` gets fewer results. Before, every returned candidate had a reranker score. The scores of scored candidates are unchanged in meaning.
- **The win is modest:** about 0.77× the tokens on the benchmark's queries, more on queries with many candidates (the latency benchmark's queries average 37 candidates, where the depth rule alone cuts 16–20%). The plan's hoped-for 3–6× is not available from the input without losing relevance.
- **SDK coupling:** the wraps depend on `hybridQuery` calling `store.rerank` once with chunks in fused order, and on vector hits naming `filepath`. Pinned by test; a QMD upgrade that changes either fails the test.
- **Rollback:** `MEMORIA_QMD_RERANK_INPUT=qmd`.
