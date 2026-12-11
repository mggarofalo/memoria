# sidecar-service Specification

## Purpose

This capability covers the memoria-qmd sidecar as a process and an HTTP service: its configuration, its secrets, the network boundary and bearer auth, request ids and logging, the error shape, the liveness, readiness and status routes, the checks it makes before it serves, and graceful shutdown. The code is `sidecar/src/main.ts`, `config.ts`, `secret-file.ts`, `app.ts`, `auth.ts`, `boundary.ts`, `errors.ts`, `shutdown.ts`, `sdk-check.ts`, `sqlite-busy.ts`, `version.ts`, the system routes in `routes.ts`, `openBackend` in `store.ts`, and `sidecar/openapi.json`. Search and document reads are in `sidecar-corpus-reads`, grep in `sidecar-grep`, writes and the job queue in `sidecar-document-jobs`, and worker-backed model calls in `sidecar-remote-inference`.

## Requirements

### Requirement: Configuration comes from environment variables with checked defaults
The sidecar SHALL read its configuration from environment variables at startup and SHALL refuse to start, exiting with code 1 and an error on stderr, when a value is out of range or malformed. Integer settings SHALL be whole numbers inside a fixed range, and an empty value SHALL mean the default. Boolean settings SHALL accept `1`, `true`, `yes`, `on`, `0`, `false`, `no` and `off`, in any case.

#### Scenario: Out-of-range integer
- **WHEN** the sidecar starts with `MEMORIA_QMD_PORT=70000`
- **THEN** it exits with code 1 and the error says `MEMORIA_QMD_PORT must be an integer between 1 and 65535`

#### Scenario: Blank host
- **WHEN** `MEMORIA_QMD_HOST` is set to whitespace
- **THEN** startup fails with `MEMORIA_QMD_HOST must not be empty`

### Requirement: Network and request settings have fixed defaults
The sidecar's network and request defaults SHALL be: `MEMORIA_QMD_HOST` `127.0.0.1`, `MEMORIA_QMD_PORT` `8282` (1 to 65535), `MEMORIA_QMD_BODY_LIMIT_BYTES` 16 MiB, `MEMORIA_QMD_MAX_DOCUMENT_BYTES` 2 MiB, `MEMORIA_QMD_HEADERS_TIMEOUT_MS` 10000, `MEMORIA_QMD_REQUEST_TIMEOUT_MS` 300000, `MEMORIA_QMD_MAX_CONNECTIONS` 1024, `MEMORIA_QMD_MAX_CONNECTIONS_PER_SOURCE` 64, and `MEMORIA_QMD_MAX_CONNECTIONS_PER_API_ADDRESS` 512.

#### Scenario: Defaults
- **WHEN** the sidecar starts on loopback with only a valid secret set
- **THEN** it listens on `127.0.0.1:8282` and accepts request bodies up to 16 MiB

### Requirement: Model, logging, shutdown and index settings have fixed defaults
The sidecar's other defaults SHALL be: `MEMORIA_QMD_KEEP_WARM` on, `MEMORIA_QMD_WARMUP` on, `MEMORIA_QMD_LOG_LEVEL` `info`, `MEMORIA_QMD_SHUTDOWN_DRAIN_MS` 10000 (0 to 600000), and `MEMORIA_QMD_LLM` `local`. `MEMORIA_QMD_DB_PATH` unset SHALL mean `$XDG_CACHE_HOME/qmd/index.sqlite`, or `~/.cache/qmd/index.sqlite` without `XDG_CACHE_HOME`.

#### Scenario: Default index path
- **WHEN** the sidecar starts with `MEMORIA_QMD_DB_PATH` unset and `XDG_CACHE_HOME` set to `/cache`
- **THEN** it opens the index at `/cache/qmd/index.sqlite`

### Requirement: Secrets may come from a private file
For a secret named `NAME`, such as `MEMORIA_QMD_SECRET`, the sidecar SHALL read it from the file named by `NAME_FILE` when that is set, or from `NAME` itself, and SHALL refuse to start when both are set. The file SHALL be a regular file of at most 4096 bytes, in UTF-8, holding one non-empty line, with surrounding whitespace ignored.

#### Scenario: Both forms set
- **WHEN** `MEMORIA_QMD_SECRET` and `MEMORIA_QMD_SECRET_FILE` are both set
- **THEN** startup fails with `Set only one of MEMORIA_QMD_SECRET and MEMORIA_QMD_SECRET_FILE`

