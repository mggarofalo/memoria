# inference-worker Specification

## Purpose

memoria-worker runs on a GPU host. It launches and supervises one `llama-server` per model role (embed, rerank, generate) and serves those models to the sidecar over a small authenticated HTTP API. The code is `worker/src/`, the install scripts are `worker/scripts/` and `deploy/windows/MemoriaService.psm1`, and the tests are `worker/test/` plus the install-script checks in `sidecar/test/install-scripts.test.ts`. How the sidecar picks, drains and calls workers belongs to the sidecar's own spec, and the container deployment belongs to the `deployment` spec.

## Requirements

### Requirement: Listener and process settings have fixed defaults
The worker SHALL read its configuration from environment variables at startup, with these defaults: `MEMORIA_WORKER_HOST` `127.0.0.1`, `MEMORIA_WORKER_PORT` `8383`, `MEMORIA_WORKER_LLAMA_SERVER` `llama-server`, `MEMORIA_WORKER_MODEL_DIR` `$XDG_CACHE_HOME/qmd/models` or else `~/.cache/qmd/models`, `MEMORIA_WORKER_GPU_LAYERS` `999`, and `MEMORIA_WORKER_WARMUP` on. An empty or whitespace value SHALL mean the default.

#### Scenario: Defaults
- **WHEN** the worker starts with none of its variables set
- **THEN** it binds `127.0.0.1:8383` with no token and serves embed, rerank and generate

#### Scenario: Empty value
- **WHEN** `MEMORIA_WORKER_PORT` is set to an empty string
- **THEN** the worker uses port 8383

### Requirement: Limit settings have fixed defaults
The worker SHALL use these defaults: `MEMORIA_WORKER_MAX_QUEUE` `256`, `MEMORIA_WORKER_BODY_LIMIT_BYTES` `33554432`, `MEMORIA_WORKER_MAX_BUFFERED_BYTES` `268435456`, `MEMORIA_WORKER_REQUEST_TIMEOUT_MS` `120000`, `MEMORIA_WORKER_BUSY_LOAD_PER_CORE` `0.9`, `MEMORIA_WORKER_BUSY_VRAM_FREE_MB` `0`, and `MEMORIA_WORKER_BUSY_ON_THERMAL` on.

#### Scenario: Limits unset
- **WHEN** none of the limit variables is set
- **THEN** a request body over 32 MiB gets 413, and a call to `llama-server` times out after 120 seconds

### Requirement: Roles get fixed ports and slot counts
`MEMORIA_WORKER_ROLES` SHALL default to `embed,rerank,generate`. Each role's child port SHALL be `MEMORIA_WORKER_LLAMA_BASE_PORT` (default `8384`) plus 0, 1 or 2 for embed, rerank and generate, whichever roles are enabled. `MEMORIA_WORKER_<ROLE>_PARALLEL` SHALL default to 4, 2 and 1 for embed, rerank and generate, within 1 to 64.

#### Scenario: All roles
- **WHEN** no role variables are set
- **THEN** the embed, rerank and generate servers use ports 8384, 8385 and 8386

#### Scenario: A role keeps its port
- **WHEN** `MEMORIA_WORKER_ROLES` is `rerank`
- **THEN** only the rerank server is configured, and it still uses port 8385

### Requirement: Invalid settings stop startup
The worker SHALL refuse to start when a number is outside its range or is not an integer where one is needed, when a boolean is not one of `1/true/yes/on` or `0/false/no/off`, when a role name is unknown, or when the role list is empty. The error SHALL name the variable.

#### Scenario: Bad port or boolean
- **WHEN** `MEMORIA_WORKER_PORT` is `99999`, or `MEMORIA_WORKER_WARMUP` is `perhaps`
- **THEN** startup fails with a message naming that variable

#### Scenario: Bad roles
- **WHEN** `MEMORIA_WORKER_ROLES` is `embed,transcribe`, or is ` , `
- **THEN** startup fails with `MEMORIA_WORKER_ROLES has an unknown role "transcribe"`, or with "must name at least one role"

### Requirement: Startup failures exit with status 1 and name the setting
When configuration or model resolution fails, the worker SHALL print the error message to stderr and exit with status 1. The message SHALL name the setting or path involved and SHALL NOT contain the token's value.

#### Scenario: Wildcard bind with a token
- **WHEN** the worker starts with `MEMORIA_WORKER_HOST=0.0.0.0` and a valid token
- **THEN** it exits with status 1, stderr names `MEMORIA_WORKER_HOST`, and stderr does not contain the token

#### Scenario: Missing model directory
- **WHEN** `MEMORIA_WORKER_MODEL_DIR` names a directory that does not exist and a role needs a model from it
- **THEN** the worker exits with status 1 and stderr says the model directory "cannot be read", before any `llama-server` is launched

### Requirement: The worker binds only a literal loopback or private address
`MEMORIA_WORKER_HOST` SHALL be a literal loopback address (`localhost`, `::1`, any `127.x.x.x`), a private IPv4 address (`10/8`, `172.16/12`, `192.168/16`, `169.254/16`) or a private or link-local IPv6 address (`fc00::/7`, `fe80::/10`). Wildcards, public addresses and host names SHALL be refused at startup.

