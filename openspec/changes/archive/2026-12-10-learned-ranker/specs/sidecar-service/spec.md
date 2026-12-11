## ADDED Requirements

### Requirement: The ranker for reranked searches is configured
`MEMORIA_QMD_RANKER` SHALL choose what orders a reranked search's candidates: `model` or `learned`, case-insensitive, with `model` when unset or empty. `MEMORIA_QMD_RANKER_SHORTLIST` SHALL be an integer from 0 to 40, 10 when unset. Any other value of either, or `learned` with `MEMORIA_QMD_VECTOR_INDEX` set to `off`, SHALL stop the sidecar from starting with an error naming the setting.

#### Scenario: Default ranker
- **WHEN** the sidecar starts with `MEMORIA_QMD_RANKER` unset
- **THEN** reranked searches are ordered by the cross-encoder model, as before

#### Scenario: Learned ranker without the vector index
- **WHEN** the sidecar starts with `MEMORIA_QMD_RANKER=learned` and `MEMORIA_QMD_VECTOR_INDEX=off`
- **THEN** it refuses to start with an error saying the learned ranker needs the vector index

### Requirement: The learned ranker orders plain reranked searches
With `MEMORIA_QMD_RANKER=learned`, a reranked search of a plain query with expansion off SHALL score its fused candidates with the bundled learned model, from the keyword and vector lists, fused ranks and query-to-chunk similarities the search already computed. Every hit's score SHALL lie in [0, 1]. Expanded searches, searches given typed sub-queries, and unreranked searches SHALL be unaffected.

#### Scenario: Unreranked search
- **WHEN** an unreranked search runs under `learned`
- **THEN** its results are those it has under `model`

### Requirement: The shortlist decides how much the model still orders
Under `learned`, with a shortlist of K greater than 0, the cross-encoder SHALL score only the learned ranker's top K, and those K SHALL come first in the cross-encoder's order, followed by the rest in learned order. With a shortlist of 0 no model SHALL be called, and the search SHALL not need a rerank worker.

#### Scenario: No shortlist
- **WHEN** a reranked plain unexpanded search runs with the learned ranker, shortlist 0, and no worker serving rerank
- **THEN** it returns hits in the learned order, makes no rerank call, and reports no `no_rerank`

#### Scenario: Shortlist
- **WHEN** a reranked plain unexpanded search runs with the learned ranker and shortlist 10 over 37 candidates
- **THEN** the cross-encoder is sent 10 passages, and those 10 hits come first

### Requirement: The learned ranker falls back to the model
When a search in a learned scope lacks the query embedding, when the vector index cannot answer chunk similarities, or when a candidate is missing from the recorded lists, the cross-encoder SHALL order that search as it does under `model`, and the sidecar SHALL log a warning naming the reason without the query or any path.

#### Scenario: Index still loading
- **WHEN** a reranked search arrives under `learned` while the vector index is still loading
- **THEN** the cross-encoder orders it and a warning says the vector index is not ready