#### Scenario: Trailing newline
- **WHEN** the secret file holds one line followed by a newline
- **THEN** the secret is that line without the newline

#### Scenario: Two lines or UTF-16
- **WHEN** the file holds two non-empty lines, or was written as UTF-16
- **THEN** startup fails, saying the file must hold one line or is not UTF-8

### Requirement: Secret files must be private and are never echoed
On a platform other than Windows, the sidecar SHALL refuse a secret file that grants any access to group or others, and the error SHALL suggest `chmod 600`. Error messages SHALL name the variable and the path and SHALL never include the file's content.

#### Scenario: File readable by others
- **WHEN** `MEMORIA_QMD_SECRET_FILE` names a file with mode 644 on Linux
- **THEN** startup fails with a message giving the mode `644` and `chmod 600`, and not the secret

### Requirement: The shared secret is required off loopback and must be strong
The sidecar SHALL refuse to start without `MEMORIA_QMD_SECRET` when `MEMORIA_QMD_HOST` is not a loopback address (`localhost`, `::1`, or `127.x.x.x`). Any secret given SHALL be at least 16 characters and SHALL be refused as too weak when it has fewer than 6 distinct characters, contains a placeholder word such as `changeme`, `example` or `password`, or is mostly runs of adjacent characters such as `abcd` or `qwer`. The refusal SHALL not repeat the secret.

#### Scenario: Routable bind without a secret
- **WHEN** the sidecar starts with `MEMORIA_QMD_HOST=0.0.0.0` and no secret
- **THEN** it exits with code 1, saying `MEMORIA_QMD_SECRET is required when binding to a non-loopback address`

#### Scenario: Placeholder secret
- **WHEN** `MEMORIA_QMD_SECRET` is `changeme-changeme-123`
- **THEN** startup fails with a "too weak" message that does not contain the secret

### Requirement: Loopback without a secret gets a random one
With no secret on loopback, the sidecar SHALL generate a random one for that run, log a warning, and print it only to an interactive stderr, so the service is never open without a secret.

#### Scenario: Loopback without a secret
- **WHEN** the sidecar starts on `127.0.0.1` with no secret
- **THEN** it starts, logs that it made its own secret, and every authenticated route refuses any token a client could know

### Requirement: Plain http off loopback needs an explicit opt-in
Because the sidecar serves plain http, it SHALL refuse to start when `MEMORIA_QMD_HOST` is not loopback unless `MEMORIA_QMD_ALLOW_HTTP_ON_PRIVATE_NETWORK` is true. The error SHALL say that the secret and transcripts would cross that link in clear and name the setting.

#### Scenario: Bind to all interfaces without the opt-in
- **WHEN** the sidecar starts with `MEMORIA_QMD_HOST=0.0.0.0`, a strong secret, and no opt-in
- **THEN** it exits with code 1 and the message names `MEMORIA_QMD_ALLOW_HTTP_ON_PRIVATE_NETWORK=1`

#### Scenario: Opted in
- **WHEN** the same start sets `MEMORIA_QMD_ALLOW_HTTP_ON_PRIVATE_NETWORK=1`
- **THEN** the sidecar starts and logs that bearer auth is enforced on every route except `/health` and `/openapi.json`

### Requirement: Requests from browsers and unknown host names are refused
Before checking auth, on every route including `/health`, the sidecar SHALL answer 403 `origin_forbidden` to any request that carries an `Origin` header. It SHALL answer 421 `host_not_allowed` when the `Host` header is missing or names a DNS name other than `localhost` or one listed in `MEMORIA_QMD_ALLOWED_HOSTS` (comma-separated, compared without case and without port). A `Host` that is an IPv4 or IPv6 address SHALL always pass. Refused requests SHALL not reach the index.

#### Scenario: Rebinding name
- **WHEN** a request with a valid bearer token arrives with `Host: evil.example.com`
- **THEN** the response is 421 with error `host_not_allowed` and a message naming `MEMORIA_QMD_ALLOWED_HOSTS`, and nothing is read or deleted

#### Scenario: Browser origin
- **WHEN** any request carries `Origin: http://localhost:8282`
- **THEN** the response is 403 with error `origin_forbidden`

