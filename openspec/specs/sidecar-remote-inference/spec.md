# sidecar-remote-inference Specification

## Purpose

This capability covers where the memoria-qmd sidecar runs model work. In `local` mode the QMD SDK runs the models in the sidecar's process. In `remote` mode a pool of memoria-worker processes serves embedding, reranking and query expansion over HTTP, and the sidecar routes calls, checks every worker response, farms out document embedding, sets aside documents a worker refuses, and degrades search when workers are down. The code is `sidecar/src/llm/` (`remote.ts`, `pool.ts`, `client.ts`, `validate.ts`, `expansion.ts`, `rerank-transport.ts`, `degraded-search.ts`, `embed-farm.ts`, `wire.ts`, `probe.ts`, `types.ts`), the LLM settings in `config.ts`, and the worker and cache routes in `routes.ts`. The worker process itself is outside this spec. Job queue mechanics and the dead-letter routes are in `sidecar-document-jobs`; `/ready` as a whole is in `sidecar-service`.

## Requirements

### Requirement: The LLM mode is local unless remote is chosen
`MEMORIA_QMD_LLM` SHALL accept `local` (the default) or `remote`, in any case, and SHALL refuse anything else at startup. In local mode the sidecar SHALL read no worker or config-file setting, so a stray worker variable cannot fail startup, and SHALL load none of the remote-mode code.

#### Scenario: Unknown mode
- **WHEN** `MEMORIA_QMD_LLM` is `gpu`
- **THEN** startup fails with `MEMORIA_QMD_LLM must be "local" or "remote"`

#### Scenario: Stray setting in local mode
- **WHEN** `MEMORIA_QMD_LLM` is unset and `MEMORIA_QMD_WORKER_URL` is malformed
- **THEN** the sidecar starts in local mode

### Requirement: Remote mode replaces the SDK's model surface
In remote mode the sidecar SHALL replace the SDK's model surface with the worker pool, so retrieval, fusion and caching stay inside QMD. `GET /workers` SHALL return `{ mode, workers }`, with `workers` empty in local mode.

#### Scenario: Workers in local mode
- **WHEN** `GET /workers` is called in local mode
- **THEN** `workers` is empty

### Requirement: The worker pool is configured in exactly one place
In remote mode the pool SHALL come from exactly one of: the `workers` list in the JSON file named by `MEMORIA_QMD_CONFIG_FILE`, the JSON list in `MEMORIA_QMD_WORKERS`, or the single URL in `MEMORIA_QMD_WORKER_URL` with its token in `MEMORIA_QMD_WORKER_TOKEN` or `MEMORIA_QMD_WORKER_TOKEN_FILE`. None, or more than one, SHALL stop startup. A worker named by `MEMORIA_QMD_WORKER_URL` SHALL be named by its host and port, which must fit in 64 characters.

#### Scenario: Pool in two places
- **WHEN** both `MEMORIA_QMD_WORKERS` and `MEMORIA_QMD_WORKER_URL` are set
- **THEN** startup fails, saying to set the workers in one place

#### Scenario: Single URL
- **WHEN** `MEMORIA_QMD_WORKER_URL` is `http://127.0.0.1:8383`
- **THEN** the pool holds one worker named `127.0.0.1:8383` with all three capabilities

### Requirement: Worker entries take a fixed set of keys
A worker list entry SHALL take only `name` (required, 1 to 64 letters, digits, dots, dashes or underscores, not `.` or `..`, unique), `url` (required), `tokenEnv`, `capabilities` (some of `embed`, `rerank`, `generate`, default all), `priority` (0 to 100000, default 100, lower preferred), `maxConcurrent` (1 to 256, default 4) and `availability` (`failureThreshold` 1 to 100, `backoffMs` 100 to 3600000, `maxBackoffMs` 100 to 86400000 and not below `backoffMs`).

#### Scenario: Entry with only a name and URL
- **WHEN** a worker entry gives only `name` and `url`
- **THEN** the worker serves `embed`, `rerank` and `generate`, with `priority` 100 and `maxConcurrent` 4

