# sidecar-document-jobs Specification

## Purpose

This capability covers how the memoria-qmd sidecar changes the corpus and keeps the index in step with it: writing and deleting documents by value, the path rules for each, the single reindex job queue with its debounce, persistence, operator controls and inspection routes, and what each scan removes from the index. The code is the document, collection-empty, reindex, queue and dead-letter routes in `sidecar/src/routes.ts`, the job runner in `app.ts`, and `ingest.ts`, `path-rules.ts`, `jobs.ts`, `queue-store.ts`, `dead-letters.ts`, `purge.ts` and `collection-roots.ts`. How remote-mode embedding sets documents aside is in `sidecar-remote-inference`. Shutdown order, startup checks and the error shape are in `sidecar-service`. Reads are in `sidecar-corpus-reads`.

## Requirements

### Requirement: Ingest writes a document by value and queues its index update
`POST /documents` SHALL take `collection`, `path` (1 to 1024 characters, relative to the collection root), `content` (full markdown) and `embed` (default true), and no other fields. On success it SHALL write the file and answer 202 with `collection`, `path` (normalized), `file` (`collection/path`), `bytes` (UTF-8 length), `created` (false when it replaced a file), `metadata` (from the frontmatter, or null) and `job`, the debounced job that will make it searchable.

#### Scenario: New document
- **WHEN** `POST /documents` writes `2026-02-11_abc.md` to collection `claude-sessions`
- **THEN** the response is 202 with `file` `claude-sessions/2026-02-11_abc.md`, `created: true`, and a `queued` job for that collection

### Requirement: Ingest checks the collection, replaces existing files and records metadata
`POST /documents` SHALL answer 404 `unknown_collection` for an unknown collection, and SHALL replace a path that exists. The sidecar SHALL update its frontmatter metadata for that file at once. Redaction SHALL be the caller's job.

#### Scenario: Unknown collection
- **WHEN** the body names collection `nope`
- **THEN** the response is 404 `unknown_collection` and nothing is written

#### Scenario: Replacing a document
- **WHEN** `POST /documents` writes a path that already holds a file
- **THEN** the file is replaced and the response has `created: false`

### Requirement: Ingest refuses content it cannot index
A document whose content is longer than `MEMORIA_QMD_MAX_DOCUMENT_BYTES` in UTF-8 (default 2097152, 1024 to 256 MiB) SHALL get 413 `document_too_large` before anything is written. Content that is empty or only whitespace SHALL get 400 `empty_content`, because QMD skips a blank file and the old text would stay searchable.

#### Scenario: Oversized document
- **WHEN** content is 3 MiB with the default limit
- **THEN** the response is 413 `document_too_large` and no file is created

#### Scenario: Blank content
- **WHEN** content is `"\n  \n"`
- **THEN** the response is 400 `empty_content`

### Requirement: Write paths follow portable name rules
`POST /documents` SHALL treat backslashes as separators and drop a leading `./`. It SHALL answer 400 `invalid_path` for: an empty path; an absolute path or a drive letter; more than 32 segments; an empty, `.` or `..` segment; a segment over 255 UTF-8 bytes; and a path resolving outside the root.

#### Scenario: Traversal
- **WHEN** `path` is `../escape.md`
- **THEN** the response is 400 `invalid_path`

### Requirement: Write path segments must be portable names
`POST /documents` SHALL also answer 400 `invalid_path` for: a segment ending in a dot or starting or ending with whitespace; control, format, bidirectional or lone-surrogate characters; any of `< > : " | ? *`; a Windows device name (`CON`, `PRN`, `AUX`, `NUL`, `COM0`-`COM9`, `LPT0`-`LPT9`, their superscript forms, `CONIN$`, `CONOUT$`, `CLOCK$`) in any case and with any extension; an 8.3 short-name shape such as `hidden~1.md`; and text not in Unicode NFC.

#### Scenario: Device name with an extension
- **WHEN** `path` is `notes/con.txt.md`
- **THEN** the response is 400 `invalid_path`