#### Scenario: Address and listed name
- **WHEN** `MEMORIA_QMD_ALLOWED_HOSTS` is `memoria.lan` and requests arrive with `Host` of `192.0.2.20:8282`, `[::1]:8282` and `MEMORIA.LAN`
- **THEN** each passes the boundary check

### Requirement: Every route but two requires the bearer secret
Every route except `/health` and `/openapi.json` SHALL require `Authorization: Bearer <secret>`, with the scheme matched without case and the token compared in constant time. The token SHALL be the whole header value apart from surrounding space. A missing or wrong token SHALL get 401 with error `unauthorized`, message `Missing or invalid bearer token`, and header `WWW-Authenticate: Bearer realm="memoria-qmd"`.

#### Scenario: No token
- **WHEN** `GET /status` arrives without an `Authorization` header
- **THEN** the response is 401 with `WWW-Authenticate: Bearer realm="memoria-qmd"` and error `unauthorized`

#### Scenario: Scheme in another case
- **WHEN** the header is `bearer <secret>` with trailing spaces
- **THEN** the request is accepted

#### Scenario: Public routes
- **WHEN** `GET /health` or `GET /openapi.json` arrives with no token and an allowed host
- **THEN** each answers 200

### Requirement: Connections are bounded overall and per source address
The sidecar SHALL hold at most `MEMORIA_QMD_MAX_CONNECTIONS` connections, and SHALL close any connection that would give one source address more than `MEMORIA_QMD_MAX_CONNECTIONS_PER_SOURCE`. Addresses listed in `MEMORIA_QMD_API_ADDRESSES` SHALL get `MEMORIA_QMD_MAX_CONNECTIONS_PER_API_ADDRESS` instead.

#### Scenario: One peer opens too many connections
- **WHEN** one address holds 64 connections and opens another, with the defaults
- **THEN** the new connection is closed and other addresses can still connect

### Requirement: Slow clients are dropped and idle connections expire
A client SHALL be dropped when it does not finish its headers within `MEMORIA_QMD_HEADERS_TIMEOUT_MS` or its whole request within `MEMORIA_QMD_REQUEST_TIMEOUT_MS`. Idle keep-alive connections SHALL stay open for 72 seconds.

#### Scenario: Slow headers
- **WHEN** a client sends part of its headers and stops
- **THEN** its connection is dropped after 10 seconds, and other clients still get answers

### Requirement: Errors have one shape
Every error response SHALL be a JSON object `{ "error": "<code>", "message": "<text>" }`, with an optional `details`. Schema validation failures SHALL be 400 `validation` with the validator's errors in `details`. Any unexpected error SHALL be 500 `internal` with message `Internal error; see sidecar logs`, and its detail SHALL go only to the log.

#### Scenario: Unknown body field
- **WHEN** `POST /search` has a body with a field the schema does not define
- **THEN** the response is 400 with error `validation` and a `details` array

#### Scenario: Unexpected failure
- **WHEN** the index throws an error that is not about the request
- **THEN** the response is 500 `internal` and does not include the error's message

### Requirement: Other request errors map to fixed codes
Errors other than schema validation SHALL map as: a body over `MEMORIA_QMD_BODY_LIMIT_BYTES` to 413 `payload_too_large`, an unsupported content type to 415 `unsupported_media_type`, other malformed requests to 400 `bad_request`, and an unknown route to 404 `no_route` with a message naming the method and at most the first 200 characters of the path, without the query string. A 503 from the search or grep gate SHALL carry `Retry-After: 2`.

#### Scenario: Unknown route with a long path
- **WHEN** an authenticated `GET` asks for a 5000-character path no route serves
- **THEN** the response is 404 `no_route` and its body is under 500 bytes

### Requirement: Request ids and logs carry no caller-controlled content
The sidecar SHALL log JSON lines through pino at `MEMORIA_QMD_LOG_LEVEL`. It SHALL adopt a `request-id` header as the request id when it matches `^[A-Za-z0-9._:-]{1,128}$`, such as a W3C trace id, and SHALL otherwise generate a random UUID. After each response it SHALL log one line with the method, the route pattern (not the requested path), the status and the duration, and SHALL never log a query string or a requested path. The `authorization` header SHALL be redacted from any logged request.

#### Scenario: Trace id adopted
- **WHEN** a request carries `request-id: 00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01`
- **THEN** its log line has that value as `reqId`

#### Scenario: Forged id
- **WHEN** a request carries a `request-id` containing a line break
- **THEN** the logged `reqId` is a generated one, not the header

