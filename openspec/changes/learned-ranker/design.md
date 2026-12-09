## Context

QMD's `hybridQuery` fuses the query's keyword and vector lists, keeps the top 40 candidates, picks one passage per candidate by keyword overlap, and asks the store's `rerank(query, passages, model, intent)` for one score per candidate. It then orders by that score, with fused rank breaking ties. The sidecar already wraps `expandQuery` (withheld expansion) and `searchVec` (the vector index) on the same store object.

## Decisions

- **Hook at `store.rerank`, owned by the sidecar (`src/ranker/learned.ts`).** QMD keeps retrieval, fusion, chunk choice, ordering, snippets and context, so the only thing that changes is where the per-candidate score comes from. An `AsyncLocalStorage` scope per search, like `withholdExpansion`'s, records the keyword and vector lists as `searchFTS` and `searchVec` return them, along with the query embedding `searchVec` was given. Fused score and top-rank bonus are recomputed with QMD's constants (k = 60, original lists weighted 2, bonus 0.05 and 0.02).
- **Chunk similarities from the vector index thread.** A new request on the index thread takes content hashes and the query embedding and answers each hash's stored chunks with their offsets and cosine similarities, from the vectors it already holds. That is about 1,000 dot products a search, so there is no SQL on the main thread and no second copy of the vectors. The same request answers each candidate's feedback similarities (`src/ranker/feedback.ts`): the query is moved toward the best chunks of the fused top 3 (and of the 5 candidates closest to the query), and each candidate's chunks are compared with the result. That is another few thousand dot products on the same thread.
- **Model as data, evaluated in TypeScript (`src/ranker/model.ts`, `model.json`).** LightGBM ensembles are exported as flat arrays per tree, about 630 KB, imported as JSON so the build ships them. Evaluation is a loop over `<=` splits, with no runtime dependency. Each ensemble's raw scores become rank shares within the search, and the score is 0.8 × judged + 0.2 × distilled, which lies in [0, 1]. The weights, the features and the training data were chosen by grouped cross-validation on the benchmark's dev split only, then measured once on test.
- **Feature parity is tested, not assumed.** `test/fixtures/ranker-features.json` holds synthetic candidates with the rows the training code computed for them, and the TypeScript features must match to 1e-9. On the real benchmark candidates the TypeScript ranker reproduced the offline evaluation's rankings: identical top 10 on 115 of 116 test queries for the first model, and on 796 of 798 dev queries for the retrained one. The training code measures text in code points, JavaScript in UTF-16 units, so documents holding emoji get slightly different values for a few lexical features.
- **Shortlist as the quality knob.** With K > 0 the cross-encoder scores only the learned top K. Those K take scores 0.5 + 0.5 × the cross-encoder's score, and the rest take less than 0.5 in learned order. The default K = 10 is the setting that passed both relevance tests.
- **Fail toward today's behaviour.** Anything missing (no embedding, the index not ready, a candidate absent from the recorded lists) hands the call to the cross-encoder, with a warning naming the reason. With K = 0 the degraded-search plan does not require a rerank worker. If the fallback then needs one and none is up, the search degrades to `no_rerank` as before.

## Risks

- **Distribution shift.** The model learned from one index snapshot and its query mix: the retrained model's 798 dev queries are 92% synthetic known-item queries. On the 25 real test queries it was level with the cross-encoder (+0.000) but with a wide interval. It stays opt-in.
- **Corpus drift** changes feature distributions, such as collection mix, document age and lengths. Retraining needs the offline pipeline (candidate extraction, judgments, cross-encoder scores), which lives outside the repository with the private data. `bench/ltr/` holds the extraction, the teacher recording and a live run in the benchmark's format.
- **`minScore`** under `learned` filters on the ranker's score. The API's default sends no `minScore`.

## Migration

None. The default stays `model`. The index, the queue and the control database are untouched, and no rebuild is needed.