### Requirement: Write paths must be ones QMD indexes
After the name checks, a write path that does not match the collection's glob (default `**/*.md`, with no wildcard matching a leading dot) SHALL get 400 `pattern_mismatch`. A path the glob matches but QMD would never index, because a segment starts with a dot or is `node_modules`, `.git`, `.cache`, `vendor`, `dist` or `build` in any case, SHALL get 400 `invalid_path`.

#### Scenario: Excluded directory in another case
- **WHEN** `path` is `Vendor/a.md`
- **THEN** the response is 400 `invalid_path`, saying QMD does not index paths under those directories

#### Scenario: Pattern miss
- **WHEN** the collection's glob is `**/*.md` and `path` is `a.txt`
- **THEN** the response is 400 `pattern_mismatch`

### Requirement: Write paths honour the collection's ignore patterns
A write path matching one of the collection's ignore patterns, or lying under an ignored directory, SHALL get 400 `ignored_path`. A collection whose ignore patterns use an extglob, a leading `!`, or more than three wildcards SHALL make every write to it fail with 500 `unsupported_ignore_pattern`.

#### Scenario: Ignored path
- **WHEN** a write path matches one of the collection's ignore patterns
- **THEN** the response is 400 `ignored_path` and nothing is written

### Requirement: Writes are atomic and checked against the filesystem
A write SHALL go to a hidden temporary file named `.memoria-<24 hex>.tmp` in the target's own directory, created exclusively and without following links, flushed to disk, and renamed over the target after containment is checked again. Parent directories SHALL be created one at a time. Every 4xx SHALL mean nothing was written. A check that fails after the rename SHALL answer 500 `landed_unverified`.

#### Scenario: Check fails after the rename
- **WHEN** a check made after the rename fails
- **THEN** the response is 500 `landed_unverified`

### Requirement: Writes refuse aliases, links and paths that change
A write SHALL answer 409 `case_conflict` when any segment differs only in case or normalization from an existing entry, 409 `hard_link` when the target has more than one hard link, 409 `is_directory` when the target is a directory, 409 `not_a_directory` when a parent is a file, 400 `invalid_path` when a symbolic link or junction lies between the root and the target or the target is a link or special file, and 409 `path_changed` when a directory on the path changes during the write.

#### Scenario: Case alias
- **WHEN** `keep.md` exists and a write names `KEEP.md`
- **THEN** the response is 409 `case_conflict` and `keep.md` is unchanged

#### Scenario: Link inside the root
- **WHEN** a parent directory of the target is a symbolic link, even one pointing back inside the root
- **THEN** the response is 400 `invalid_path`

### Requirement: Overwrites keep permissions and stale temporary files are swept
An overwrite SHALL keep the old file's permission bits. Each write SHALL remove `.memoria-*.tmp` files over one hour old from its own directory, best effort.

#### Scenario: Overwrite keeps permissions
- **WHEN** a write replaces a file with mode 600
- **THEN** the new file has mode 600

### Requirement: A write is dropped when its caller has gone
Just before the rename, the sidecar SHALL check whether the caller's connection is still open, and SHALL drop the write, remove the temporary file, and log `write dropped: the caller disconnected` when it is not. The request SHALL end with error `client_gone`, and no job SHALL be queued.

#### Scenario: Caller disconnects mid-write
- **WHEN** the caller closes its connection after sending the body and before the file lands
- **THEN** no file appears at the target and no job is queued for it

### Requirement: Delete removes a file under safety rules only
`DELETE /documents?collection=&path=` SHALL remove the file and answer 202 with `collection`, `path`, `file`, `deleted` and a debounced job that does not embed. It SHALL not apply the collection's glob, its ignore patterns, the excluded directories, the segment limit or the write name rules. The document SHALL stay searchable until the job runs.

#### Scenario: Document outside the glob
- **WHEN** a delete names `old/a.txt` in a collection whose glob is `**/*.md`
- **THEN** the file is removed