#### Scenario: Private address accepted
- **WHEN** `MEMORIA_WORKER_HOST` is `192.168.1.20` with a valid token and the plain-http opt-in
- **THEN** the worker accepts the address

#### Scenario: Public address or name refused
- **WHEN** `MEMORIA_WORKER_HOST` is `0.0.0.0`, `8.8.8.8` or `gpu.example.com`
- **THEN** startup fails with "MEMORIA_WORKER_HOST must be a loopback or private LAN address"

### Requirement: Binding beyond loopback needs an explicit plain-http opt-in
The worker serves plain http. When `MEMORIA_WORKER_HOST` is not loopback, startup SHALL fail unless `MEMORIA_WORKER_ALLOW_HTTP_ON_PRIVATE_NETWORK` is `1`, `true`, `yes` or `on`. The error SHALL tell the operator to set `MEMORIA_WORKER_ALLOW_HTTP_ON_PRIVATE_NETWORK=1` only on a link nobody else can read.

#### Scenario: Tunnel address without the opt-in
- **WHEN** the worker starts with `MEMORIA_WORKER_HOST=10.0.0.3`, a valid token, and no opt-in
- **THEN** it exits with status 1 and the message contains `MEMORIA_WORKER_ALLOW_HTTP_ON_PRIVATE_NETWORK=1`

#### Scenario: Loopback needs no opt-in
- **WHEN** the worker starts on `127.0.0.1` without the opt-in
- **THEN** it starts normally

### Requirement: A token is required off loopback
The token SHALL come from `MEMORIA_WORKER_TOKEN` or from the file named by `MEMORIA_WORKER_TOKEN_FILE`. When the bind address is not loopback, startup SHALL fail without a token, with "MEMORIA_WORKER_TOKEN is required when binding a LAN address". On loopback with no token, the worker SHALL serve without authentication.

#### Scenario: LAN bind without a token
- **WHEN** `MEMORIA_WORKER_HOST` is `192.168.1.20` and no token is set
- **THEN** startup fails with "MEMORIA_WORKER_TOKEN is required when binding a LAN address"

#### Scenario: Loopback without a token
- **WHEN** the worker runs on `127.0.0.1` with no token
- **THEN** requests without an `Authorization` header are served

### Requirement: A token must be strong
Any token that is set, on any address, SHALL be at least 16 characters long and SHALL hold at least 6 distinct characters. It SHALL NOT contain a placeholder word such as `changeme`, `example`, `your-token` or `password`. It SHALL NOT be three quarters or more made of runs of 4 or more consecutive characters or adjacent keyboard keys.

#### Scenario: Short token
- **WHEN** `MEMORIA_WORKER_TOKEN` is `short-secret`
- **THEN** startup fails with "at least 16 characters", and stderr does not contain `short-secret`

#### Scenario: Placeholder or pattern
- **WHEN** the token contains `changeme`, or is `abcdefghijklmnopqrst`
- **THEN** startup fails with "MEMORIA_WORKER_TOKEN is too weak"

### Requirement: A token file holds one private line
When `MEMORIA_WORKER_TOKEN_FILE` is set, the worker SHALL read the token from that file at startup. Setting both it and `MEMORIA_WORKER_TOKEN` SHALL be refused with "Set only one of MEMORIA_WORKER_TOKEN and MEMORIA_WORKER_TOKEN_FILE". The file SHALL be a regular file of at most 4096 bytes, holding one line of UTF-8, with surrounding whitespace ignored. Errors SHALL name the variable and the path and SHALL NOT contain the file's content.

#### Scenario: Two lines
- **WHEN** the token file holds a valid token followed by a second line
- **THEN** startup fails with a message saying the file "must hold one line", without the token

#### Scenario: Missing, empty, oversized or UTF-16 file
- **WHEN** the file does not exist, is empty, is larger than 4096 bytes, is a directory, or was written as UTF-16
- **THEN** startup fails with "cannot read", "is empty", "is larger than 4096 bytes", "is not a file" or "is not UTF-8" respectively

### Requirement: A token file others can read is refused
Outside Windows, the worker SHALL refuse a token file that has any group or other permission bits set. The error SHALL name the file's mode and give the command `chmod 600 "<path>"`. On Windows, where mode bits carry no ACL, the worker SHALL skip this check.

#### Scenario: Readable by others
- **WHEN** the token file has mode 644 on macOS or Linux
- **THEN** startup fails with a message naming mode `644` and the fix `chmod 600 "<path>"`

#### Scenario: Private file
- **WHEN** the token file has mode 600 and holds a valid token and a trailing newline
- **THEN** the worker accepts the token

### Requirement: Model files are found by name in the model directory
For each role it launches, the worker SHALL use `MEMORIA_WORKER_<ROLE>_MODEL` as the model path when set, and otherwise find the role's default file in the model directory. The default files SHALL be `Qwen3-Embedding-0.6B-Q8_0.gguf`, `Qwen3-Reranker-0.6B.Q8_0.gguf` and `qmd-query-expansion-1.7B-q4_k_m.gguf` for embed, rerank and generate. The reported model file SHALL be the explicit path's base name, or the default file name.