#### Scenario: Path not logged
- **WHEN** `DELETE /documents?collection=c&path=private-name.md` is served
- **THEN** the log shows route `/documents` and does not contain `private-name`

### Requirement: Liveness answers without touching the index
`GET /health` SHALL answer 200 with `{ "status": "ok", "version", "uptimeSeconds" }` without reading the index or the models. `version` SHALL come from a `VERSION` file beside the code when present, else from `git describe` of the checkout mapped to semver (a tag `v1.2.3` gives `1.2.3`; 5 commits after it gives `1.2.4-dev.5+g<sha>`), else `0.0.0-dev+unknown`.

#### Scenario: Released image
- **WHEN** the image was built with a `VERSION` file holding `1.4.0`
- **THEN** `GET /health` reports `"version": "1.4.0"`

#### Scenario: Development checkout after a tag
- **WHEN** the checkout is 5 commits past tag `v1.2.3` with no `VERSION` file
- **THEN** the version reads `1.2.4-dev.5+g` followed by the commit hash

### Requirement: Readiness reports the index, models, jobs and grep
`GET /ready` SHALL answer with `status`, `llm`, `version`, `uptimeSeconds`, `index` (`dbPath`, `totalDocuments`, `needsEmbedding`, `hasVectorIndex`), `models` (names, `loaded` per role, and `resident`), `warmup`, `metadata` (`documents`, `refreshedAt`), `sdk.patched` (always true), `jobs` (`pending`, `persistent`, `stuck`) and `grep` (`available`, `version`, `reason`).

#### Scenario: Fields of a readiness answer
- **WHEN** `GET /ready` answers
- **THEN** the body has `status`, `llm`, `version`, `uptimeSeconds`, `index`, `models`, `warmup`, `metadata`, `sdk.patched` set to true, `jobs` and `grep`

### Requirement: Readiness status follows the models, the LLM and the jobs
`status` on `GET /ready` SHALL be `degraded` when `llm.degraded` is true or a job is waiting to retry, else `ready` when every model is resident, else `warming`. With `requireModels=true` and models not resident, it SHALL answer 503 with the same body, and otherwise 200.

#### Scenario: Models still loading
- **WHEN** in local mode the models are not yet loaded and no job is stuck
- **THEN** `GET /ready` answers 200 with `status: "warming"`, and `GET /ready?requireModels=true` answers 503 with the same body

#### Scenario: A job waiting on a retry
- **WHEN** a reindex job has been deferred with an error
- **THEN** `status` is `degraded` and `jobs.stuck` gives its `reason` and `attempts`

### Requirement: Readiness counts are shared for two seconds
The index counts on `GET /ready` SHALL be computed once and shared by every caller for 2 seconds after they succeed. A failed count SHALL not be shared.

#### Scenario: Two probes in quick succession
- **WHEN** two `GET /ready` calls arrive within 2 seconds
- **THEN** the index is scanned for counts only once

### Requirement: Index status is QMD's own
`GET /status` SHALL return QMD's index status: `totalDocuments`, `needsEmbedding`, `hasVectorIndex`, `documentsSetAside`, and per collection its `name`, `path`, `pattern`, `documents` and `lastUpdated`. `needsEmbedding` SHALL not count documents set aside from embedding, which `documentsSetAside` counts instead, and SHALL never be negative.

#### Scenario: Documents set aside
- **WHEN** QMD reports 10 documents needing embedding and 3 are set aside
- **THEN** `GET /status` reports `needsEmbedding: 7` and `documentsSetAside: 3`

### Requirement: The contract is served and committed
`GET /openapi.json` SHALL return, without auth, the OpenAPI 3.1 document generated from the routes, at contract version `v1`, declaring bearer security for every route but `/health` and `/openapi.json`. The same document SHALL be committed as `sidecar/openapi.json`. The wildcard document route SHALL be published as `/docs/{reference}` and action routes as `/queue/jobs/{id}:retry`-style paths.

#### Scenario: Unauthenticated fetch
- **WHEN** a client with an allowed host calls `GET /openapi.json` with no token
- **THEN** it receives the OpenAPI document with `info.version` `v1`

### Requirement: Startup refuses an unsafe SDK or index
Before serving, the sidecar SHALL refuse to start, with an error that says why and what to do, when any of these holds: the installed QMD SDK lacks the sidecar's patches (the message names each missing fix and suggests `node scripts/patch-qmd.ts`); the index file does not exist; the index has `user_version` above 1 or a `vector_rows` table, as a newer QMD leaves it; or the index holds active documents for a collection with no record in `store_collections`.