### Requirement: Delete refuses unsafe paths
`DELETE /documents` SHALL answer 404 `unknown_collection` for an unknown collection, 400 `invalid_path` for an empty path, an absolute path, a NUL, an empty, `.` or `..` segment, a path resolving outside the root, or a link between the root and the file, and 400 `hidden_path` for any dot-prefixed segment. On Windows it SHALL also refuse with 400 `invalid_path` a segment ending in a dot or space, containing `< > : " | ? *` or a control character, or naming a device.

#### Scenario: Hidden path
- **WHEN** a delete names `.git/config`
- **THEN** the response is 400 `hidden_path`

### Requirement: Delete handles aliases, missing files and links with care
On delete, a case or normalization alias of an existing entry SHALL get 409 `case_conflict`, and a directory 409 `is_directory`. A path with no file, or one that is not a real directory entry such as an 8.3 short name, SHALL answer 202 with `deleted: false` and still queue the job. A link at the last segment SHALL be removed itself. The file SHALL be renamed aside and checked again before it is unlinked.

#### Scenario: Idempotent retry
- **WHEN** the same delete is sent twice
- **THEN** the first answers `deleted: true`, the second answers 202 `deleted: false`, and both return a job

### Requirement: A collection's directory can be checked for emptiness
`GET /collections/{name}/empty` SHALL answer `{ collection, empty }`, where `empty` is true only when the root exists and holds nothing but `.memoria-root` and `.memoria-*.tmp` files. A root that does not exist SHALL read as not empty. An unknown collection SHALL get 404 `unknown_collection`. The check SHALL keep no record.

#### Scenario: Missing root
- **WHEN** the collection's root directory does not exist
- **THEN** the answer is `empty: false`

#### Scenario: Only the marker
- **WHEN** the root holds only `.memoria-root`
- **THEN** the answer is `empty: true`

### Requirement: One job runs at a time and reindex requests do not wait
All index maintenance SHALL run as jobs in one queue, one job at a time, in the order released. When a job with the same collections, `embed` and `force` is already waiting, the sidecar SHALL return that job and release it to run at once, even if it was held by the debounce or a retry delay, instead of queueing another.

#### Scenario: Duplicate request
- **WHEN** `POST /reindex` for `notes` is sent while an identical job is waiting
- **THEN** the response carries the waiting job's id and that job becomes eligible to run now

### Requirement: Reindex requests are checked and queue a scan
`POST /reindex` SHALL take `collections` (1 to 50 names, default every collection), `embed` (default true) and `force` (default false), SHALL answer 400 `unknown_collection` for a name the index does not hold, and SHALL answer 202 `{ job }`. A job SHALL rescan its collections with QMD's update and, when `embed` is true, embed what changed, or everything with `force`.

#### Scenario: Unknown collection
- **WHEN** `POST /reindex` names `nope`
- **THEN** the response is 400 `unknown_collection`

### Requirement: Document writes are debounced into one job per scope
A write or delete SHALL join a waiting job with the same collection and `force`, or create one held until writes for that scope have been quiet for `MEMORIA_QMD_REINDEX_DEBOUNCE_MS` (default 60000, 0 to 3600000), and never longer than `MEMORIA_QMD_REINDEX_MAX_WAIT_MS` (default 300000, not less than the debounce) after its first request.

#### Scenario: Steady ingest
- **WHEN** a write arrives every 30 seconds with the defaults
- **THEN** the job still runs 300 seconds after the first write

### Requirement: A burst of writes shares one job
Each write in a debounced burst SHALL get the same job, whose `reason` SHALL read `POST /documents <file> (+N more)` after N further requests, and whose `embed` SHALL be true if any request asked to embed. A held job SHALL report state `queued`.

#### Scenario: Burst of 25 documents
- **WHEN** 25 documents are written to `claude-sessions` within the debounce window
- **THEN** all 25 responses carry one job id, its reason ends `(+24 more)`, and one scan runs after writes go quiet

