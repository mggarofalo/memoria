# Learned-ranker tools

Offline tools behind `src/ranker/`. They read a copy of a real index and the relevance benchmark's private query set, and write private data (paths, passages, scores), so keep their output outside the repository.

| script | what it records |
| --- | --- |
| `extract.ts` | For each query, the fused top 40 a reranked search would send to the reranker: QMD's score trace (`explain`), bodies, chosen passages, the query's similarity to every stored chunk vector, and each candidate's feedback similarities (`src/ranker/feedback.ts`). This is the training and evaluation input. |
| `teacher.ts` | The cross-encoder's score for every one of those candidates. This is the target the `distilled` ensemble learns from. |
| `parity.ts` | `src/ranker/` features and scores for recorded candidates, to compare with the training code's. |
| `run.ts` | Live reranked searches through `openBackend` with a chosen ranker and shortlist, in the relevance benchmark's run format, for the gate. |

The model in `src/ranker/model.json` was trained outside the repository (LightGBM, with the training code next to the private data) from `extract.ts` and `teacher.ts` output, on the benchmark's dev split only. The features it expects are `FEATURES` in `src/ranker/features.ts`, and `test/fixtures/ranker-features.json` pins them. Latency is `bench/latency.ts` with `MEMORIA_QMD_RANKER` and `MEMORIA_QMD_RANKER_SHORTLIST` set.