### Requirement: The config file takes only workers and queue settings
An unknown key anywhere in the file named by `MEMORIA_QMD_CONFIG_FILE` SHALL stop startup, naming it. The file SHALL take only `workers` and `queue`, and `queue` only `embedBatchBytes`, `embedConcurrency` (0 to 1024, default 0 meaning every free background slot) and `interactiveReserve` (0 to 255, default 1).

#### Scenario: Misspelt key
- **WHEN** a worker entry has `maxConcurent: 8`
- **THEN** startup fails, naming `maxConcurent` and listing the keys it takes

### Requirement: Worker addresses are checked and never quoted
Each worker URL SHALL be http or https, with no user name, password, query or fragment. A plain-http URL to a host other than loopback SHALL require `MEMORIA_QMD_ALLOW_HTTP_ON_PRIVATE_NETWORK`. Configuration errors SHALL never quote a URL or a token. `GET /workers` SHALL show each worker's host and port but no URL path.

#### Scenario: Credentials in the URL
- **WHEN** a worker URL is `http://user:pass@192.0.2.5:8383`
- **THEN** startup fails with a message that the URL must not contain credentials, without quoting it

### Requirement: Worker tokens are required, strong and named by variable
A worker token SHALL be required unless the worker is on loopback, and SHALL pass the same strength rules as the sidecar's secret. A list entry SHALL name the variable holding its token in `tokenEnv`, read from `<tokenEnv>_FILE` or `<tokenEnv>`; an entry holding `token` itself, or a `tokenEnv` ending in `_FILE`, SHALL stop startup. A worker token equal to `MEMORIA_QMD_SECRET` SHALL stop startup, naming the worker.

#### Scenario: Token reuse
- **WHEN** a worker's token equals the sidecar's secret
- **THEN** startup fails, saying the token for that worker is the sidecar's own secret

#### Scenario: Remote worker without a token
- **WHEN** a worker on `192.0.2.5` has no `tokenEnv`
- **THEN** startup fails, saying the token is required when the worker is not on loopback

### Requirement: Worker tokens are never exposed
A worker's token SHALL be sent only in the `Authorization` header of calls to that worker, redirects SHALL be refused rather than followed, and no log line, job record, `/ready` field or `GET /workers` entry SHALL contain it.

#### Scenario: Worker answers with a redirect
- **WHEN** a worker answers a call with a redirect
- **THEN** the sidecar does not follow it, and the token is not sent anywhere else

### Requirement: Workers are watched by heartbeat
Every `MEMORIA_QMD_WORKER_POLL_MS` (default 10000, 100 to 3600000), the sidecar SHALL read each worker's `GET /health` and `GET /capabilities` with a 5-second timeout. A failed or malformed answer SHALL mark the worker down. The health body SHALL be coerced to safe values: `status` of `busy` or `starting`, else `ok`; a role counts as loaded only when `models.<role>.loaded` is true; and a negative, non-numeric or infinite `queueDepth` counts as 0.

#### Scenario: Absurd queue depth
- **WHEN** a worker reports `queueDepth: -1000`
- **THEN** it is treated as 0

### Requirement: A worker's view reports its state and recent calls
A worker's view SHALL report `state` as `down`, `circuit_open`, `unknown` (no heartbeat yet), `starting`, `busy` or `up`, with its circuits, last heartbeat, calls in flight, queue depth, call count and the failed share of its last 100 calls.

#### Scenario: Worker stops answering
- **WHEN** a worker's `/health` times out
- **THEN** `GET /workers` shows it `down` and no new call goes to it

### Requirement: A worker must serve the configured model for each role
For each role a worker is configured for and offers, it SHALL report the exact model file configured for that role, compared without case, as the file name or QMD's cache name `hf_<owner>_<file>`. A worker reporting another model SHALL get no work in that role, with one warning logged, until a later check finds the right one, and its circuit SHALL not open for it. A role the worker does not offer SHALL be passed over without a warning.

#### Scenario: Wrong reranker
- **WHEN** a worker reports a rerank model other than the configured one
- **THEN** it gets no rerank calls, `rerankModelCompatible` is false, and it can still embed