#### Scenario: Explicit path
- **WHEN** `MEMORIA_WORKER_RERANK_MODEL` is `/models/custom.gguf`
- **THEN** the rerank server loads that path, and the reported rerank file is `custom.gguf`

#### Scenario: Missing model
- **WHEN** no entry in the model directory matches the generate role's file
- **THEN** startup fails with "Model qmd-query-expansion-1.7B-q4_k_m.gguf is not in <dir>"

### Requirement: Model lookup accepts QMD's cache names
A directory entry SHALL match a model file when its name, compared without case, equals the file name or ends with `_` plus the file name. This covers QMD's `hf_<owner>_<file>` cache names. Partial downloads, which carry a further suffix, SHALL NOT match. When several entries match, the first in sorted order SHALL win.

#### Scenario: QMD cache name
- **WHEN** the model directory holds `hf_Qwen_Qwen3-Embedding-0.6B-Q8_0.gguf`
- **THEN** the embed role uses that file

#### Scenario: Partial download
- **WHEN** the only candidate is `hf_tobil_qmd-query-expansion-1.7B-q4_k_m.gguf.ipull`
- **THEN** the generate model is reported missing

### Requirement: A role can use an already-running llama-server
When `MEMORIA_WORKER_<ROLE>_URL` is set, the worker SHALL use that server for the role instead of launching one, and SHALL need no model file for it. The URL SHALL be `http` or `https`, SHALL contain no user name or password, and SHALL point at a literal loopback or private address. Otherwise startup SHALL fail with an error naming the variable.

#### Scenario: Accepted external URL
- **WHEN** `MEMORIA_WORKER_EMBED_URL` is `http://127.0.0.1:9000`
- **THEN** no embed server is launched, and embed calls go to that address

#### Scenario: Refused external URL
- **WHEN** `MEMORIA_WORKER_EMBED_URL` is `http://user:pw@127.0.0.1:9000`, `ftp://10.0.0.5/`, or `http://203.0.113.5:9000`
- **THEN** startup fails with a message naming `MEMORIA_WORKER_EMBED_URL`

### Requirement: An external server is authenticated and watched but never restarted
Calls to an external server SHALL carry `MEMORIA_WORKER_<ROLE>_API_KEY` as a bearer token when it is set. The worker SHALL check the server's readiness with `GET /health`. When a ready external server stops answering, the worker SHALL mark it not loaded and keep watching it, and SHALL never try to restart it.

#### Scenario: API key
- **WHEN** `MEMORIA_WORKER_EMBED_URL` and `MEMORIA_WORKER_EMBED_API_KEY=k` are set
- **THEN** each embed call sends `Authorization: Bearer k`

### Requirement: Browser-shaped requests are refused before authentication
Before checking the token, the worker SHALL refuse any request that carries an `Origin` header with 403 and error `origin_forbidden`. It SHALL refuse a request whose `Host` name, without its port, is neither an IP address, nor `localhost`, nor a name in the comma-separated `MEMORIA_WORKER_ALLOWED_HOSTS`, with 421 and error `host_not_allowed`. Host names SHALL be compared without case.

#### Scenario: Hostile host name
- **WHEN** a request with a valid token arrives with `Host: evil.example.com`
- **THEN** the worker answers 421 with error `host_not_allowed`

#### Scenario: Any Origin
- **WHEN** a request arrives with `Host: 127.0.0.1:8383` and `Origin: https://evil.example.com`
- **THEN** the worker answers 403 with error `origin_forbidden`

#### Scenario: IP address or localhost
- **WHEN** a request arrives with `Host: 192.168.1.30:8383` or `Host: localhost:8383`
- **THEN** it passes this check

### Requirement: Every route requires the bearer token when one is set
When a token is configured, every route, including `/health`, `/capabilities` and unknown paths, SHALL require `Authorization: Bearer <token>`. The scheme SHALL match without case, surrounding whitespace SHALL be ignored, and the rest of the header SHALL equal the token exactly. The comparison SHALL take constant time.

#### Scenario: Lower-case scheme
- **WHEN** `GET /health` is sent with `authorization: bearer <token>`
- **THEN** the answer is 200

#### Scenario: Trailing content
- **WHEN** the header is the right token followed by a newline and more text
- **THEN** the request is refused

### Requirement: A refused token gets one fixed answer
A missing or wrong token SHALL get 401 with header `www-authenticate: Bearer realm="memoria-worker"` and body `{"error":"unauthorized","message":"Missing or invalid bearer token"}`, whatever the route or method.

#### Scenario: Wrong or malformed credentials
- **WHEN** `GET /health`, `GET /nope` or `POST /v1/embed` is sent with no header, a wrong token, the bare token, or `Basic <token>`
- **THEN** each answer is 401 with that header and body, and none repeats the token

### Requirement: Request bodies must be declared JSON objects
Every `POST` route SHALL require a `Content-Type` of `application/json`, with optional parameters, compared without case, or answer 415 `unsupported_media_type`. A body that is not JSON SHALL get 400 `invalid_json`, and one that is not a JSON object SHALL get 400 `invalid_body`. Unknown paths and wrong methods SHALL get 404 `no_route`.