### Requirement: Debounced jobs give way to running jobs, retries and shutdown
A running job SHALL never absorb a write or delete; the request SHALL get one follow-up job. With a debounce of 0 the job SHALL be eligible at once. A write to a job waiting on a retry delay SHALL bring its next try forward to the debounce at most, never later. Once shutdown has begun, a write's job SHALL not be held.

#### Scenario: Write during a running scan
- **WHEN** a document is written while that collection's job is running
- **THEN** the response carries a new queued job

### Requirement: Jobs carry their request, timing and attempts
A job SHALL have `id`, `state` (`queued`, `running`, `succeeded` or `failed`), `request` (`collections` or null for all, `embed`, `force`, `reason`), `createdAt`, `startedAt`, `finishedAt`, `result`, `error`, `priority` (`background`), `attempts` (times started) and `worker` (workers that embedded in the latest attempt, comma-separated).

#### Scenario: Fields of a job
- **WHEN** `GET /reindex/jobs/{id}` returns a job
- **THEN** it has `id`, `state`, `request`, `createdAt`, `startedAt`, `finishedAt`, `result`, `error`, `priority` set to `background`, `attempts` and `worker`

### Requirement: Jobs report their outcome honestly
A job's `result` SHALL hold the scan counts (`collections`, `indexed`, `updated`, `unchanged`, `removed`, `skipped`, `needsEmbedding`), the embed summary or null, and metadata counts. The frontmatter metadata SHALL be refreshed after the scan and again at the end. When embedding leaves documents pending, the job SHALL end `failed` with its `result` attached, `embed.docsPending` and `embed.docsDeadLettered` set, and an `error` saying how many.

#### Scenario: Documents left pending
- **WHEN** an embed run finishes with 2 of 10 documents not embedded
- **THEN** the job is `failed`, `result.embed.docsPending` is 2, and `error` begins `2 of 10 documents could not be embedded`

### Requirement: A job that cannot progress waits and retries
When the work cannot make progress yet, such as with no worker or a busy index, the job SHALL go back to `queued` with `error` giving the reason, and retry after 30 seconds, doubling up to 5 minutes, for as long as it takes, with a warning logged each time.

#### Scenario: No worker for embedding
- **WHEN** a job's scan succeeds and no worker can embed
- **THEN** the job returns to `queued` with an `error` saying so, new documents are lexically searchable, and `/ready` shows `jobs.stuck`

### Requirement: Jobs can be listed and fetched
`GET /reindex/jobs` SHALL return `{ jobs }`, most recent first, keeping the last 100 jobs, with the oldest finished jobs dropped first. `GET /reindex/jobs/{id}` SHALL return `{ job }`, or 404 `not_found` with message `No job <id>`.

#### Scenario: Unknown id
- **WHEN** `GET /reindex/jobs/abc` names no job
- **THEN** the response is 404 `not_found`

### Requirement: Jobs persist in their own file
Jobs SHALL persist in a SQLite file beside the index, `<index path>.queue.sqlite` by default or `MEMORIA_QMD_QUEUE_DB_PATH`, never inside QMD's schema, written with full sync as each job changes. The file SHALL hold requests, timestamps, result counts, attempts, worker names and error text, and never document content or credentials.

#### Scenario: Default queue file
- **WHEN** the index is `/data/index.sqlite` and `MEMORIA_QMD_QUEUE_DB_PATH` is unset
- **THEN** jobs persist in `/data/index.sqlite.queue.sqlite`

### Requirement: Jobs survive restarts
After a restart, a waiting job SHALL keep its id and due time, and a job found `running` SHALL run again and count a crash. A job stopped by shutdown SHALL be kept as `queued` and SHALL not count as a crash or a failure. Finished history SHALL also survive, within the cap of 100.

#### Scenario: Restart with a held job
- **WHEN** the sidecar restarts while a debounced job is held
- **THEN** after the restart the job has the same id and runs at its original due time, or at once if that has passed

### Requirement: A job that keeps crashing the process is given up
A job found running by 5 restarts in a row with no progress between SHALL be marked `failed` with error `Gave up after 5 restarts found it running with no progress`; any document written to the index, and a `:retry`, SHALL reset that count.