### Requirement: Models are checked before first use and on every embed
A worker not yet checked by a heartbeat SHALL be asked `GET /capabilities` before its first call in a role. Every embed response SHALL name the index's embedding model, or be refused as `model_mismatch`. `GET /workers` SHALL report `embedModelCompatible`, `rerankModelCompatible` and `generateModelCompatible`, null until checked.

#### Scenario: Model swapped between heartbeats
- **WHEN** an embed response names a different model
- **THEN** its vectors are not written and the worker gets no further embedding until a check clears it

### Requirement: Calls are routed by load and fail over once
Among workers that are reachable, in rotation, configured and serving the role with its model loaded, and whose circuit for that role allows a call, the sidecar SHALL prefer one not busy, then the lowest load (calls in flight plus reported queue depth), then the lowest `priority`, then name. A failed call SHALL be retried once on a different worker.

#### Scenario: First worker fails
- **WHEN** a rerank call to worker A returns 503
- **THEN** it is retried once on worker B

### Requirement: Bad requests are not retried and exhausted pools fail clearly
A 400 or 413 from a worker SHALL not be retried and SHALL not count against the worker, until 5 in a row from one worker without a success. A 401 or 403 SHALL count as a failure. When no worker can serve the role, the call SHALL fail as `no_worker`; when every eligible worker stays full past the wait limit (5 seconds for search-time work, 600 seconds for background work), it SHALL fail as `saturated`.

#### Scenario: Bad request
- **WHEN** a worker answers 413 to an embedding batch
- **THEN** the call is not retried elsewhere and the worker's circuit is unchanged

### Requirement: Each worker has a circuit per role
Each worker SHALL have a circuit for `embed` (query vectors), `documents` (document embedding), `rerank` and `generate`. After `failureThreshold` consecutive failures (default 3) a circuit SHALL open, and calls for that role SHALL skip the worker without connecting. After `backoffMs` (default 5000) one trial call SHALL decide: success closes it, failure reopens it with the wait doubled up to `maxBackoffMs` (default 60000).

#### Scenario: Reranker failing
- **WHEN** three rerank calls in a row fail on one worker
- **THEN** its rerank circuit opens and its embedding still works

### Requirement: Circuits recover through heartbeat trials
A heartbeat SHALL make a circuit's trial call itself once the backoff has passed, so a role recovers without a search. A worker returning from being down SHALL get its trials at once. A good heartbeat alone SHALL not close a circuit. A call stopped by shutdown or by the search deadline SHALL not count against the worker.

#### Scenario: Recovery without traffic
- **WHEN** the backoff passes on an open circuit and no search arrives
- **THEN** the next heartbeat makes one small rerank call, and success closes the circuit

### Requirement: Search-time work takes priority over embedding
Rerank, expansion and query embedding SHALL be interactive, and document embedding and tokenizing SHALL be background. Interactive calls SHALL take free slots ahead of waiting background calls. On each worker, background work SHALL not use the last `interactiveReserve` slots (default 1), but SHALL always keep at least one. A call already running SHALL not be interrupted.

#### Scenario: Embedding fills a worker
- **WHEN** a worker with `maxConcurrent: 4` is embedding and a search needs a rerank
- **THEN** at most 3 embedding calls run there, and the rerank takes the fourth slot

#### Scenario: One-slot worker
- **WHEN** a worker has `maxConcurrent: 1`
- **THEN** it still accepts background embedding

### Requirement: Worker responses are validated before use
A worker response SHALL be read up to 64 MiB and refused as `invalid_response` beyond that, or when it is not JSON. Rerank results SHALL have one entry per distinct text, each index in range and not repeated, and each score between 0 and 1. An expansion SHALL be text of at most 16384 characters.

#### Scenario: Score out of range
- **WHEN** a worker returns a rerank score of 1.5
- **THEN** the response is refused as `invalid_response` and the call fails over

### Requirement: Embeddings are refused whole unless every vector is sound
Embeddings SHALL be refused whole, never clamped or padded, unless there is one per text, every vector is non-empty and of length `MEMORIA_QMD_EMBED_DIMENSIONS` (default 768; 0 pins it to the first response), every value is finite and survives a float32 cast without becoming infinite or zero, and no vector is all zeros. A query vector SHALL also match the length of the vectors already in the index.

