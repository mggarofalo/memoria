# memoria-qmd

A thin REST service over the [QMD](https://github.com/tobi/qmd) SDK. It runs on the machine that holds the GGUF models and `index.sqlite`, loads the index once, keeps the models warm, and exposes the retrieval, document, collection, ingest and reindex operations that `Memoria.Api` needs over plain HTTP.

It replaces the earlier plan of proxying QMD's MCP HTTP transport. That transport binds `localhost` only, needs an `Mcp-Session-Id` handshake, and offers no frontmatter filtering. Importing the SDK as a library removes all three problems.

Retrieval itself is untouched: BM25 and vector search, RRF fusion, AST chunking and LLM reranking all stay inside QMD.

## Run it

In production it runs from its image, beside `Memoria.Api`, with model work on workers: see [`docs/deployment.md`](../docs/deployment.md). The image is built from [`Dockerfile`](Dockerfile), patches the SDK at install, and holds no llama.cpp binaries, so it cannot run a model. `scripts/init-index.mjs` makes its first index.

From a checkout:

Requirements: Node 26.13 or newer, an existing QMD index, and in local LLM mode the three models in QMD's cache. Make and scan the index with the `qmd` CLI this package installs, which carries the same patches as the SDK the sidecar runs: `node node_modules/@tobilu/qmd/bin/qmd update` from this directory, or `node node_modules/@tobilu/qmd/bin/qmd` inside the image. A global `npm i -g @tobilu/qmd` is stock, and a newer one migrates the index to a schema version the sidecar refuses: it stops at start, saying so, rather than serve it.

```bash
cd sidecar
npm ci
npm run build
MEMORIA_QMD_SECRET=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))") npm start
```

On Windows PowerShell:

```powershell
cd sidecar
npm ci
npm run build
$env:MEMORIA_QMD_SECRET = node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
npm start
```

The process logs JSON lines to stdout. The first reranked query after start pays the model load (about 11 s on the desktop); `MEMORIA_QMD_WARMUP=1` (default) pays it at boot instead, and `/ready` reports when the models are resident.

### Configuration

Everything is an environment variable, except that in remote LLM mode the worker pool and the queue's tuning can come from one JSON file instead, named by `MEMORIA_QMD_CONFIG_FILE` ([docs/workers.md](../docs/workers.md#the-configuration-file)). See [`.env.example`](.env.example) for the full list.

| Variable | Default | Purpose |
|---|---|---|
| `MEMORIA_QMD_HOST` | `127.0.0.1` | Bind address. The image sets `0.0.0.0`, which only its bridge network can reach. |
| `MEMORIA_QMD_ALLOW_HTTP_ON_PRIVATE_NETWORK` | `0` | Required to bind a non-loopback address or use a plain-http worker URL: the sidecar serves plain http, so set it only where nobody else can read the link (an encrypted tunnel such as WireGuard, or a link that never leaves the machine). See [`docs/deployment.md`](../docs/deployment.md). |
| `MEMORIA_QMD_PORT` | `8282` | Port. |
| `MEMORIA_QMD_SECRET` | unset | Bearer secret. Required unless bound to loopback. For development: services use the file below. |
| `MEMORIA_QMD_SECRET_FILE` | unset | Read the secret from this file at startup: one line of UTF-8, with surrounding whitespace ignored. Setting both this and `MEMORIA_QMD_SECRET` is an error. On POSIX the sidecar refuses to start if group or others have any access to the file (`chmod 600`). `MEMORIA_QMD_WORKER_TOKEN_FILE` works the same way. |
| `MEMORIA_QMD_DB_PATH` | unset | Index to serve. Must exist. Unset means `$XDG_CACHE_HOME/qmd/index.sqlite`, else `~/.cache/qmd/index.sqlite`. |
| `MEMORIA_QMD_ALLOWED_HOSTS` | unset | DNS names a request may arrive under besides `localhost`, comma-separated. An IP address always works; any other name gets 421 `host_not_allowed`. |
| `MEMORIA_QMD_MAX_DOCUMENT_BYTES` | `2097152` | Largest document `POST /documents` takes. Larger gets 413 `document_too_large`. Match `Memoria:Ingest:MaxDocumentBytes`. |
| `MEMORIA_QMD_BODY_LIMIT_BYTES` | `16777216` | Largest request body. |
| `MEMORIA_QMD_HEADERS_TIMEOUT_MS` | `10000` | How long a request's headers may take to arrive. |
| `MEMORIA_QMD_REQUEST_TIMEOUT_MS` | `300000` | How long a whole request may take to arrive. |
| `MEMORIA_QMD_MAX_CONNECTIONS` | `1024` | Connections held at once, in total. |
| `MEMORIA_QMD_MAX_CONNECTIONS_PER_SOURCE` | `64` | Connections one address may hold. |
| `MEMORIA_QMD_API_ADDRESSES` | unset | Memoria.Api's addresses, comma-separated, which get the higher limit below. |
| `MEMORIA_QMD_MAX_CONNECTIONS_PER_API_ADDRESS` | `512` | Connections each of those may hold. |
| `MEMORIA_QMD_SEARCH_CONCURRENCY` | `4` | Searches run at once. [`docs/deployment.md`](../docs/deployment.md#memory-and-large-documents) says why. |
| `MEMORIA_QMD_SEARCH_QUEUE` | `16` | Searches that may wait. Past it, 503 `search_busy` with `Retry-After`. |
| `MEMORIA_QMD_SEARCH_MAX_WAIT_MS` | `10000` | Longest a search waits for a slot before that 503. |
| `MEMORIA_QMD_SEARCH_MAX_LIMIT` | `100` | Largest `limit` a search may ask for. |
| `MEMORIA_QMD_FILTER_OVERFETCH` | `4` | A filtered search fetches `limit` times this many candidates. See [Metadata filters](#metadata-filters). |
| `MEMORIA_QMD_FILTER_MAX_FETCH` | `200` | The most candidates a filtered search fetches. |
| `MEMORIA_QMD_GREP_CONCURRENCY` | `2` | Greps run at once, each one `rg` on one thread. A gate of its own, so greps cannot starve search. See [Grep](#grep). |
| `MEMORIA_QMD_GREP_QUEUE` | `8` | Greps that may wait. Past it, 503 `grep_busy` with `Retry-After`. |
| `MEMORIA_QMD_GREP_MAX_WAIT_MS` | `5000` | Longest a grep waits for a slot before that 503. |
| `MEMORIA_QMD_GREP_DEADLINE_MS` | `10000` | How long a grep may run, its stale check included. At the deadline `rg` is killed and the matches so far come back with `truncatedReason: "timeout"`; any not yet checked come back `stale: true`. At most 30000. |
| `MEMORIA_QMD_GREP_MAX_MATCHES` | `1000` | Largest `maxMatches` a grep may ask for. The default is 100. |
| `MEMORIA_QMD_GREP_MAX_PER_DOCUMENT` | `100` | Largest `maxPerDocument` a grep may ask for. The default is 10. |
| `MEMORIA_QMD_GREP_MAX_RESPONSE_BYTES` | `1048576` | Matched text, context and paths one grep returns. Past it, `truncatedReason: "bytes"`. |
| `MEMORIA_QMD_GREP_MAX_FILE_BYTES` | `33554432` | Files larger than this are not searched, and are counted in `documentsSkipped`. |
| `MEMORIA_QMD_KEEP_WARM` | `1` | Disable the SDK's 5-minute idle model unload. |
| `MEMORIA_QMD_WARMUP` | `1` | Load models at startup. |
| `MEMORIA_QMD_VECTOR_INDEX` | `stock` | Vector search from an in-memory index on its own thread, with each scan split across three more: `stock` answers as QMD's sqlite-vec scan does, `exact` gives each collection its true nearest files (QMD's scan can miss some in a collection of more than 20,000 chunks), `off` uses QMD's scan. Holds about 4.9 KB per chunk vector at 1,024 dimensions outside the V8 heap (about 1.1 GB for 225,000), loads in the background at startup while QMD's scan answers, and picks up new embeddings before each search. |
| `MEMORIA_QMD_RANKER` | `model` | What orders a reranked search's candidates. `model` is the cross-encoder reranker. `learned` is a small learned ranker over numbers the search already holds: keyword, vector and fused ranks and scores, query-to-chunk similarities from the vector index (also with the query moved toward the best candidates), and query-word coverage. It runs in milliseconds and applies only to plain unexpanded queries. A search missing anything it needs uses the cross-encoder, and a warning says why. Needs `MEMORIA_QMD_VECTOR_INDEX` on. Hit scores are then the ranker's, in [0, 1], so a `minScore` tuned for the cross-encoder means something else. They are rank shares within the search, so with `MEMORIA_QMD_RANKER_SHORTLIST=0` the last candidate, and a lone one, scores 0, and any `minScore` above 0 drops it. |
| `MEMORIA_QMD_RANKER_SHORTLIST` | `10` | Under `MEMORIA_QMD_RANKER=learned`, how many of the learned ranker's top candidates the cross-encoder still orders, ahead of the rest (0 to 40). `0` calls no model, and reranked searches then need no rerank worker. |
| `MEMORIA_QMD_LOG_LEVEL` | `info` | pino level. |
| `MEMORIA_QMD_REINDEX_DEBOUNCE_MS` | `60000` | Quiet period after a document write before its index update runs. `0` turns the debounce off. |
| `MEMORIA_QMD_REINDEX_MAX_WAIT_MS` | `300000` | Longest an update can wait from its first write, so steady ingest cannot starve the index. |
| `MEMORIA_QMD_SHUTDOWN_DRAIN_MS` | `10000` | How long shutdown runs queued jobs before it stops them. Shutdown takes up to this plus 3 s, so keep that under compose's `stop_grace_period` (15 s). |
| `MEMORIA_QMD_LLM` | `local` | `remote` sends model work to a worker. See [`docs/workers.md`](../docs/workers.md), which has the other worker settings and what has not been verified. |

## The contract

The full OpenAPI 3.1 document is committed at [`openapi.json`](openapi.json) and served at `GET /openapi.json`. `Memoria.Api` should generate its client from the committed file. Regenerate it with `npm run openapi`; CI fails if it drifts from the routes.

Every route except `/health` and `/openapi.json` requires `Authorization: Bearer <MEMORIA_QMD_SECRET>`. Errors are `{ "error": "<code>", "message": "...", "details"?: ... }`.

| Route | What it does |
|---|---|
| `GET /health` | Liveness. No auth, no index access. |
| `GET /openapi.json` | This contract. No auth. |
| `GET /ready` | Index open, model residency, warmup state, pending jobs, and whether grep can run. `?requireModels=true` returns 503 until the models are loaded. |
| `GET /status` | QMD's index status. |
| `POST /search` | Hybrid search. Either `query` (auto-expanded) or `searches` (typed `lex`/`vec`/`hyde` sub-queries), plus `intent`, `collections`, `limit`, `minScore`, `candidateLimit`, `rerank`, and frontmatter `filters`. |
| `POST /grep` | Exact text or a regular expression, through ripgrep, over the documents the index holds in the named collections (or `allCollections: true`), narrowed by path globs and frontmatter `filters`. See [Grep](#grep). |
| `GET /docs/{reference}` | One document by `collection/path`, `qmd://` URI or docid, with `:from` / `:from:count` line-range suffixes. |
| `POST /docs:multiGet` | Several documents by glob and/or a list of references. Each selector resolves separately; results merge, one entry per file. |
| `GET /collections` | Name, root, pattern, document counts, root context. |
| `GET /collections/{name}/empty` | Whether a collection's directory is empty. The API asks once, before opening a collection to ingest. |
| `POST /documents` | Ingest by value: writes markdown into the collection directory and queues a debounced update (and embed) job. Returns 202. |
| `DELETE /documents?collection=&path=` | Delete by value: removes the file and queues a debounced update. Idempotent; returns 202 with `deleted: false` when no file existed. |
| `POST /reindex` | Queue `update` (+ `embed`) for some or all collections, without waiting on the debounce. One worker runs one job at a time. |
| `GET /reindex/jobs`, `GET /reindex/jobs/{id}` | Job history, which persists across restarts. |
| `GET /queue` | Jobs by state, whether the queue is paused, model calls by priority class, and calls per worker. |
| `POST /queue:pause`, `POST /queue:resume` | Start no more jobs, or start them again. A running job runs to its end, and writes still queue. Held in memory, so a restart resumes. |
| `POST /queue:snapshot` | Copy the job queue's file, jobs and set-asides, for a backup, to `<queue file>.snapshot` beside it. The request cannot choose where. 409 `queue_not_persistent` when no file holds the jobs. See [The job queue](#the-job-queue). |
| `POST /queue/jobs/{id}:retry` | Queue a failed job again under the same id. 409 unless it has failed. |
| `POST /queue/jobs/{id}:cancel` | End a waiting job at once. A running job stops at its next safe point: after the document it is on when scanning, keeping what it wrote, and between batches when farming, so only an in-process embed runs on until it returns. A cancelled job reports `failed` with the error `Cancelled`. 409 if already finished. |
| `GET /workers` | The worker pool's state, in remote LLM mode, including which workers are drained. |
| `POST /workers/{name}:drain`, `POST /workers/{name}:enable` | Take a worker out of rotation, letting its calls in flight finish, or put it back. Held in memory, so a restart puts every worker back. 404 `unknown_worker` for a name not in the pool, as always in local mode. See [docs/workers.md](../docs/workers.md#draining-a-worker-and-pausing-background-work). |
| `GET /queue/dead-letters` | Documents set aside, and why. `GET /queue` has the count. |
| `POST /queue/dead-letters:clear` | Let them embed again, and queue a job to do it. |
| `POST /cache:purge` | Drop every cached rerank score and expansion. |

These are sidecar routes. `Memoria.Api` does not expose them.

### Search example

```json
POST /search
{
  "searches": [
    { "type": "lex", "query": "AuthenticationHandler" },
    { "type": "vec", "query": "how should API key auth work" }
  ],
  "intent": "asp.net core api key auth",
  "collections": ["claude-sessions"],
  "filters": { "project": "Receipts", "since": "2026-01-01" },
  "limit": 10,
  "rerank": true
}
```

```json
{
  "results": [
    {
      "docid": "f6feba",
      "file": "claude-sessions/2026-02-11_2e39c784.md",
      "collection": "claude-sessions",
      "path": "2026-02-11_2e39c784.md",
      "title": "...",
      "score": 0.91,
      "context": null,
      "line": 42,
      "snippet": "...",
      "metadata": { "project": "Receipts", "branch": "master", "date": "2026-02-11", "startTime": "...", "tags": ["project/Receipts", "branch/master"] }
    }
  ],
  "total": 1,
  "tookMs": 3700,
  "query": { "collections": ["claude-sessions"], "rerank": true, "filtered": true, "fetched": 40, "limit": 10 }
}
```

### Grep

`POST /grep` finds what hybrid search cannot: `foo.bar(`, `ECONNRESET:`, a path fragment, a regular expression. QMD's `lex` search is BM25 over tokens, so punctuation and partial words are lost to it. Grep runs the real `rg` binary as a child process, so regex work stays off the event loop and a run can be killed. It searches the rendered, redacted documents only.

```json
POST /grep
{ "pattern": "ECONNRESET:", "fixed": true, "collections": ["claude-sessions"], "filters": { "since": "2026-11-01" }, "context": 1 }
```

```json
{
  "matches": [
    { "file": "claude-sessions/2026-11-27_ab12cd34.md", "collection": "claude-sessions", "path": "2026-11-27_ab12cd34.md",
      "docid": "f6feba", "line": 812, "text": "Error: read ECONNRESET: socket hang up", "before": ["..."], "after": ["..."], "stale": false }
  ],
  "documentsSearched": 1834, "documentsMatched": 1, "documentsSkipped": 0,
  "truncated": false, "truncatedReason": null, "tookMs": 412
}
```

- **Which files.** The active documents the index holds in the collections named, never a walk of the folders, so every hit is a document `GET /docs` can serve and nothing else in a root is read. `collections` must be a non-empty list, or the request must say `allCollections: true`: an empty or missing list is a 400, never "all". Optional `paths` globs (the multi-get grammar) and `filters` narrow the list before `rg` reads anything. Documents run newest first, by frontmatter date and then path.
- **The pointer.** `file:line` is the address: `GET /docs/{file}:{line}:{count}` reads around a match. `get` reads the index, not the file, so they agree only once the debounced scan after a write has run. Each matched file is hashed as QMD hashes it, as UTF-8 text, and compared with the index. On a mismatch, or when the deadline or the 256 MiB hash budget leaves it unchecked, the match comes back with `stale: true`. A file that two collections index (one root inside another) is searched once and named by the first of its documents, newest first.
- **The engine.** `rg --engine default`, which never backtracks: backreferences and look-around are 400 `invalid_pattern`, and a pattern that compiles past 1 MB is 400 `pattern_too_complex`. A pattern is at most 1,024 characters, with no NUL or line break. `--no-config`, `--no-follow`, plain output and never `--json`, whose lines have no length limit.
- **Limits.** A run stops at `maxMatches` (100, at most `MEMORIA_QMD_GREP_MAX_MATCHES`), at the response budget, or at the deadline, and answers 200 with what it found, `truncated: true` and `truncatedReason`. `maxPerDocument` (10) caps matches in one document without truncating. Lines longer than 400 bytes come back as rg's preview. Context is at most 3 lines each side. `filesOnly` returns each matching document's first match and no context.
- **Without rg.** The sidecar checks at start that `rg` runs and takes every flag grep uses. If it does not, `POST /grep` answers 501 `grep_unavailable` and nothing else changes. `GET /ready` reports `grep.available`, the version and the reason. The image installs Debian's `ripgrep`; from a checkout, install it yourself.
- **Logs.** One line per grep with counts, `truncatedReason` and time. Never the pattern or what it matched.

### Metadata filters

QMD has no notion of frontmatter, so the sidecar keeps a small in-memory index of each document's YAML header (`project`, `git_branch`, `date`, `start_time`, `end_time`, `tags`, `session_id`, `source`), built from the SQLite index at startup and refreshed after every reindex job. Filters are applied **after** retrieval: a filtered search asks QMD for `limit × MEMORIA_QMD_FILTER_OVERFETCH` candidates (default 4×, capped at 200), drops the ones that fail, and returns up to `limit`. A filtered result set can therefore be shorter than `limit` even when more matches exist deeper in the ranking. Documents with no frontmatter never match an active filter.

A frontmatter block that does not close within the first 8192 characters has no metadata. `POST /documents` and a rescan read the same window, so they agree, and such a document does not match any filter.

### Document paths

The two routes follow different rules. A write has to produce a document QMD can index, under a name that means the same thing on every platform. A delete has to be able to remove whatever is there, including leaked content, so only safety applies to it. See [Deleting](#deleting).

`POST /documents` refuses these with 400 `invalid_path`:

- Empty, `.` or `..` segments, absolute paths, and any path that resolves outside the root.
- Segments that end in a dot, or start or end with whitespace. Windows strips some of these when it opens a file, so `.. /` would reach the filesystem as `../`.
- Windows reserved device names in any segment, in any case, with any extension: `CON`, `PRN`, `AUX`, `NUL`, `COM0`-`COM9`, `LPT0`-`LPT9`, the superscript forms, `CONIN$`, `CONOUT$`, `CLOCK$`.
- Any of `< > : " | ? *`, control characters, Unicode format characters (which include bidi overrides and zero-width characters), and lone surrogates.
- 8.3 short name shapes such as `hidden~1.md`, which on NTFS can be another name for `.hidden.md`. A `~` followed by anything other than digits and then a dot or the end of the segment is fine.
- Text not in Unicode normalization form NFC. NTFS keeps NFC and NFD spellings as two files, while APFS treats them as one.
- Segments over 255 bytes, and paths with more than 32 segments.
- Paths QMD will never index, because they would return 202 and then never appear: `node_modules`, `.git`, `.cache`, `vendor`, `dist` or `build` at any depth and in any case, and hidden names. A test pins this list to the installed SDK.
- A symlink or junction anywhere under the root, even one that points back inside it, since QMD's scan does not follow links.

A pattern miss returns 400 `pattern_mismatch`. Blank content returns 400 `empty_content`, because QMD skips a blank file and the previous text would stay searchable.

Conflicts:

- 409 `case_conflict`: the path differs only in case or normalization from an existing entry at some level. Use the existing name. Otherwise `KEEP.md` would overwrite `keep.md` on NTFS and APFS while the metadata index recorded the wrong key. This applies on case-sensitive hosts too.
- 409 `hard_link`: overwriting a file with more than one hard link. Deleting one is allowed, because it removes that name only and leaves the file's other names alone.
- 409 `not_a_directory` and 409 `is_directory`: what they say.
- 409 `path_changed`: a directory on the path changed during the operation.

Every 4xx from `POST /documents` comes before the file lands, so it means nothing was written, and `Memoria.Api` relies on that. A check that fails after the rename answers 500 `landed_unverified` instead: the file was written, and whether it is where it was asked to be is unknown.

A write goes to a hidden temp file in the target's directory, is flushed, and is renamed over the target after containment has been checked again. A reader never sees half a document, and a hard link or symlink at the target is replaced rather than written through. An overwrite keeps the old file's POSIX permission bits. On Windows the new file takes its ACL from the directory, so an ACL set on the old file alone is lost. A delete renames the file aside and checks again before unlinking it.

#### Deleting

`DELETE /documents` does not apply the glob, the ignore patterns, the excluded directories, the segment limit or the name rules above, and an unsupported ignore pattern does not affect it. A document that stopped matching, sits under a rule added later, or has a name these rules would refuse today stays removable. This also means a delete can remove any file under the root that has no dot-prefixed segment, even one that was never a document, so the root should hold only the corpus.

Still refused or not reached:

| Path | Result | Why |
|---|---|---|
| Traversal, absolute paths, NUL, empty, `.` or `..` segments | 400 `invalid_path` | Safety, on every platform. Backslashes are separators everywhere, so `..\x` cannot be a way out. |
| A dot-prefixed segment at any depth, such as `.git/config` or `.hidden.md` | 400 `hidden_path` | QMD's scan drops these whatever the collection's pattern, so they cannot be indexed documents. A real-SDK test confirms it. Remove a leftover `.memoria-*.tmp` on the host. |
| A symlink or junction between the root and the file | 400 `invalid_path` | Containment. A link at the last segment is removed itself. |
| A case or normalization alias of an existing entry | 409 `case_conflict` | The exact name works, and is what keeps the metadata key right. |
| A name that is not a real directory entry, such as an 8.3 short name | 202, `deleted: false` | A directory listing does not show short names, so `hidden~1.md` cannot remove `.hidden.md`, but a file really called `notes~1.md` is removed. |

Names a delete cannot address, and what to do instead:

| Class | Why | Instead |
|---|---|---|
| On Windows: a name with `< > : " \| ? *` or a control character, ending in a dot or space, or a device name such as `NUL` or `CON.md`, returns 400 | Windows would read it as something else: `.. ` as `..`, a colon as a data stream, `NUL` as the device | Normally these cannot exist on NTFS. One made through a `\\?\` path can be removed the same way: `Remove-Item -LiteralPath "\\?\D:\corpus\NUL\x.md"` |
| On POSIX: a name with a literal backslash returns 202 with `deleted: false` | Backslashes are treated as separators, so `a\b.md` means `a/b.md` | Remove it with `rm`, then `POST /reindex` for the collection |
| A name that is not valid Unicode, on POSIX, returns 202 with `deleted: false` | Node cannot represent those bytes in a string | Remove it with `rm`, then `POST /reindex` |
| A path over 1024 characters returns 400 from the schema | The route's limit | Remove it on the host, then `POST /reindex` |

Remaining limits:

- Node has no `openat` or `renameat`, so each call resolves its path afresh. A local user with write access to the collection root can still win the gap inside the rename itself, between the kernel resolving the source and the destination. Swapping a directory at any earlier point makes the temp file's name unresolvable, and the write fails. A swap after the rename is reported as an error but cannot be undone. A swap at the moment the temp file is created can leave an empty file outside the root. A delete's rename aside can land on a file outside the root: it is put back when the swap is still in place, and otherwise stays under a `.memoria-*.tmp` name beside its old one, and a flip test reproduces this outcome. Restrict write access to collection roots to the service account.
- These are accepted limits: [`docs/deployment.md`](../docs/deployment.md#collection-root-permissions) states the boundary.

A write replaces whatever is at its path. If the caller has disconnected by the moment before the rename, the write is dropped and the temp file removed, so a caller that died or gave up leaves nothing behind. No record is kept: the connection is the record. It only works with nothing between the caller and this service that buffers or answers, as `docs/deployment.md` says.

Paths matching the collection's `ignore` patterns in QMD's configuration return 400 `ignored_path`, including a path below an ignored directory, as QMD's scan treats it. Patterns are read only from that configuration. Each compiles to a regex that runs on a request's path, so a pattern with an extglob, a leading `!`, or more than three wildcards makes every `POST` to that collection return 500 `unsupported_ignore_pattern` until it is simplified. It is neither run nor skipped. `DELETE` runs no pattern and is not affected.

A temp file is never indexed: QMD's scan skips hidden names whatever the collection's pattern, so a crash mid-write cannot put a partial document in search, `GET /docs` or multi-get. A write removes any `.memoria-*.tmp` over an hour old from its own directory, so a directory no write reaches keeps its leftovers. They are harmless and safe to delete. A crash in the moment between linking and unlinking leaves the document looking hard-linked, so overwriting it returns 409 `hard_link` until that sweep runs.

### Reindex scheduling

One worker runs one job at a time. Document writes do not start a scan each: the file lands on disk at once and the update waits until writes for that collection have been quiet for `MEMORIA_QMD_REINDEX_DEBOUNCE_MS`, so N documents cost one scan. The wait never exceeds `MEMORIA_QMD_REINDEX_MAX_WAIT_MS` from the first write.

- A waiting job's state is `queued`. Every write in the burst gets the same job back, and its `reason` counts them: `POST /documents claude-sessions/a.md (+24 more)`.
- A write that arrives while a job is running gets one follow-up job, because the running scan may already have passed the new file.
- If any write in a burst asks for embedding, the shared job embeds. An embed run sweeps every unembedded document in the collection, so a separate job would not have spared the others.
- `POST /reindex` does not wait. An identical job that is already waiting is returned and released to run.
- So a new document is not searchable, and a deleted one is not gone from search, until the job finishes. Call `POST /reindex` for the collection when that delay matters.
- A scan runs on a thread of its own, with its own connection to the index, so the sidecar goes on answering while it runs. So do the removal of what deleted documents left and the reading of every document's frontmatter that follow it. Measured on Windows with 52,000 synthetic transcripts (980 MB): a job scanning them all took 62 s, and 87 s with 2,000 of them changed, about as long as before. `/health`, polled every 20 ms throughout, answered in 1 ms at the median and 62 ms at worst, where before it went unanswered for the whole 61 s and 94 s. A lexical search during the scan took 225 ms at the median and 520 ms at worst, against 165 to 205 ms with no scan running; before, one waited 61 s.
- The scan writes in transactions of about 25 ms, so a search never sees a document half-written, and a kill loses at most the last group, which the next scan redoes. A group opens at the scan's first write, so a scan that finds nothing changed takes no write lock at all, as QMD's own does not: another process's `qmd` writes as if it were not running. A group closes only after a document, or before one of the statements that follow the documents, each complete in itself: deactivating one missing document, or removing orphaned content. The purge after it goes in transactions of up to 100 rows. A write on the main thread, such as a search caching a rerank score, says so in memory the two threads share, and the scan holds off between groups until it is done. Without that, SQLite's polling for the lock almost never caught the moment between two groups.
- So a write waits for the group in progress, plus SQLite's next poll for the lock, up to 100 ms. Measured on Windows with 12,000 transcripts: during a scan that found nothing changed, another connection inserting into the cache every 20 ms waited 46 ms at worst, where before the change 8 of 13 inserts gave up after their 2 s timeout; during one that found 10,000 documents deleted, the sidecar's cache purge waited 116 ms at worst and never failed its 250 ms timeout, where before 10 of 70 did, behind a purge that held the lock for 2 s. What still holds the lock for as long as it runs is one statement: removing orphaned content scans the whole table (25 ms at 12,000 documents, about 130 ms at 52,000), and writing a very large file takes as long as it takes. Searches read without waiting for any of this.
- A cancel or shutdown stops the scan after the document it is on, or at the next of those statements, or between the purge's transactions, keeping what it wrote. A thread that crashes or runs out of heap fails its job with its own error, SQLite's code and the thread's stack included, even when it had been asked to stop. The thread's heap has its own 2 GiB ceiling, on top of the main thread's 4 GiB.
- On SIGINT or SIGTERM the sidecar stops accepting requests and starts no more worker calls, an embedding batch included. Calls and requests already in flight go on, and each answer closes its connection rather than keeping it alive, so once the last request has answered, nothing holds shutdown open: with no job to run, it exits soon after that answer, not at the end of the drain. It releases held jobs and runs them for up to `MEMORIA_QMD_SHUTDOWN_DRAIN_MS`, so what was accepted is scanned into the index. A job that needs a worker stops at its next call and waits, queued, for the next start, not counted as failed. At the end of that time the running job is kept as queued, a scan stops after its document or at its next statement after the documents (its thread is given 1 s, then 0.2 s before it is cut off, and 0.2 s more for SQLite to let go; one stuck in a single long statement is left to end with the process, and SQLite drops its open group), worker calls still in flight are cut off, requests get a second to answer without them, and the index closes. It exits 0 within about `MEMORIA_QMD_SHUTDOWN_DRAIN_MS` plus 3 seconds; if anything still hangs at that point, it logs `shutdown did not finish in time` and exits 1. Jobs persist in `index.sqlite.queue.sqlite` beside the index, so anything unfinished, including after a crash, runs after the next start. See [The job queue](#the-job-queue).

### The job queue

Reindex jobs persist in their own SQLite file beside the index (`index.sqlite.queue.sqlite`), as do the documents set aside from embedding (`GET /queue/dead-letters`). It is not inside QMD's schema, so rebuilding the index leaves both alone. An index from a build that kept set-asides inside it has them moved here, and the table dropped from the index, at start in either LLM mode, or at the next scan or embed if the index is busy then. Until this sidecar holds the queue file, they are only copied into memory, and the table stays. A set-aside cleared, embedded or deleted is not brought back by a later copy. This uses Node's built-in `node:sqlite`, which adds no dependency.

**A job accepted before a crash runs after the restart,** under the same id. A held job keeps its due time. A job that was running goes back to queued and runs again. A job found running by 5 restarts in a row, with no progress between them, is marked failed, on the assumption that it is what keeps killing the process. Retries during an outage do not count, a document reaching the index clears the count, and so does `:retry`. A clean shutdown leaves a running job queued, which does not count either.

**Resuming is safe in remote mode because a document is written whole.** Its vectors build up in memory and go to the index in one transaction, replacing what it had.

**QMD's own write is not atomic.** Its `insertEmbedding` writes two tables with no transaction, so a kill between them leaves a row claiming a vector that does not exist, and the document reads as complete for good. The farm's transaction closes this for remote mode, but in-process embedding still goes through the SDK. So every start, in both LLM modes, removes such rows and logs how many, and those documents embed again. Between a kill and the next start the index may be short a vector, and only a restart repairs it.

**A damaged queue file does not stop search.** A row that cannot be read is moved to `jobs_quarantine`. Only a file SQLite reports as corrupt, or as not a database, is renamed to `*.corrupt-<time>`, and the last 3 of those are kept. Either way the jobs involved will not run, which a warning says. Any other trouble opening it leaves the file untouched and runs with jobs in memory, with a warning: that covers a file from a newer version and one held by another process.

**One sidecar owns a queue file.** It holds an exclusive SQLite lock for as long as it runs, and the operating system releases that if the process dies. A second sidecar on the same file runs with its jobs and set-asides in memory and says so, and `/ready` shows `jobs.persistent: false`. It tries again every 30 s, and when the file comes free it takes over the file and its waiting jobs. Its set-asides join the file's, and those it cleared, embedded or saw deleted meanwhile leave the file.

**A backup asks the sidecar for the file.** Its exclusive lock keeps every other reader out, so `POST /queue:snapshot` has the sidecar copy the file itself, with SQLite's `VACUUM INTO`. That copies in one read transaction on the event loop, where every write to the file also runs, so no write lands partway through, and it writes one compact file with no free pages and no log beside it. The copy goes to `<queue file>.snapshot` and nowhere else: it is written under a temporary name, then renamed over the last copy, so a reader sees one whole copy or the other, and the disk holds at most one copy and one being written. The response gives the copy's size and SHA-256, so the reader can tell it has this copy and not a later one. The sidecar never reads the copy back, so it is output, not state. The backup removes the copy once it has read it; one it refused stays until the next copy replaces it. `deploy/backup.yaml` uses this: see [Backups](../docs/deployment.md#backups).

A later write failure, such as a full disk, is logged and the queue carries on in memory, writing what it missed if the store recovers. `/ready` shows `jobs.persistent` and `GET /queue` shows `persistence`, so this cannot go unnoticed. Writes never wait on a lock, because they run on the event loop.

**What is stored:** the request, timestamps, result counts, attempts, worker names, and error text. A reason names a file path at most. Document bodies and tokens are never stored, and a test reads the database's raw bytes to check.

**States are unchanged:** `queued`, `running`, `succeeded`, `failed`. So is the debounce. New fields on a job (`priority`, `attempts`, `worker`) are additions.

How embedding jobs behave in remote mode, including dead letters, is in [`docs/workers.md`](../docs/workers.md#embedding-jobs-in-remote-mode).

## Develop

```bash
npm run typecheck         # tsc --noEmit
npm test                  # unit tests on an in-memory fake backend (no SDK load)
npm run openapi:check     # committed openapi.json matches the routes
MEMORIA_QMD_INTEGRATION=1 npm run test:integration   # real SDK on a temp fixture index, no models
MEMORIA_QMD_INTEGRATION=1 npm run test:integration:coverage   # the same, with its line gate (.c8rc.integration.json)
MEMORIA_QMD_WORKER_URL=... npm run test:live         # sanity checks against a real worker
MEMORIA_QMD_WORKER_URL=... npm run bench:parity -- --db <index>   # in-process versus worker
MEMORIA_QMD_LLM=remote MEMORIA_QMD_WORKER_URL=... npm run bench:latency -- --db <copy of index>   # p50/p95 per search stage
npm run dev               # node src/main.ts against the local index
```

Tests run on Node's built-in runner with native TypeScript type stripping, so there is no transpile step for `npm test`. `npm run build` emits `dist/` for the service. The grep tests use the real `rg` on `PATH` when there is one and skip, saying so, when there is not; the sidecar's CI job installs it.

Layout:

| File | Role |
|---|---|
| `src/main.ts` | Process entry: config, open index, warm, listen, shutdown. |
| `src/shutdown.ts` | The shutdown sequence and its time budget. |
| `src/app.ts` | Builds the Fastify app: auth hook, error envelope, swagger, job runner. |
| `src/routes.ts` | Every route but grep, and its JSON schema. |
| `src/store.ts` | The `QmdBackend` interface and the only import of `@tobilu/qmd`. |
| `src/purge.ts` | What a deleted document leaves in the index, removed after every scan. |
| `src/collection-roots.ts` | The root marker that tells a folder emptied by deletes from a mount that went away. |
| `src/metadata.ts` | Frontmatter parsing, filter matching, the in-memory metadata index. |
| `src/jobs.ts` | Single-worker reindex queue with an injectable debounce clock. |
| `src/scan.ts` | Runs each index scan on a thread of its own, and stops it. |
| `src/scan-worker.ts` | The scan thread's entry. |
| `src/scan-batches.ts` | Groups a scan's writes into short transactions. |
| `src/write-gate.ts` | Lets the main thread's writes in between a scan's groups. |
| `src/queue-store.ts` | The queue's own SQLite file, beside the index. |
| `src/ingest.ts` | Path validation, file writes and deletes for `/documents`. |
| `src/secret-file.ts` | Reads a secret from `<NAME>_FILE`. Kept identical to the worker's copy by a test. |
| `src/path-rules.ts` | The names a document path may use, on every platform. |
| `src/grep-route.ts`, `src/grep.ts`, `src/grep-select.ts`, `src/grep-output.ts`, `src/ripgrep.ts` | `POST /grep`: the route, one run in batches with its limits and stale check, the files the index selects, the bounded reader of rg's output, and the `rg` process with its flags and startup check. |
| `src/multi-get.ts` | Splits a multi-get into the separate calls QMD can read, and merges the results. |
| `src/llm/` | Remote mode: `RemoteLlm`, the worker pool, the embedding farm, response validation and the rerank transport. Loaded only when `MEMORIA_QMD_LLM=remote`. |
| `bench/` | The parity and latency benchmarks and their query set. |
| `src/spans.ts` | Stage timing for the latency benchmark. Off unless `openBackend` is asked for it. |
| `src/fts-pool.ts`, `src/fts-worker.ts` | Keyword search on four threads of its own, each with a read-only connection, running QMD's own `searchFTS`, so a search's SQLite work does not hold up the main thread. QMD's answers on the main thread until they start, or if one fails. |
| `src/vector-index.ts`, `src/vector-index-worker.ts`, `src/vector-search.ts`, `src/vector-table.ts`, `src/vector-kernel.ts`, `src/vector-select.ts` | The in-memory vector index: the thread that holds it, QMD's `searchVec` answered from it, and its SIMD scan. |
| `src/ranker/features.ts`, `src/ranker/feedback.ts`, `src/ranker/model.ts`, `src/ranker/model.json`, `src/ranker/learned.ts` | The learned ranker: its features (with the feedback similarities, computed on the vector index thread), its tree ensembles (generated offline, not edited by hand), and the wrap of QMD's `rerank` that answers from them, recording each search's keyword and vector lists as they come back. |
| `src/vector-scan.ts`, `src/vector-scan-worker.ts` | Splits each vector scan across helper threads over the same shared memory. |
| `test/fake-backend.ts` | In-memory backend used by unit tests and OpenAPI generation. |
| `test/mock-worker.ts` | Scripted worker over real HTTP. |

## Security notes

- QMD has no authentication and the corpus contains credentials. The sidecar refuses to start on a non-loopback address without a secret, and compares bearer tokens in constant time.
- `POST /documents` and `DELETE /documents` change files. Redaction is the caller's job and must happen before the call. Paths must stay inside the collection root and match the collection's glob, and the name rules above apply on every platform, so a path valid on one host is valid on the others. See [Document paths](#document-paths).
- Write access to a collection root is trust in that account. The checks above shrink what a local user can do by racing the sidecar, but do not remove it (see [Document paths](#document-paths)).
- The sidecar is not a public surface. `Memoria.Api` is the only intended caller; expose nothing beyond the LAN.

## Dependency audit

`npm audit --omit=dev` reports no findings, and there are no accepted risks. Getting there takes four `overrides` in `package.json`: three because QMD 2.8.3, the latest release, pins exact versions of vulnerable packages, and one because no `cmake-js` 8 release allows a fixed `tar`. npm's own suggestion of downgrading to QMD 2.5.3 fixes nothing: that release audits worse, with 7 findings including 2 critical and 4 high.

| Override | Replaces | Advisories | What QMD uses it for | Can the sidecar reach it? |
|---|---|---|---|---|
| `simple-git` 4.0.2, which brings `@simple-git/argv-parser` 2.0.1 | 3.36.0, 1.1.1 | GHSA-v5rq-49vh-5v5c | Cloning llama.cpp when `node-llama-cpp` has to build from source | The module loads with the local LLM runtime. The flaw is not reachable: it needs attacker-influenced values passed through simple-git's `.env()` and a git command that opens an editor, and `node-llama-cpp` does neither. |
| `@modelcontextprotocol/server` 2.4.0, which brings `core` 2.4.0 | 2.0.0 | GHSA-jm63-cq47-j5jp, GHSA-46jr-4wx8-v453, GHSA-rvq5-wwqv-78pq, GHSA-f897-62hf-6gxq | QMD's own MCP server | No. Only `dist/mcp/server.js` imports it, and only `qmd mcp` imports that file. The sidecar serves REST through Fastify. |
| `zod` 4.6.7 | 4.2.1 | GHSA-mrhx-c7xc-m3w5 | Tool schemas in the same MCP server | No, for the same reason. The sidecar validates requests with Fastify's JSON schemas. |
| `tar` 8.1.8 | 7.5.22, which `cmake-js` 8 asks for with `^7.5.6` | GHSA-25mm-r35j-6hgm and 21 others: symlink escapes, PAX header forgery and memory exhaustion while extracting | `cmake-js` downloading Node headers when `node-llama-cpp` has to build llama.cpp from source | Not in the image, which removes `node-llama-cpp`'s binaries and never builds. Every fixed release is a tar 8, whose `extract()` without a file returns a promise rather than a stream; `cmake-js` 8.0.1, the version the lockfile holds, is the first to handle that, and says tar 8 may be used through an override. `cmake-js` 9 asks for tar 8 itself, but `node-llama-cpp` asks for `^8.0.0`. |

Three limits to keep in mind:

- **A clean audit does not harden `qmd mcp --http`.** The fix for GHSA-46jr-4wx8-v453 is an opt-in option, `maxToolInputElements`, that QMD does not set, so that memory-exhaustion flaw remains in QMD's HTTP transport even on the patched package. The sidecar never starts that transport. Do not start it either; see the invariants in `AGENTS.md`.
- **Overrides cover this package only.** A `qmd` CLI installed with `npm i -g @tobilu/qmd` keeps the vulnerable versions. `qmd update` and `qmd embed` load neither the MCP server nor zod, but never serve QMD's HTTP transport from that install.
- **Overrides outlive their reason.** They also hold back anything a later QMD asks for. On every QMD bump, remove all four, run `npm audit --omit=dev`, and put back only what the new release still needs. Then read what QMD does with each package again, since `simple-git` 4 is a major version above the `^3.36.0` that `node-llama-cpp` declares, and `tar` 8 one above the `^7.5.6` that `cmake-js` 8 declares.