#### Scenario: Not declared JSON
- **WHEN** `POST /v1/embed` is sent with `Content-Type: text/plain` or `application/x-www-form-urlencoded`
- **THEN** the answer is 415 with error `unsupported_media_type`

#### Scenario: Declared with parameters
- **WHEN** the content type is `application/json; charset=utf-8` or `APPLICATION/JSON`
- **THEN** the body is accepted

#### Scenario: Bad JSON or unknown route
- **WHEN** the body is `{not json`, or the path is `POST /v1/transcribe`
- **THEN** the answer is 400 `invalid_json`, or 404 `no_route`

### Requirement: Error bodies are fixed and repeat no content
Every error SHALL have the shape `{"error":"<code>","message":"<fixed text>"}`. Error bodies SHALL never repeat request content or `llama-server` output.

#### Scenario: Validation error
- **WHEN** `POST /v1/embed` is sent with `{"texts":[1]}`
- **THEN** the body is `{"error":"invalid_body","message":"texts must be a list of 1 to 256 strings"}`

### Requirement: Request bodies are size-limited without breaking the connection
A body larger than `MEMORIA_WORKER_BODY_LIMIT_BYTES` SHALL get 413 `payload_too_large`. A client still sending a body when it is turned away SHALL still receive the answer, and its keep-alive connection SHALL stay usable. A client that keeps sending past the body limit after being turned away SHALL have its connection closed.

#### Scenario: Oversized body
- **WHEN** the body limit is 1024 bytes and `POST /v1/tokenize` carries 4 KB
- **THEN** the answer is 413

#### Scenario: Turned away mid-body
- **WHEN** a client is refused while it is still sending a body within the limit
- **THEN** it reads the refusal, and a second request on the same connection is answered

### Requirement: The embed route returns vectors with the model that made them
`POST /v1/embed` SHALL take `{"texts": [...]}` with 1 to 256 strings and return `{"embeddings": [[...], ...], "model": "<embed model file>"}`, with one vector per text in input order. Each text over 2048 tokens SHALL be cut to its first 2044 tokens. Each text SHALL be sent as tokens with the model's start and end tokens added, so that text resembling a control token stays text.

#### Scenario: Valid request
- **WHEN** `POST /v1/embed` is sent with `{"texts":["a","b"]}`
- **THEN** the answer is 200 with two vectors in that order and `model` set to the embed file name

#### Scenario: Invalid texts
- **WHEN** `texts` is missing, empty, holds a non-string, or has 257 entries
- **THEN** the answer is 400 with error `invalid_body`

### Requirement: The rerank route scores documents against a query
`POST /v1/rerank` SHALL take a non-empty `query` string and 1 to 1000 `documents` strings. It SHALL return `{"results": [{"index": i, "score": s}, ...], "transport": "llama-server-qmd-tokens"}`, with one result per document in input order. Each document SHALL be cut to 4096 tokens less 512 for the template less the query's tokens. A query that leaves no room SHALL get 400 `query_too_long`.

#### Scenario: Scores align with documents
- **WHEN** `llama-server` returns its results out of order
- **THEN** each score is still placed at its document's index

#### Scenario: Invalid rerank request
- **WHEN** `query` is missing or empty, or `documents` is empty
- **THEN** the answer is 400 with error `invalid_body`

### Requirement: Rerank scores are the reranker's yes share
Each rerank score SHALL be P(yes) / (P(yes) + P(no)) from the reranker's next-token probabilities, between 0 and 1. A yes or no missing from the returned candidates SHALL take the lowest listed probability. A probability outside 0 to 1 SHALL get 502 `rerank_score_out_of_range`, and a result listing neither yes nor no SHALL get 502 `upstream_invalid`.

#### Scenario: Raw logits from the server
- **WHEN** `llama-server` reports values outside 0 to 1
- **THEN** the answer is 502 with error `rerank_score_out_of_range`

#### Scenario: Only yes listed
- **WHEN** a result lists yes at 0.6 and no is absent, with 0.01 the lowest listed probability
- **THEN** the score is 0.6 / 0.61

### Requirement: The complete route generates text through the chat template
`POST /v1/complete` SHALL take a non-empty `prompt` string and return `{"text": "<completion>"}`. It SHALL accept an optional `system` string and an optional `grammar` string of at most 16384 bytes. It SHALL accept optional numbers `maxTokens` (1 to 8192), `temperature` (0 to 5), `topK` (0 to 1000), `topP` (0 to 1), `minP` (0 to 1), `repeatLastN` (-1 to 8192) and `presencePenalty` (-2 to 2). Only the options given SHALL be forwarded.

#### Scenario: Oversized grammar
- **WHEN** `grammar` is 17 KiB
- **THEN** the answer is 400 with error `grammar_too_large`, and nothing reaches `llama-server`

#### Scenario: Out-of-range option
- **WHEN** `temperature` is `99` or `grammar` is a number
- **THEN** the answer is 400 with error `invalid_body`