#### Scenario: Wrong vector length
- **WHEN** a worker returns 512-length vectors and the index holds 768
- **THEN** the batch is refused and nothing is written

### Requirement: Token lists are bounded and worker error text is fixed
Token lists from a worker SHALL hold non-negative safe integers, no more than the text's UTF-8 bytes plus 16. Error text recorded from a worker call SHALL be built from fixed text, the status code and a short validated error code, never from the response body.

#### Scenario: Error body from a worker
- **WHEN** a worker call fails with a response body holding free text
- **THEN** the recorded error holds none of that text

### Requirement: Calls have deadlines
Per worker call, the deadlines SHALL be: document embedding 120 seconds, query embedding 10 seconds, rerank `MEMORIA_QMD_RERANK_TIMEOUT_MS` (default 20000, 100 to 110000), expansion 10 seconds, tokenize 15 seconds and status 5 seconds.

#### Scenario: Slow reranker
- **WHEN** a rerank call takes longer than 20 seconds
- **THEN** it fails as a timeout and the search returns unreranked results with `no_rerank`

### Requirement: One search has one budget
All of one search's worker calls, retries, slot waits and CPU fallback SHALL fit within `MEMORIA_QMD_SEARCH_DEADLINE_MS` (default 60000, 100 to 110000), and each call's deadline SHALL be cut to what is left. A call with no time left SHALL not be sent. Within one search, the same query vectors and expansion SHALL be fetched once, even when the search runs again without reranking.

#### Scenario: Budget spent
- **WHEN** a search's `MEMORIA_QMD_SEARCH_DEADLINE_MS` budget is spent before its next worker call
- **THEN** that call is not sent

### Requirement: Search degrades instead of failing when workers are down
When no worker can serve a role, search SHALL skip the step that needs it rather than fake it, and SHALL report `degraded: true` with `degradedReasons`. With no `rerank` worker, or when reranking fails mid-search, the search SHALL run without reranking, with rank-derived scores and `minScore` set to 0, and report `no_rerank`. Query vectors from the CPU fallback SHALL report `cpu_embedding`, and no query vectors at all SHALL report `no_vectors`.

#### Scenario: All workers down
- **WHEN** a reranked plain-query search runs with every worker down and no CPU fallback
- **THEN** it answers 200 with lexical results and `degradedReasons` including `no_expansion`, `no_rerank` and `no_vectors`

### Requirement: Search without expansion runs the query as given
With no `generate` worker, a plain query asked to expand SHALL run as plain `lex` and `vec` sub-queries, each kept only if QMD accepts it, falling back to the query's letters and digits as one `lex` sub-query, and SHALL report `no_expansion`. Expansion output with no usable line SHALL count as a failure and report `no_expansion`. No placeholder score or expansion SHALL reach QMD's `llm_cache`.

#### Scenario: Reranker recovers
- **WHEN** a search after an outage reaches a working reranker
- **THEN** its results are reranked for real, as no score from the outage was cached

### Requirement: The CPU fallback is limited and never downloads
With `MEMORIA_QMD_LLM_FALLBACK` on (the default), the sidecar SHALL embed query vectors and tokenize on its own CPU when no worker answers, and SHALL set `QMD_FORCE_CPU=1` for the process. It SHALL use only a model file already in QMD's cache under the name QMD gives it, and SHALL fail rather than download. A fallback call SHALL give up after 30 seconds or when the search's budget ends.

#### Scenario: No model on the host
- **WHEN** no worker answers and the embedding model is not in the cache
- **THEN** the search reports `no_vectors` and nothing is downloaded

### Requirement: The CPU fallback never embeds documents
Document chunks SHALL never be embedded on the CPU. Tokenizing SHALL not fall back for a 400 or 413, a saturated pool or shutdown. Fallback vectors of the wrong length SHALL be dropped.

#### Scenario: Document embedding during an outage
- **WHEN** no worker can embed and a reindex job runs
- **THEN** document chunks are not embedded on the CPU and the job waits

