## ADDED Requirements

### Requirement: The rerank input mode is configured
`MEMORIA_QMD_RERANK_INPUT` SHALL choose what a reranked search sends the reranker: `shaped` or `qmd`, case-insensitive, with `shaped` when unset or empty. Any other value SHALL stop the sidecar from starting, with an error that names the allowed values. In `qmd` mode the reranker SHALL get QMD's own input: up to `candidateLimit` (default 40) candidates, each with its keyword-picked chunk as it is.

#### Scenario: Default mode
- **WHEN** the sidecar starts with `MEMORIA_QMD_RERANK_INPUT` unset
- **THEN** reranked searches use `shaped` input

#### Scenario: Unknown mode
- **WHEN** the sidecar starts with `MEMORIA_QMD_RERANK_INPUT` set to `short`
- **THEN** it refuses to start with an error naming `shaped` and `qmd`

### Requirement: Shaped input scores the head of the fused list and deeper vector hits
In `shaped` mode, when the request sets no `candidateLimit`, the reranker SHALL score the first 15 candidates in fused order, SHALL score a candidate in 16th to 30th place only when the search's vector retrieval returned that document, and SHALL score no candidate after 30th place. When the request sets `candidateLimit`, every candidate SHALL be scored.

#### Scenario: A deep keyword-only candidate
- **WHEN** a reranked search without `candidateLimit` has 40 candidates, and the one in 20th place was found by keyword search only
- **THEN** the reranker does not score it

#### Scenario: A deep vector candidate
- **WHEN** a reranked search without `candidateLimit` has 40 candidates, and the one in 20th place was also found by vector search
- **THEN** the reranker scores it

#### Scenario: Caller's own candidate limit
- **WHEN** a reranked search sets `candidateLimit` to 40 and has 40 candidates
- **THEN** the reranker scores all 40

### Requirement: Shaped input cleans each passage
In `shaped` mode each passage sent to the reranker SHALL have UUIDs and prefixed ids such as `toolu_…` replaced by `<id>`, hexadecimal strings of 16 or more digits by `<hex>`, and unbroken runs of 40 or more letters, digits, `+`, `/`, `=`, `_` or `-` by `<blob>`. Runs of four or more of one rule character SHALL be cut to three, runs of spaces and tabs to one space, and three or more line breaks to two. A hit's `snippet`, `line` and best chunk SHALL still come from the document's own text.

#### Scenario: An id in a passage
- **WHEN** a scored candidate's chunk names a session by its UUID
- **THEN** the reranker gets `<id>` in its place, and the hit's best chunk still holds the UUID

### Requirement: Unscored candidates follow the scored ones
In `shaped` mode a candidate that is not scored SHALL get a score of 0 and SHALL follow every scored candidate, in fused order.

#### Scenario: Order of unscored candidates
- **WHEN** a reranked search without `candidateLimit` leaves two candidates unscored
- **THEN** both come after every scored candidate, in their fused order, with a score of 0

#### Scenario: Unscored candidates and minScore
- **WHEN** a reranked search without `candidateLimit` sets `minScore` to 0.1
- **THEN** no candidate the reranker did not score is returned