### Requirement: Tokenize routes use the embedding model's tokenizer
`POST /v1/tokenize` SHALL take `{"text": "<string>"}` and return `{"tokens": [...]}`. `POST /v1/tokenize-batch` SHALL take 1 to 256 strings as `texts` and return one token list per text, in order. `POST /v1/detokenize` SHALL take up to 1,000,000 non-negative integer `tokens` and return `{"text": "<string>"}`. All three SHALL use the embed role's server and treat control-token text as plain text.

#### Scenario: Batch in order
- **WHEN** `POST /v1/tokenize-batch` is sent with `{"texts":["ab","c",""]}`
- **THEN** it returns three token lists in that order, the last one empty

#### Scenario: Invalid tokens
- **WHEN** `POST /v1/detokenize` is sent with `{"tokens":[-1]}` or `{"tokens":"abc"}`
- **THEN** the answer is 400 with error `invalid_body`

### Requirement: Unserved and loading roles are refused before the body is read
A route whose role this worker does not serve SHALL get 501 `not_served`. A route whose role's model is not loaded yet SHALL get 503 `model_not_ready`. Both SHALL be decided before the body is read. Embed, tokenize, tokenize-batch and detokenize belong to the embed role, rerank to the rerank role, and complete to the generate role.

#### Scenario: Role not served
- **WHEN** the worker serves only rerank and receives `POST /v1/embed`
- **THEN** the answer is 501 with error `not_served`

#### Scenario: Model still loading
- **WHEN** the embed server has not yet reported ready and `POST /v1/embed` arrives
- **THEN** the answer is 503 with error `model_not_ready`
- **AND** the same request succeeds once the model loads

### Requirement: Each role's concurrency and queue are limited
Each role SHALL run at most its `MEMORIA_WORKER_<ROLE>_PARALLEL` requests at once, and further requests SHALL wait in arrival order. When a role's slots are full and `MEMORIA_WORKER_MAX_QUEUE` requests already wait, a new request SHALL get 503 `overloaded` before its body is read. A failed request SHALL free its slot.

#### Scenario: Full queue
- **WHEN** `MEMORIA_WORKER_MAX_QUEUE` is 0, every embed slot is busy, and a large `POST /v1/embed` arrives
- **THEN** the answer is 503 with error `overloaded`, without the body being read

### Requirement: Buffered request memory is capped
Request bodies held in memory across all requests SHALL be capped at `MEMORIA_WORKER_MAX_BUFFERED_BYTES`. Past it, a request SHALL get 503 `overloaded` with the message "Too much request data is waiting". A request's bytes SHALL count until its answer is sent, including its wait in a queue.

#### Scenario: Buffered memory cap
- **WHEN** the cap is 2048 bytes and one request carries 3000 bytes
- **THEN** it gets 503 `overloaded`, and later requests of 1200 bytes each succeed one after another

### Requirement: Calls to llama-server are bounded
Calls to `llama-server` SHALL refuse redirects, SHALL time out after `MEMORIA_WORKER_REQUEST_TIMEOUT_MS`, and SHALL stop reading a response past 64 MiB. A 400, 413 or 422 from `llama-server` SHALL become 400 `upstream_rejected`, since it refuses the input rather than showing a broken server.

#### Scenario: Server rejects the input
- **WHEN** `llama-server` answers a call with HTTP 400 and its own error text
- **THEN** the worker answers 400 `upstream_rejected`, and the body does not contain that text

### Requirement: Upstream failures map to fixed codes
A `llama-server` that does not answer SHALL give 502 `upstream_unavailable`. Another non-2xx status SHALL give 502 `upstream_error`, a response over 64 MiB 502 `upstream_too_large`, and a malformed or misaligned response 502 `upstream_invalid`. Any other failure SHALL give 500 `internal` with the message "Internal error; see worker logs".

#### Scenario: Wrong number of embeddings
- **WHEN** `llama-server` returns fewer vectors than texts sent
- **THEN** the worker answers 502 `upstream_invalid`

#### Scenario: Server down
- **WHEN** the embed server is unreachable during a call
- **THEN** the worker answers 502 `upstream_unavailable`, with a message that names the role only

### Requirement: The health route reports models and load
`GET /health` SHALL return `status`, `busyReasons`, `version`, `models`, `inFlight`, `queueDepth`, `vram`, `loadPerCore` and `cpuSpeedLimit`. `models` SHALL hold, per served role, `file`, `state` (`starting`, `ready`, `backoff` or `stopped`), `loaded` and `restarts`. `status` SHALL be `starting` while any served model is not loaded, else `busy` when a busy reason applies, else `ok`. Busy SHALL NOT stop the worker serving.

#### Scenario: Models loading
- **WHEN** a model is still loading
- **THEN** `status` is `starting` and that model shows `loaded: false`

#### Scenario: Busy keeps serving
- **WHEN** `status` is `busy`
- **THEN** `POST /v1/tokenize` still returns 200

### Requirement: Busy reasons follow the machine's readings
Busy reasons SHALL be `load` when one-minute load per core exceeds `MEMORIA_WORKER_BUSY_LOAD_PER_CORE`, `thermal` when macOS reports a CPU speed limit below 100 and `MEMORIA_WORKER_BUSY_ON_THERMAL` is on, and `vram` when free VRAM is below `MEMORIA_WORKER_BUSY_VRAM_FREE_MB`. A threshold of 0 SHALL disable its reason. A missing reading SHALL be null and never a reason.