### Requirement: Readiness reports the worker pool
In remote mode `/ready` SHALL report `llm` with `mode`, `degraded`, `unavailable` (roles no worker can serve: `embed`, `rerank`, `generate`, and `documents` when query vectors work but document embedding does not), `workersUp` (reachable, in rotation, up or busy), `workersTotal`, `embedDisagreement` and `documentsSetAside`.

#### Scenario: Every worker drained
- **WHEN** an operator drains every worker
- **THEN** `llm.workersUp` is 0 and `/ready` reads `degraded`

### Requirement: Readiness follows recent worker evidence
In remote mode a role SHALL count as available only when some reachable worker has it loaded by its last heartbeat with that role's circuit closed. `models.loaded` and `resident` SHALL follow the same state, and `warmup.done` SHALL be true only while nothing is unavailable. Before any heartbeat every role SHALL read as unavailable.

#### Scenario: Only document embedding failing
- **WHEN** every worker's document circuit is open and query embedding works
- **THEN** `/ready` shows `status: "degraded"` and `llm.unavailable` contains `documents`

### Requirement: Operators can drain and enable workers
`POST /workers/{name}:drain` SHALL take a worker out of rotation, letting calls in flight finish, and `POST /workers/{name}:enable` SHALL put it back. Each SHALL answer `{ worker }` and change nothing when repeated. A drained worker SHALL keep its heartbeats but get no calls, trials or comparison probes, and SHALL show `drained: true`. Drain SHALL be held in memory only, so a restart puts every worker back.

#### Scenario: Drain before rotating a token
- **WHEN** `POST /workers/desktop:drain` is called while it has 2 calls in flight
- **THEN** those calls finish, no new ones go to it, and `GET /workers` shows `drained: true`

### Requirement: Drain and enable check the worker name
A name given to drain or enable SHALL match `^[\w.:\[\]-]{1,64}$` or get 400 `validation`, and a name not in the pool, as always in local mode, SHALL get 404 `unknown_worker`.

#### Scenario: Local mode
- **WHEN** `POST /workers/desktop:drain` is called in local mode
- **THEN** the response is 404 `unknown_worker`

### Requirement: Workers are compared on a fixed text and the result is only reported
When more than one worker in rotation serves embedding, the sidecar SHALL, at most once a minute during a heartbeat, ask each reachable, compatible worker to embed a fixed text and compare the vectors by cosine. When any pair is below 0.995, it SHALL name those workers in `llm.embedDisagreement` and in each one's `embedDisagrees`, and log a warning, and SHALL log again when they agree. It SHALL never take a worker out of service for this.

#### Scenario: Two builds of a model
- **WHEN** two workers embed the fixed text with cosine 0.98
- **THEN** both are named in `embedDisagreement`, and both keep serving

### Requirement: Cached model answers are tied to their workers
In remote mode, the cache key for rerank scores and expansions SHALL include a 12-character digest of the names, addresses and reported model files of the workers configured for that role, so replacing a worker cannot replay its answers. The embedding model SHALL keep its plain name, so stored vectors stay valid.

#### Scenario: Reranker replaced
- **WHEN** the worker configured for reranking is replaced by one at a different address
- **THEN** rerank scores cached from the old worker are not reused

### Requirement: Old cached answers are swept and can be purged
In remote mode, cached entries older than 7 days SHALL be deleted at startup and every hour, and a busy index SHALL only defer that, with a warning. In either mode, `POST /cache:purge` SHALL delete every cached rerank score and expansion and answer `{ entries }` with how many, or 503 `busy` when another process holds the index.

#### Scenario: Purge after a bad worker
- **WHEN** `POST /cache:purge` is called with 120 cached entries
- **THEN** the response is `{ "entries": 120 }` and the next search asks the workers again

### Requirement: Document embedding is farmed out in batches
In remote mode a job's embedding SHALL find the documents needing vectors, chunk them as the SDK does, and send batches of at most `MEMORIA_QMD_EMBED_BATCH_BYTES` (default 262144, 1024 to 16 MiB, or the file's `queue.embedBatchBytes`, not both) and 32 chunks, running as many batches at once as the workers have free background slots, capped by `queue.embedConcurrency` when set. A busy index or no worker SHALL return the job to waiting, not fail it.

