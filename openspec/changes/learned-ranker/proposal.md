## Why

A reranked search spends about 8 of its 10–12 seconds in the cross-encoder. Each search sends about 37 passages of about 1,000 tokens through Qwen3-Reranker-0.6B, and the worker already runs near the hardware's prompt-processing rate, so serving changes cannot take much off. Dropping the reranker is not an option either: on the relevance benchmark it is worth +0.07 to +0.10 nDCG@10 over fused order.

Most of what the cross-encoder adds can be predicted from numbers the search already holds: where each candidate stood in the keyword and vector lists and in the fused list, how close the query's vector is to each of the candidate's stored chunk vectors, and how many of the query's words the candidate, its title, its path and its chosen passage contain. A small model over these features runs in milliseconds.

## What Changes

- An opt-in learned ranker orders a reranked search's fused candidates in place of the cross-encoder. It is two gradient-boosted tree ensembles over 79 such features, shipped with the sidecar as data and evaluated in plain TypeScript. One was trained on LLM relevance judgments and known-item queries' source documents, the other to imitate the cross-encoder's scores. A few features pull the query's vector toward the best candidates' closest chunks (pseudo-relevance feedback), which helps where a query shares few words with the document it is after.
- `MEMORIA_QMD_RANKER` chooses what orders reranked searches: `model` (the cross-encoder, the default, as today) or `learned`.
- `MEMORIA_QMD_RANKER_SHORTLIST` (0 to 40, default 10) is how many of the learned ranker's top candidates the cross-encoder still orders, above the rest. At 0 no model is called and a reranked search needs no rerank worker.
- The vector index answers each candidate's chunk similarities to the query, so `learned` needs the vector index on.
- The learned ranker applies to plain unexpanded queries, which are the searches it was trained and measured on. Expanded and structured searches, and any search missing what it needs (vector index still loading, no query embedding), keep the cross-encoder.

Out of scope: making `learned` the default, retraining or online learning, and changing candidate retrieval, fusion, chunk choice or snippets.

## Impact

- **Quality (relevance benchmark, test split, measured once after tuning on dev only):**
  - Shortlist 10: ΔnDCG@10 +0.014 [−0.005, +0.032] against the cross-encoder under the LLM-judge test. Under the judge-free test, the known-item source's MRR@10 moves by +0.023 [+0.009, +0.041]. It passes both non-inferiority tests.
  - Shortlist 0: ΔnDCG@10 +0.025 [−0.003, +0.053], a pass. Known-item ΔMRR@10 is +0.044 [−0.016, +0.105], which misses the −0.01 bound, so it is not the default.
- **Retrained model (shortlist 0), measured once on test after choosing on dev only:** against the cross-encoder, ΔnDCG@10 +0.031 [+0.001, +0.061] (115 judged queries) and known-item ΔMRR@10 +0.047 [+0.024, +0.070] (467 known items). Both tests pass. The first model's results above are kept for the record.
- **Latency:** shortlist 0 removes the cross-encoder call entirely. Shortlist 10 sends about a quarter of today's passages.
- **Contracts:** neither `src/Memoria.Api/openapi.json` nor `sidecar/openapi.json` changes. Hit scores stay in [0, 1], but under `learned` they are the ranker's, not the cross-encoder's, so a `minScore` tuned for the cross-encoder means something else. The CLI, MCP tools and older clients are otherwise unaffected.
- **Exposure:** nothing new reaches a caller, a log, an error or the audit trail. The model file holds feature thresholds and leaf values only, no text. A fallback is logged as a warning naming its reason, never a query or path.