#### Scenario: Busy machine
- **WHEN** load per core is 2 and the CPU speed limit is 70, with defaults
- **THEN** `status` is `busy` and `busyReasons` is `["load","thermal"]`

#### Scenario: Missing readings
- **WHEN** `nvidia-smi` is absent
- **THEN** `vram` is null and no `vram` reason is given

### Requirement: Machine readings are platform-specific and cached
Load per core SHALL be null on Windows. VRAM SHALL come from `nvidia-smi`, summed over GPUs, off macOS, and from system memory, marked `unified`, on macOS. The CPU speed limit SHALL come from `pmset -g therm` on macOS and be null elsewhere. Readings SHALL be cached for 5 seconds, and a probe command SHALL be killed after 3 seconds and count as failed.

#### Scenario: Repeated polls
- **WHEN** `/health` is polled twice within 5 seconds
- **THEN** the probe commands run once

### Requirement: The capabilities route lists what this worker serves
`GET /capabilities` SHALL return `operations`, the operations of every served role (`embed`, `tokenize`, `detokenize` for embed; `rerank` for rerank; `complete` for generate). It SHALL return `models`, with `embed`, `rerank` and `generate` file names or null for unserved roles, and `rerankTransport`, which is `llama-server-qmd-tokens`.

#### Scenario: Rerank-only worker
- **WHEN** `MEMORIA_WORKER_ROLES` is `rerank`
- **THEN** `operations` is `["rerank"]` and `models.embed` is null

### Requirement: Launched llama-servers bind loopback with QMD's context sizes
For each role without an external URL, the worker SHALL launch `llama-server` with `--host 127.0.0.1`, the role's port, `--n-gpu-layers` set to `MEMORIA_WORKER_GPU_LAYERS`, `--parallel` set to the role's slots, `--ctx-size` set to the per-slot context times slots, and `--cache-ram 0`. Per-slot context SHALL be 2048 for embed, 4096 for rerank and 2048 for generate. Embed SHALL add `--embeddings`, rerank SHALL NOT use `--reranking`, and generate SHALL add `--jinja`.

#### Scenario: Embed flags
- **WHEN** embed runs with 2 slots on port 9001 and 999 GPU layers
- **THEN** its arguments include `--host 127.0.0.1 --port 9001 --n-gpu-layers 999 --parallel 2 --ctx-size 4096` and `--embeddings`

#### Scenario: Rerank flags
- **WHEN** rerank runs with 2 slots
- **THEN** `--ctx-size` is 8192, `--ubatch-size` is 4096, and `--reranking` is absent

### Requirement: Launched servers get a private environment
The child environment SHALL drop every variable whose name starts with `MEMORIA_` or `LLAMA_`, compared without case. It SHALL add a new random `LLAMA_API_KEY` and a random `LLAMA_ARG_ALIAS` nonce at every start. Neither the worker's token nor the child's key SHALL appear on the command line. Every call to a launched server SHALL carry that start's key. The child's stdout SHALL be discarded and its stderr SHALL never be logged.

#### Scenario: Child environment
- **WHEN** the worker runs with `MEMORIA_WORKER_TOKEN`, `LLAMA_ARG_HOST=0.0.0.0` and `CUDA_VISIBLE_DEVICES=0` set
- **THEN** the child sees `CUDA_VISIBLE_DEVICES` but neither of the other two

#### Scenario: Key required
- **WHEN** a call reaches a launched server without that start's key
- **THEN** the server refuses it

### Requirement: A launched server is ready only when it proves it is this worker's child
The worker SHALL poll a launched server every 500 ms while starting with an authenticated `GET /props`. It SHALL mark the server ready only when `model_alias` equals that start's nonce. Once ready, it SHALL repeat the check every 5 seconds with a 10-second timeout. Another process on the port SHALL never be marked ready and SHALL never be sent request text.

#### Scenario: Imposter on the port
- **WHEN** another process answers on the rerank port without the nonce
- **THEN** rerank stays `loaded: false`, and rerank requests get 503 `model_not_ready`

### Requirement: Crashed servers are restarted with backoff
When a launched server exits, the worker SHALL mark it not loaded, count a restart, set state `backoff`, and start it again after 1 second doubled per consecutive failure, capped at 30 seconds. The backoff SHALL reset once a start has lived 60 seconds. A missing `llama-server` binary SHALL be handled like a crash, without stopping the worker. The exit log line SHALL carry only a fixed reason: `port_in_use`, `model_load_failed`, `out_of_memory`, `bad_arguments`, or null.

#### Scenario: Crash and recovery
- **WHEN** the rerank server is killed
- **THEN** `/health` shows rerank `restarts` incremented, and rerank requests succeed again after it reloads

#### Scenario: Missing binary
- **WHEN** `MEMORIA_WORKER_LLAMA_SERVER` names a file that does not exist
- **THEN** the worker keeps running, reports the roles not loaded, and keeps retrying with backoff