#### Scenario: Many small chunks
- **WHEN** a job has 100 small chunks to embed with the default settings
- **THEN** no batch sent to a worker holds more than 32 chunks

### Requirement: Document embedding is written whole per document
A document's vectors SHALL be written in one transaction that replaces its old ones, so a kill or outage loses nothing, and old vectors stand until the new set is ready.

#### Scenario: Outage mid-job
- **WHEN** every worker goes down halfway through a job
- **THEN** documents already written keep their new vectors, the rest keep their old ones, and the job waits to retry

### Requirement: Force jobs redo what was embedded before them
A `force` job SHALL redo documents last embedded before it was accepted, and a resumed one SHALL skip what it already redid; asking again for a waiting force job SHALL reset its accept time. A force job over every collection SHALL first remove vectors of documents no longer in the index.

#### Scenario: Resumed force job
- **WHEN** a force job is resumed after it was interrupted
- **THEN** it skips the documents it already redid

### Requirement: A new vector length needs a force job over every collection
A new vector length SHALL drop every vector only in a force job over every collection holding a real vector of that length; any other job meeting a new length SHALL fail, changing nothing.

#### Scenario: New length without force
- **WHEN** `MEMORIA_QMD_EMBED_DIMENSIONS` is 1024, workers return 1024-length vectors, the index holds 768, and the job is not a force job over every collection
- **THEN** the job fails with a message explaining it takes a force embed with no collection, and no vector is dropped

### Requirement: A failed batch is retried and then narrowed to its document
A failed embedding batch SHALL be retried, up to 3 tries with backoff starting at 500 ms, unless refused with 400 or 413. Then a known-good text SHALL decide: if no worker can embed it, the job SHALL wait as an outage; otherwise the batch SHALL be split until the failing chunk is alone, costing only its document. When 5 or more documents fail one way and they outnumber every document ever embedded, the job SHALL stop and wait, setting nothing aside.

#### Scenario: One poisoned chunk
- **WHEN** one chunk in a batch of 32 is refused with 400 and every worker accepts the full-size test text
- **THEN** the other documents in the batch are written, that document is set aside, and the job ends `failed` with `embed.docsDeadLettered` of 1

### Requirement: A document is set aside only when the workers are shown to be fine
When an embedding run ends with failed documents, every worker SHALL be asked to embed a known-good text as long as the longest real chunk. If one refuses, nothing SHALL be set aside, and a job with refusals SHALL wait. If all accept, a refused document SHALL be set aside at once, and a document failing with a 5xx or timeout only after failing in 3 runs at least 10 minutes apart.

#### Scenario: Worker with too small a context
- **WHEN** a run ends with documents refused, and a worker refuses the full-size test text
- **THEN** no document is set aside and the job waits with a reason telling the operator to check the worker's context size and model

### Requirement: Set-aside documents wait until something changes
A set-aside document SHALL lose any vectors this build made, remain lexically searchable, and be skipped by later jobs until its content or path changes, the workers or the model change, 24 hours pass, a force job runs, or the set-asides are cleared. Documents that failed lately SHALL go last in the next run.

#### Scenario: Content changes after a set-aside
- **WHEN** a set-aside document's content changes
- **THEN** the next job tries to embed it again

### Requirement: Shutdown stops worker calls cleanly
When shutdown begins, no new worker call SHALL start, an embedding batch included, and heartbeats SHALL stop asking workers, so none is marked down. Calls in flight SHALL continue until the drain budget is spent, and then SHALL be aborted. A call refused or aborted by shutdown SHALL fail as `closing`, SHALL not count against the worker, and SHALL not trigger the CPU fallback. A job whose embedding is stopped this way SHALL be kept waiting for the next start.

#### Scenario: Embedding during SIGTERM
- **WHEN** SIGTERM arrives while a job is embedding
- **THEN** no further batch is sent, no worker's circuit opens, and the job is queued again at the next start