#### Scenario: Index migrated by a newer QMD
- **WHEN** the index has `user_version` 2
- **THEN** the sidecar exits with code 1, saying the index was migrated by a newer QMD and the sidecar writes schema version 1

#### Scenario: Lost collection records
- **WHEN** the index holds active documents in collection `notes` and `store_collections` has no `notes` row
- **THEN** the sidecar exits naming `notes` and pointing to "Lost collection records" in the deployment docs

#### Scenario: Installed without the patch
- **WHEN** the SDK was installed with `npm ci --ignore-scripts`
- **THEN** the sidecar refuses to start and lists the missing fixes

#### Scenario: Missing index
- **WHEN** `MEMORIA_QMD_DB_PATH` names a file that does not exist
- **THEN** startup fails with `QMD index not found at <path>`

### Requirement: The startup schema check leaves the index alone
The startup schema check SHALL read the index file read-only, waiting up to 10 seconds for another process's write, before the SDK opens it. A refusal SHALL change nothing in the index.

#### Scenario: Refused index is untouched
- **WHEN** startup refuses an index whose `user_version` is 2
- **THEN** the index file is left unchanged

### Requirement: Startup repairs and prepares the index
On every start, in both LLM modes, the sidecar SHALL turn on SQLite `secure_delete` for the index, and SHALL delete `content_vectors` rows that have no matching `vectors_vec` row, logging how many when any were removed, so those documents embed again. It SHALL probe `rg` and, when it cannot run, log that `POST /grep` answers 501 and keep serving.

#### Scenario: Interrupted vector write
- **WHEN** the index holds 4 `content_vectors` rows with no vector
- **THEN** startup removes them and logs that 4 rows were removed

### Requirement: Local mode keeps the models warm
In local mode with `MEMORIA_QMD_KEEP_WARM` on, the sidecar SHALL turn off the SDK's idle model unload. In local mode with `MEMORIA_QMD_WARMUP` on, after it starts listening, it SHALL run one reranked query in the background and record the result in `warmup`; a warmup failure SHALL only be logged. In remote mode it SHALL skip the warmup.

#### Scenario: Warmup fails
- **WHEN** the warmup query throws in local mode
- **THEN** the sidecar keeps serving, and `/ready` shows `warmup.error` and `warmup.durationMs`

### Requirement: Index writes that can wait do not block on another process
Writes the sidecar can put off, such as the purge after a scan, the cache purge, the cache sweep, the vector repair and embedding writes, SHALL use a 250 ms SQLite busy timeout instead of the SDK's 120 seconds, and SHALL restore the previous timeout afterwards. A write that meets another process's lock SHALL fail fast and be retried later or reported, never wait on the event loop.

#### Scenario: Cache purge while an operator's qmd holds the index
- **WHEN** `POST /cache:purge` runs while another process holds a write lock
- **THEN** the response is 503 with error `busy` within about 250 ms, and other routes keep answering

### Requirement: Shutdown drains within a fixed budget
On SIGINT or SIGTERM the sidecar SHALL, once only: refuse new worker calls, stop accepting requests while those in flight continue, release debounced jobs and run queued jobs for up to `MEMORIA_QMD_SHUTDOWN_DRAIN_MS`, then keep any running job as queued for the next start, abort worker calls still in flight, give requests 1 more second to answer, wait up to 1 second for the job to stop, and close the index and the job store. It SHALL exit 0 when this completes.

#### Scenario: Jobs accepted just before stop
- **WHEN** SIGTERM arrives while a document's job is held by the debounce
- **THEN** the job runs during the drain and the process exits 0

#### Scenario: Nothing in flight
- **WHEN** SIGTERM arrives with no jobs and no requests
- **THEN** the process exits 0 without waiting out the drain budget

### Requirement: Shutdown that overruns exits 1
If shutdown has not finished `MEMORIA_QMD_SHUTDOWN_DRAIN_MS` plus 3 seconds after the signal, the sidecar SHALL log `shutdown did not finish in time` and exit 1.

#### Scenario: A step hangs
- **WHEN** closing the server never completes
- **THEN** the process logs `shutdown did not finish in time` and exits 1 about 13 seconds after the signal, with the defaults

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
