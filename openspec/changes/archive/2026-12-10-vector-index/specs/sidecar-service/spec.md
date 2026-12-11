## ADDED Requirements

### Requirement: The vector index mode is configured
`MEMORIA_QMD_VECTOR_INDEX` SHALL choose the vector index mode: `off`, `stock` or `exact`, case-insensitive, with `stock` when unset or empty. Any other value SHALL stop the sidecar from starting, with an error that names the allowed values.

#### Scenario: Default mode
- **WHEN** the sidecar starts with `MEMORIA_QMD_VECTOR_INDEX` unset
- **THEN** the vector index runs in `stock` mode

#### Scenario: Unknown mode
- **WHEN** the sidecar starts with `MEMORIA_QMD_VECTOR_INDEX` set to `fast`
- **THEN** it refuses to start with an error naming `off`, `stock` and `exact`

### Requirement: Vector search answers from an in-memory index
Unless the mode is `off`, the sidecar SHALL hold every vector of the index in memory outside the V8 heap, on a thread of its own, and SHALL answer the vector half of each search there instead of with QMD's sqlite-vec scan on the main thread. In `stock` mode the answer SHALL be QMD's own: the same files, order and fields, with scores within 1e-5. In `exact` mode each collection searched SHALL contribute its own nearest files, up to the search's limit.

#### Scenario: Same answer as QMD
- **WHEN** a search runs in `stock` mode over collections of more than and fewer than 20,000 chunks
- **THEN** its vector results are the files, order, fields and scores QMD's own vector search gives

#### Scenario: A collection outranked in the global list
- **WHEN** a search in `exact` mode names a collection of more than 20,000 chunks whose nearest chunks are not among the index's 30×limit nearest
- **THEN** its results still include that collection's nearest files

### Requirement: QMD's vector search answers when the index cannot
QMD's own vector search SHALL answer a search made while the vector index is still loading, made after it failed to load, made without a precomputed query embedding, or that fails on the index. Each failure SHALL be logged as a warning. Once the index has loaded, the sidecar SHALL log its vector count, the memory it holds and its load time.

#### Scenario: Searches during the load
- **WHEN** a search arrives while the index is still loading
- **THEN** QMD's own vector search answers it

#### Scenario: The index cannot load
- **WHEN** the vector index's thread fails to open the index
- **THEN** a warning is logged and QMD's own vector search answers every search

### Requirement: The vector index follows the index's writes
Before each search the vector index SHALL check whether the index has changed since its last look, through SQLite's `data_version` and `schema_version`. When it has, the vector index SHALL take in the vectors added and drop the ones deleted, and SHALL reread which documents are active in which collection, before answering. A schema change SHALL reload every vector. Each search, and the update before it, SHALL read one consistent snapshot.

#### Scenario: Embeddings land while serving
- **WHEN** another connection embeds a document's chunks after the vector index has loaded
- **THEN** the next search's vector results include those chunks

#### Scenario: A document is deleted or set inactive
- **WHEN** a document's vectors are deleted, or the document is set inactive, after the vector index has loaded
- **THEN** the next search's vector results leave it out, as QMD's do