#### Scenario: A job that crashes the process
- **WHEN** a job is found running at 5 restarts in a row with no progress
- **THEN** it is marked `failed` and is not started again

### Requirement: The queue carries on when its file cannot be written
A failing write to the queue file SHALL be logged, and the queue SHALL carry on in memory, report `persistence.healthy: false`, and write what it missed once the file works again.

#### Scenario: Queue file write fails
- **WHEN** a write to the queue file fails
- **THEN** the failure is logged, jobs carry on in memory, and `GET /queue` reports `persistence.healthy: false`

### Requirement: A damaged or held queue file never stops search
When the queue file holds a row it cannot read, the sidecar SHALL move the row to `jobs_quarantine` and log how many. When SQLite reports the file as corrupt or not a database, the sidecar SHALL rename it, with its `-wal` and `-shm` files, to `<file>.corrupt-<milliseconds>`, keep the 3 most recent such files, warn that its jobs will not run, and start a fresh file.

#### Scenario: Corrupt queue file
- **WHEN** the queue file is not a SQLite database
- **THEN** the sidecar starts, the file is renamed to `*.corrupt-<time>`, and a new queue file is used

### Requirement: A queue file that cannot be opened leaves jobs in memory
Any other failure to open the queue file, such as a file from a newer version or one held by another process, SHALL leave the file untouched and run with jobs in memory, with a warning and `jobs.persistent: false` on `/ready`. The sidecar SHALL hold the file under an exclusive SQLite lock for as long as it runs. A sidecar shut out by another's lock SHALL try again every 30 seconds and, when the file comes free, take it over with its waiting jobs and set-aside documents, and log that it did.

#### Scenario: Second sidecar on one file
- **WHEN** a second sidecar starts on a queue file another holds
- **THEN** it serves search with jobs in memory and `/ready` shows `jobs.persistent: false`, until the first stops and the file comes free

### Requirement: The queue file can be snapshotted for backup
`POST /queue:snapshot` SHALL write a consistent copy of the queue file, jobs and set-aside documents included, to `<queue file>.snapshot` using `VACUUM INTO`, writing first to `<queue file>.snapshot.partial` and renaming it over the last copy, and SHALL answer 200 `{ bytes, sha256 }` with the copy's size and lowercase hex SHA-256. Nothing in the request SHALL choose the location.

#### Scenario: Backup copy
- **WHEN** `POST /queue:snapshot` is called on a sidecar holding its queue file
- **THEN** `<queue file>.snapshot` exists and its SHA-256 equals the response's `sha256`

### Requirement: Snapshots never write through links and need a queue file
A link at the snapshot's location SHALL be replaced, not written through. When no file holds the jobs, because they are in memory only, the last write to the file failed, or shutdown has begun, `POST /queue:snapshot` SHALL answer 409 `queue_not_persistent`. A failed copy SHALL leave the last good copy and no partial file.

#### Scenario: Jobs in memory only
- **WHEN** the queue runs in memory because another process holds the file
- **THEN** the response is 409 `queue_not_persistent`

### Requirement: Operators can pause and resume the queue
`POST /queue:pause` SHALL start no more jobs while a running job runs to its end, and writes SHALL still land and queue their jobs. `POST /queue:resume` SHALL let waiting jobs start. Both SHALL answer `{ paused, jobs }` with counts, SHALL change nothing when repeated, and pause SHALL be held in memory only, so a restart resumes. On shutdown, a paused queue SHALL wait only for the job already running.

#### Scenario: Pause during ingest
- **WHEN** the queue is paused and a document is written
- **THEN** the write answers 202, its job stays `queued`, and it runs after `POST /queue:resume`

### Requirement: Operators can retry a failed job
`POST /queue/jobs/{id}:retry` SHALL queue a failed job again under the same id with a clean crash count and answer 202, or return and release an identical job already waiting instead. It SHALL answer 404 `not_found` for an unknown id, and 409 `not_retryable` unless the job failed.