### Requirement: Hung servers are killed and restarted
A ready launched server that fails 6 health checks in a row SHALL be killed with SIGKILL and restarted with the same backoff. A health check still in flight when its server exits SHALL NOT cancel the restart or mark the next start ready.

#### Scenario: Hung server
- **WHEN** a ready server stops answering health checks
- **THEN** after 6 failed checks it is killed and restarted

### Requirement: Warm start runs one small call per role
When `MEMORIA_WORKER_WARMUP` is on, the worker SHALL wait up to 5 minutes for every model to load, then send one small call per served role. A failed warm call SHALL be counted in the "warm start finished" log line and SHALL NOT stop the worker. If the models do not load in time, the worker SHALL log a warning and make no warm calls. Models SHALL stay loaded while the worker runs.

#### Scenario: Warm start succeeds
- **WHEN** all roles load
- **THEN** the log has "warm start finished" with `"failed":0`

#### Scenario: Warm start disabled
- **WHEN** `MEMORIA_WORKER_WARMUP` is `0`
- **THEN** no warm calls are made

### Requirement: Shutdown stops the listener and every child
On SIGINT or SIGTERM, the worker SHALL stop listening, signal each launched child to terminate, send SIGKILL to any child still running after 5 seconds, and exit with status 0. A second signal SHALL do nothing more. A port already in use SHALL be a startup error, not a hang.

#### Scenario: SIGTERM
- **WHEN** the worker receives SIGTERM
- **THEN** its `llama-server` children exit and the worker exits with status 0

#### Scenario: Port in use
- **WHEN** `MEMORIA_WORKER_PORT` is already bound by another process
- **THEN** startup fails instead of waiting

### Requirement: Logs are JSON lines without secrets or text
The worker SHALL write JSON lines to stdout with `level`, `time` and `msg`. It SHALL log one `request` line per request with `method`, `path` without its query string, `status`, `durationMs` and, on failure, `errorCode`. Logs SHALL never contain request text, document text or `llama-server` output. Any occurrence of the token in a log line SHALL be replaced with `[redacted]`.

#### Scenario: Document text stays out
- **WHEN** an embed request carries `PRIVATE-EMBED-TEXT` and a rerank request carries `PRIVATE-QUERY`
- **THEN** no log line contains `PRIVATE`

#### Scenario: Token stays out
- **WHEN** requests arrive with the right token and with the token plus an extra character
- **THEN** no log line contains the token

### Requirement: The worker reports its version
`/health` `version` SHALL come from a `VERSION` file beside the worker's source when present, and otherwise from `git describe` of the checkout. Tag `v1.2.3` SHALL give `1.2.3`, and 5 commits after it SHALL give `1.2.4-dev.5+g<sha>`. Uncommitted changes SHALL add `.dirty`. A checkout with no release tag SHALL give `0.0.0-dev+g<sha>`, and no stamp and no git `0.0.0-dev+unknown`.

#### Scenario: Stamped install
- **WHEN** the installed `src/VERSION` file holds `1.4.0`
- **THEN** `/health` reports `version` `1.4.0`

### Requirement: macOS install writes a launchd daemon that runs as the user
`worker/scripts/install-launchd.sh` SHALL install the launchd daemon `com.memoria.worker` in `/Library/LaunchDaemons`, bootstrapped into the `system` domain so it runs with nobody logged in, with `UserName` set to the required `--user` (never root), `RunAtLoad`, `KeepAlive`, `ProcessType` `Standard` and umask 077. It SHALL require root outside a dry run, and exit 2 on an unknown option.

#### Scenario: Dry run
- **WHEN** the script runs with `--dry-run --root <dir> --user alice --home <home> --llama-server <path>`
- **THEN** it writes the plist under `<dir>/Library/LaunchDaemons` with `UserName` `alice` and `HOME` `<home>`, and loads nothing

#### Scenario: No user, or root
- **WHEN** the script runs without `--user`, or with `--user root`
- **THEN** it exits non-zero and writes no plist

#### Scenario: Unknown option
- **WHEN** the script runs with `--bogus`
- **THEN** it exits 2

### Requirement: macOS install keeps the token in a private file
The launchd installer SHALL take the token from `--token-file` or `MEMORIA_WORKER_TOKEN`, SHALL require one for a non-loopback host, and SHALL require at least 16 characters. It SHALL write the token, as the user and never as root, to a mode 600 file in a mode 700 `<home>/Library/Application Support/memoria-worker`. The plist SHALL be mode 644, as launchd requires of a daemon, and SHALL name only `MEMORIA_WORKER_TOKEN_FILE`.

#### Scenario: Plist holds a path
- **WHEN** the script runs with `--host 192.168.1.30`, `--allow-http-on-private-network` and a token, as a dry run
- **THEN** the plist names the token file and does not contain the token
- **AND** the plist is mode 644, the token file is mode 600, and the token directory and log directory are mode 700

#### Scenario: LAN host without a token
- **WHEN** the script runs with `--host 192.168.1.30` and no token
- **THEN** it exits non-zero with "A token is required when binding 192.168.1.30"