#### Scenario: Retry a succeeded job
- **WHEN** `POST /queue/jobs/{id}:retry` names a job that succeeded
- **THEN** the response is 409 `not_retryable`

### Requirement: Operators can cancel a job
`POST /queue/jobs/{id}:cancel` SHALL end a waiting job at once as `failed` with error `Cancelled`, and SHALL signal a running job to stop at its next safe point, answering 202 while it may still read `running`. It SHALL answer 404 `not_found` for an unknown id, and 409 `not_cancellable` once the job has finished.

#### Scenario: Cancel a held job
- **WHEN** a debounced job is cancelled
- **THEN** it reports `failed` with error `Cancelled` and its timer is cleared

### Requirement: The queue can be inspected
`GET /queue` SHALL return `paused`; `jobs` counts by state plus `held` (queued jobs waiting on the debounce or a retry delay); `persistence` (`enabled`, `healthy`); `deadLetters`, the number of documents set aside; `classes`, model calls in flight and waiting for `interactive` and `background`; and `workers`, calls per worker by class with the worker's reported queue depth. In local LLM mode `classes` SHALL be zeros and `workers` empty.

#### Scenario: Local mode
- **WHEN** `GET /queue` is called in local mode with one job held
- **THEN** `jobs.queued` and `jobs.held` are 1, `workers` is empty, and both classes report 0 in flight

### Requirement: Set-aside documents can be listed
`GET /queue/dead-letters` SHALL return `{ documents }`, each with `hash`, `path`, `reason` and `at`, oldest first, holding those whose retry is not yet due. Records SHALL live in the queue file's `dead_letters` table, so rebuilding the index keeps them, and SHALL name a path and a fixed reason, never content. A record whose document no longer exists SHALL be removed.

#### Scenario: Local mode
- **WHEN** `GET /queue/dead-letters` is called in local LLM mode
- **THEN** `documents` is empty

### Requirement: Set-aside documents can be cleared
`POST /queue/dead-letters:clear` SHALL let every set-aside document embed again, answer 202 with `documents`, the number of records removed, and `job`, a job that embeds every collection. Removed records SHALL be overwritten on disk and the write-ahead log checkpointed.

#### Scenario: Clear after fixing a worker
- **WHEN** 3 documents are set aside and `POST /queue/dead-letters:clear` is called
- **THEN** the response is 202 with `documents: 3` and a job with `collections: null` and `embed: true`

### Requirement: Set-aside records move out of the index
Records an older build kept in the index's `memoria_dead_letters` table SHALL be moved into the queue file and the table dropped once this sidecar holds the file.

#### Scenario: Records from an older build
- **WHEN** the index holds a `memoria_dead_letters` table and this sidecar holds the queue file
- **THEN** its records are in the queue file's `dead_letters` table and `memoria_dead_letters` is dropped

### Requirement: A scan removes what deleted documents leave behind
After every scan the sidecar SHALL, in one transaction, delete inactive document rows, then any vectors and content no remaining row holds, and SHALL checkpoint and truncate the write-ahead log when it removed anything. Content another document still holds SHALL stay. When another process holds the index, the purge SHALL be skipped with a warning and tried at the next scan.

#### Scenario: Document deleted
- **WHEN** a document is deleted and its collection's job runs
- **THEN** its row, its content and its vectors are gone from the index, unless another document holds the same content

### Requirement: A collection that looks unmounted keeps its rows
Before deciding what a scan removes, the sidecar SHALL write a `.memoria-root` marker into each collection root that holds an active document, best effort. A collection the scan found with no documents SHALL keep its rows, with a warning, unless its root exists and holds `.memoria-root`: a missing or unreadable root reads as a mount that went away, and an unmarked one as the empty folder under a failed mount.

#### Scenario: Mount went away
- **WHEN** a collection's root directory is missing at scan time
- **THEN** its documents stay in the index, text and vectors included, and a warning names the collection

#### Scenario: All documents really deleted
- **WHEN** every document of a marked root is deleted
- **THEN** the next scan removes them from the index