### Requirement: macOS reinstall and uninstall clean up the token
A reinstall SHALL replace the plist and token file, narrowing any wider mode an earlier file had. A reinstall without a token SHALL remove the token file and its plist entry. `uninstall-launchd.sh` SHALL require `--user`, and root outside `--dry-run`. It SHALL unload the daemon and any leftover agent, remove both plists and the token file, and remove the token directory only when it is empty. It SHALL keep the logs and any models.

#### Scenario: Reinstall narrows modes
- **WHEN** an earlier install's plist was changed to mode 666 and its token file to mode 644, and the script runs again
- **THEN** the plist is mode 644 and the token file is mode 600

#### Scenario: Reinstall without a token
- **WHEN** the script runs again on loopback with no token
- **THEN** the token file is removed and the plist no longer sets `MEMORIA_WORKER_TOKEN_FILE`

#### Scenario: Uninstall keeps models and logs
- **WHEN** the model directory is inside the token directory and the uninstall runs as a dry run
- **THEN** the daemon plist, the agent plist and the token file are gone, and the models and the log directory remain

### Requirement: Windows install runs the worker as an NSSM service
`worker/scripts/install-service.ps1` SHALL copy `node.exe`, `nssm.exe`, `src` and `package.json` under `Program Files\Memoria\<ServiceName>`, default `memoria-worker`, and stamp the copy's version. The service SHALL start automatically, run as `NT SERVICE\<ServiceName>`, kill its process tree on stop, restart 5 seconds after an exit, and rotate logs at 10 MiB. The script SHALL need an elevated shell and NSSM, except under `-WhatIf`, which only prints the steps.

#### Scenario: Dry run plan
- **WHEN** the install runs with `-WhatIf`
- **THEN** it prints a plan that names `NT SERVICE\memoria-worker`, runs `write-version.ts`, and sets `AppKillProcessTree 1`

### Requirement: Windows install protects the token and the binaries
The Windows installer SHALL take the token from `-TokenFile` or `MEMORIA_WORKER_TOKEN`, never a parameter, as one line of at least 16 characters. A non-loopback `-BindHost` SHALL require a token and `-AllowHttpOnPrivateNetwork`. The token SHALL go to `<StateDir>\secret\token.txt`, readable only by Administrators and the service account, with the ACL verified. The service environment SHALL hold only its path. A `llama-server` that a non-administrator can change SHALL be refused.

#### Scenario: Dry run with a token file
- **WHEN** the install runs with `-BindHost 192.168.1.20 -AllowHttpOnPrivateNetwork -TokenFile <file> -WhatIf`
- **THEN** the plan sets `MEMORIA_WORKER_TOKEN_FILE`, grants read on the model and `llama-server` directories, and never shows the token

#### Scenario: LAN bind refused
- **WHEN** the install runs with `-BindHost 192.168.1.20` and no token, or with a token but without `-AllowHttpOnPrivateNetwork`
- **THEN** it fails with "A token is required", or with a message naming `-AllowHttpOnPrivateNetwork`

### Requirement: Windows uninstall removes everything but the logs
`worker/scripts/uninstall-service.ps1` SHALL stop and remove the service, remove each `-DataPath` grant for the service account, and remove the secret directory and the install directory. It SHALL keep the logs. `-WhatIf` SHALL print the steps and change nothing.

#### Scenario: Uninstall dry run
- **WHEN** the uninstall runs with `-WhatIf -DataPath /data`
- **THEN** its plan removes the account's grant on `/data`, removes the secret, and does not touch the logs

### Requirement: macOS install requires the plain-http opt-in for a LAN host
The launchd installer SHALL refuse a non-loopback `--host` without `--allow-http-on-private-network`, after the token check, exiting non-zero before it writes or loads anything. The plist SHALL set `MEMORIA_WORKER_ALLOW_HTTP_ON_PRIVATE_NETWORK` to `1` with the opt-in and `0` without it.

#### Scenario: LAN host without the opt-in
- **WHEN** the script runs with `--host 192.168.1.30` and a token but without `--allow-http-on-private-network`
- **THEN** it exits non-zero naming `--allow-http-on-private-network`
- **AND** it writes neither the plist nor the token file, and loads nothing

#### Scenario: LAN host with the opt-in
- **WHEN** the script runs with `--host 192.168.1.30`, a token and `--allow-http-on-private-network`, as a dry run
- **THEN** the plist sets `MEMORIA_WORKER_ALLOW_HTTP_ON_PRIVATE_NETWORK` to `1`

#### Scenario: Loopback needs neither a token nor the opt-in
- **WHEN** the script runs on the default `127.0.0.1` with no token and no opt-in, as a dry run
- **THEN** it succeeds and the plist sets `MEMORIA_WORKER_ALLOW_HTTP_ON_PRIVATE_NETWORK` to `0`

### Requirement: macOS install replaces a leftover agent
The launchd installer SHALL boot out the `com.memoria.worker` LaunchAgent in the user's `gui` domain and remove its plist from `<home>/Library/LaunchAgents`, so an agent an earlier install left never holds the port beside the daemon.

#### Scenario: Leftover agent
- **WHEN** `<home>/Library/LaunchAgents/com.memoria.worker.plist` exists and the script runs as a dry run
- **THEN** that file is removed
