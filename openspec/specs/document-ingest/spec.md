# document-ingest Specification

## Purpose

This capability covers writing single documents with `POST /v1/documents` and removing them with `DELETE /v1/documents`: the document envelope, the storage path, version ordering, size and concurrency limits, deletes and the index update they start. It also owns the rules every ingest route shares: access, body content type, opting a collection in, the busy and too-slow answers, and the refusal format. The code is `src/Memoria.Api/Endpoints/IngestEndpoints.cs`, `IngestBody.cs`, `src/Memoria.Api/Ingest/` (`DocumentIngestor.cs`, `IngestSupport.cs`, `IngestLedger.cs`, `CollectionReindexer.cs`), `src/Memoria.Core/Sessions/DocumentEnvelope.cs` and `src/Memoria.Core/Contracts/IngestContracts.cs`. Session transcripts are `session-ingest`, already rendered documents are `rendered-ingest`, and what redaction removes is `redaction`. The per-key ingest rate limit is `api-rate-limits`, and audit records are `api-audit-log`.

## Requirements

### Requirement: Ingest routes need API keys and the ingest scope
Every ingest route SHALL require a valid key with the `ingest` scope and the target collection in the key's allowlist. The ingest routes are `POST` and `DELETE /v1/documents`, `POST` and `GET /v1/ingest/session`, and `POST` and `GET /v1/ingest/rendered`. When `Memoria:Auth:Mode` is `Disabled`, each SHALL answer 404 with code `auth_disabled`. A collection outside the allowlist SHALL get 403 with code `collection_forbidden`, before the collection's ingest settings are read.

#### Scenario: Auth disabled
- **WHEN** `Memoria:Auth:Mode` is `Disabled` and a client sends `POST /v1/documents`
- **THEN** the answer is 404 with code `auth_disabled` and nothing is stored

#### Scenario: Key bound to another collection
- **WHEN** a key with `ingest` scoped to `notes` posts a document for collection `work`
- **THEN** the answer is 403 with code `collection_forbidden` and the sidecar is not called

### Requirement: Restoring deleted content needs an unbound admin key
A request with `restoreDeleted=true` SHALL also need a key that holds the `admin` scope and is bound to no collection. Any other key SHALL get 403 with code `restore_needs_admin`, before the body is read. This applies to `POST /v1/documents` and `POST /v1/ingest/session`.

#### Scenario: Restore with only ingest
- **WHEN** a key with only `ingest` sends `POST /v1/documents?restoreDeleted=true`
- **THEN** the answer is 403 with code `restore_needs_admin` and the body is not read

### Requirement: Body content type is checked after authorization
The `POST` ingest routes SHALL check the body's media type only after authentication and authorization pass. `POST /v1/documents` reads `application/json`, `POST /v1/ingest/rendered` reads `text/markdown`, and `POST /v1/ingest/session` reads `application/x-ndjson`. Another media type SHALL get 415 with code `unsupported_media_type`. Parameters such as `charset` SHALL be accepted, and a request with no `Content-Type` SHALL be read as the route's type.

#### Scenario: Wrong type without the scope
- **WHEN** a key without the `ingest` scope posts `text/plain` to `/v1/documents`
- **THEN** the answer is 403, not 415

#### Scenario: Wrong type with the scope
- **WHEN** a key with `ingest` for the collection posts `text/plain` to `/v1/documents`
- **THEN** the answer is 415 with code `unsupported_media_type`

#### Scenario: Charset parameter
- **WHEN** a client posts a document with `Content-Type: application/json; charset=utf-8`
- **THEN** the body is read as JSON

### Requirement: Collections are opened to ingest by an operator
Ingest SHALL write to or delete from a collection only when `Memoria:Ingest:Collections:<name>:Enabled` is `true`, matched by exact name. Any other collection SHALL get 409 with code `ingest_not_enabled`, for writes and deletes alike.

#### Scenario: Collection not enabled
- **WHEN** a key scoped to `notes` posts a document to `notes` and `Memoria:Ingest:Collections:notes:Enabled` is not set
- **THEN** the answer is 409 with code `ingest_not_enabled`

#### Scenario: Delete in a collection not enabled
- **WHEN** a delete names a collection that is not enabled
- **THEN** the answer is 409 with code `ingest_not_enabled` and nothing is removed

### Requirement: An ingest collection must start empty
The first time ingest uses an enabled collection, the API SHALL ask the sidecar whether its directory is empty. When it holds files, or does not exist, the request SHALL get 409 with code `collection_not_empty` and nothing changes. When it is empty, the API SHALL record the collection as open in the control database and SHALL not ask again. Every file in an open collection then belongs to ingest, so a write replaces whatever is at its path.

#### Scenario: First use of a directory with files
- **WHEN** `notes` is enabled, has never been opened, and its directory holds a file
- **THEN** the answer is 409 with code `collection_not_empty` and the collection stays unopened

#### Scenario: First use of an empty directory
- **WHEN** `notes` is enabled and its directory is empty on first use
- **THEN** the collection is recorded as open, and later requests do not ask the sidecar again

### Requirement: Document envelope fields
`POST /v1/documents` SHALL take a JSON object with `collection`, `source`, `sourceId`, `body` and `updated`, and optional `url`, `title`, `project` and `tags`. A body that is not a JSON object SHALL get 400 with the error "The body must be a JSON object.". `body` SHALL be present and may be empty. Validation errors SHALL be a 400 validation problem keyed by field name.

#### Scenario: Not an object
- **WHEN** the request body is a JSON array
- **THEN** the answer is 400 with a `body` error saying the body must be a JSON object

#### Scenario: Empty body text
- **WHEN** `body` is the empty string and every other required field is valid
- **THEN** the document is accepted

### Requirement: Identity and version validation
`collection`, `source` and `sourceId` SHALL each be present, not blank, at most 1024 characters, and free of NUL. `updated` SHALL be present and no more than one hour ahead of the server's clock. A `collection` that redaction would change SHALL be refused with "collection looks like a credential, so it was not used or logged.", and the answer SHALL not repeat it.

#### Scenario: Missing updated
- **WHEN** a document is posted without `updated`
- **THEN** the answer is 400 with an `updated` error saying it is required because it orders versions

#### Scenario: Version from the future
- **WHEN** `updated` is two hours ahead of the server's clock
- **THEN** the answer is 400 saying updated may not be more than an hour ahead of the server's clock

#### Scenario: NUL in an identity
- **WHEN** `sourceId` holds a NUL character
- **THEN** the answer is 400 for `sourceId`

### Requirement: Document frontmatter
The API SHALL store a document as a YAML frontmatter block, a blank line, and the body. The block SHALL hold, in this order and only when not blank after trimming, `source`, `source_id`, `url`, `title`, `updated`, `date`, `project`, and `tags`. `updated` SHALL be the ISO timestamp with its offset, and `date` its `yyyy-MM-dd`. An empty tag list SHALL be written `tags: []`.

#### Scenario: Full envelope
- **WHEN** a document is posted with every field and `updated` `2026-01-02T03:04:05+00:00`
- **THEN** its frontmatter holds `updated: "2026-01-02T03:04:05+00:00"` and `date: "2026-01-02"` in that order, after `title`

### Requirement: Envelope values cannot break the frontmatter
Every envelope value SHALL be written as a double-quoted YAML scalar. Control characters, line and paragraph separators, a BOM and non-characters SHALL be written as `\uXXXX` or a short escape, so no value can add a key or close the block. Each scalar SHALL be redacted and then cut to 512 UTF-8 bytes as written. Blank tags SHALL be dropped, at most 32 tags kept in order, and each cut to 64 bytes.

#### Scenario: Injection attempt
- **WHEN** `title` is `x"` followed by a newline, `---`, a newline and `injected: true`
- **THEN** the stored frontmatter holds one `title` line with the newline escaped, and no `injected` key

#### Scenario: Long title
- **WHEN** `title` is 2000 ASCII characters
- **THEN** the stored `title` value is cut to 512 bytes

### Requirement: Document storage path
A document's path SHALL be derived only from `source` and `sourceId`, so the same pair always overwrites the same file. It SHALL be `<label>-<digest>.md` in the collection root. The digest SHALL be the first 32 hex characters of SHA-256 over `<length of trimmed source>:<trimmed source><trimmed sourceId>`. The source id SHALL never appear in the path.

#### Scenario: Same identity overwrites
- **WHEN** two documents are posted with `source` `obsidian` and the same `sourceId`
- **THEN** both are stored at the same `obsidian-<32 hex>.md` path

#### Scenario: Traversal in the id
- **WHEN** `sourceId` is `../../etc/passwd`
- **THEN** the path is a flat `<label>-<digest>.md` in the collection root

### Requirement: Path label from the source
The path label SHALL be the source lower-cased, with every character outside `a-z0-9` replaced by `-`, trimmed of `-`, and cut to 32 characters. When that leaves nothing, or when redaction would change the source, the label SHALL be `doc`.

#### Scenario: Source with spaces
- **WHEN** `source` is `My Notes`
- **THEN** the path starts with `my-notes-`

#### Scenario: Credential as a source
- **WHEN** `source` is a string a redaction rule would replace
- **THEN** the path starts with `doc-`

### Requirement: Versions are ordered by updated
The API SHALL keep a ledger in the control database recording, per document, the version of the last write that landed. A write with an older `updated` SHALL get 409 with code `stale_version` and change nothing. An equal `updated` SHALL be a retry and overwrite. A version ahead of the server's clock SHALL be recorded as the clock, so it cannot hold back later honest updates.

#### Scenario: Older version
- **WHEN** a document was stored with `updated` `2026-10-02T00:00:00Z` and the same identity is posted with `2026-10-01T00:00:00Z`
- **THEN** the answer is 409 `stale_version` and the stored file is unchanged

#### Scenario: Same version again
- **WHEN** the same identity is posted twice with the same `updated`
- **THEN** both answers are 202 and the file holds the second body

### Requirement: One upload at a time per document
While an upload of a document holds its lease, another write of it SHALL get 409 with code `ingest_in_progress` and `Retry-After` set to the lease's remaining seconds. A lease SHALL last 5 minutes from each write it begins, and SHALL count only while the process that took it is running. A path the ledger records for another document or session SHALL get 409 with code `path_owned`.

#### Scenario: Concurrent upload
- **WHEN** a write of a document is in flight and a second write of the same identity arrives
- **THEN** the second answer is 409 `ingest_in_progress` with `Retry-After`

#### Scenario: After a restart
- **WHEN** the API restarted while an upload held a lease
- **THEN** the next upload of that document is not refused as in progress

### Requirement: Request body limit
The `POST /v1/documents` body SHALL be limited to twice `Memoria:Ingest:MaxDocumentBytes` plus 64 KiB, since JSON escaping can double the text. A declared length over it SHALL be refused before reading, and an undeclared body SHALL be stopped as it passes it, both with 413 and code `payload_too_large`. Before that answer, the server SHALL read and discard the rest of the body for at most two minutes.

#### Scenario: Declared length too large
- **WHEN** a `POST /v1/documents` declares a `Content-Length` of 5 MiB with default limits
- **THEN** the answer is 413 `payload_too_large` and the sidecar is not called

#### Scenario: Undeclared length
- **WHEN** a chunked body runs past the limit
- **THEN** reading stops there, the answer is 413 `payload_too_large`, and nothing is stored

### Requirement: Stored document size limit
A `body` over `Memoria:Ingest:MaxDocumentBytes` UTF-8 bytes SHALL get 413 with code `document_too_large` and a message telling the caller to split it. A rendered and redacted document over that limit SHALL also get 413 `document_too_large`. The limit SHALL default to 2097152 and be at least 65536.

#### Scenario: Body over the document limit
- **WHEN** `body` is 2.5 MiB of text inside a request under the request limit
- **THEN** the answer is 413 `document_too_large` and the sidecar is not called

### Requirement: Slow uploads time out
The server SHALL cut off a request body arriving slower than `Memoria:Ingest:MinUploadBytesPerSecond` (default 16384) after 10 seconds' grace. A document body SHALL also arrive within `Memoria:Ingest:DocumentUploadDeadline` (default 5 minutes). Past the deadline the answer SHALL be 408 with code `upload_too_slow`, and nothing changes.

#### Scenario: Body that never finishes
- **WHEN** a client sends a document body steadily but it is still arriving after 5 minutes
- **THEN** the answer is 408 `upload_too_slow` and nothing is stored

### Requirement: Large documents are limited at once
Documents over 256 KiB SHALL count against `Memoria:Ingest:MaxConcurrentLargeDocuments` (default 8), from a declared length over that size or the byte that crosses it, until the request ends. Past the limit the request SHALL get 503 with code `ingest_busy`, `Retry-After: 30` and `Connection: close`. Smaller documents SHALL not be held back by it.

#### Scenario: Too many large documents
- **WHEN** 8 documents over 256 KiB are being received and a ninth declares 1 MiB
- **THEN** the ninth gets 503 `ingest_busy` with `Retry-After: 30`

#### Scenario: Small document during a burst
- **WHEN** large documents fill every place and a 10 KiB document arrives
- **THEN** the small document is stored

### Requirement: Redaction and rendering work is bounded
Redaction and rendering jobs over 1 MiB SHALL share `Memoria:Ingest:MaxConcurrentRenders` slots (default 2), for documents and transcripts together. Smaller jobs SHALL have a separate lane of 2, and only one job of 32 MiB or more SHALL run at a time. A job that waits 30 seconds for a slot SHALL get 503 `ingest_busy` with `Retry-After: 5`. A request that runs the process short of memory SHALL get 503 `ingest_busy` with `Retry-After: 30`.

#### Scenario: Slots full
- **WHEN** two large renders hold both slots for over 30 seconds and a third large job waits
- **THEN** the third gets 503 `ingest_busy` with `Retry-After: 5`

### Requirement: Document write answer
A stored document SHALL be answered 202 with `collection`, `path`, `file`, `bytes`, `created`, `redaction`, `redactions`, `refusals` and `jobId`. `jobId` SHALL be the sidecar job that indexes it, and the document SHALL become searchable when that job finishes. A sidecar refusal, such as its 413 `document_too_large`, SHALL be passed on as a problem, and a busy sidecar SHALL be answered 503 with `Retry-After`.

#### Scenario: Stored document
- **WHEN** a valid document is posted to an open collection
- **THEN** the answer is 202 with the stored `path`, `redaction` `enabled` and a `jobId`

#### Scenario: Busy sidecar
- **WHEN** the sidecar answers the write with 503 and `Retry-After`
- **THEN** the answer is 503 with `Retry-After`, and sending it again later stores it

### Requirement: Delete request
`DELETE /v1/documents` SHALL take `collection` and either `path`, a collection-relative path, or `source` and `sourceId`, which name the path a write of that identity uses. A given `path` SHALL be used instead of `source` and `sourceId`. A path SHALL be relative, use forward slashes, have no empty segment and no segment starting with a dot, hold no backslash or NUL, be at most 1024 characters, and not look like a credential, or the answer is 400.

#### Scenario: Delete by identity
- **WHEN** a client sends `DELETE /v1/documents?collection=notes&source=obsidian&sourceId=a.md` for a stored document
- **THEN** the file at that identity's path is removed and the answer is 202 with `deleted: true`

#### Scenario: Path tricks
- **WHEN** `path` is `../other/x.md` or `.git/config`
- **THEN** the answer is 400 for `path` and nothing is removed

### Requirement: Delete outcome
A delete SHALL wait up to `Memoria:Ingest:DeleteWriteWait` (default 30 seconds) for any write of its path, record a tombstone, and then have the sidecar remove the file, running to the end even if the caller leaves. It SHALL answer 202 with `collection`, `path`, `deleted`, `reindexState`, and `reindexJobId` or `reindexInSeconds` when they apply. A path holding nothing SHALL answer `deleted: false`. A session part named by its path SHALL be deleted the same way.

#### Scenario: Nothing there
- **WHEN** a client deletes a path that holds no file
- **THEN** the answer is 202 with `deleted: false` and `reindexState` `not_needed`

#### Scenario: Session part
- **WHEN** a client deletes the path of part 2 of a stored session
- **THEN** the file is removed and the answer is 202 with `deleted: true`

### Requirement: Unconfirmed deletes are safe to repeat
When the wait for a write runs out, or the sidecar gives no answer or a transient one, a delete SHALL answer 503 with code `delete_unconfirmed` and `Retry-After: 5`, and repeating it SHALL be safe. A sidecar refusal on the merits, such as a directory at the path, SHALL be answered as what it is.

#### Scenario: Write still running
- **WHEN** a write of the path does not answer within `DeleteWriteWait`
- **THEN** the delete answers 503 `delete_unconfirmed` with `Retry-After: 5` and changes nothing

#### Scenario: Sidecar unreachable
- **WHEN** the sidecar cannot be reached during the delete
- **THEN** the answer is 503 `delete_unconfirmed`, and the tombstone already keeps a replayed copy out

### Requirement: Index update after a delete
A delete that removed a file SHALL start an index update of its collection, so the document leaves search. With no update started there within `Memoria:Ingest:MinReindexInterval` (default 10 seconds), it SHALL start at once as `started` with `reindexJobId`. Otherwise one more update SHALL be scheduled for the interval's end, shared by the deletes in between, as `scheduled` with `reindexInSeconds`. A delete that removed nothing and owes no update SHALL answer `not_needed`.

#### Scenario: First delete in a while
- **WHEN** a document is deleted and no update ran in the collection in the last 10 seconds
- **THEN** `reindexState` is `started` and `reindexJobId` is set

#### Scenario: Burst of deletes
- **WHEN** a second document is deleted 2 seconds after the first
- **THEN** `reindexState` is `scheduled` with `reindexInSeconds` of 8

### Requirement: A failed index update is owed
When the index update cannot be started, `reindexState` SHALL be `failed`. The collection SHALL then owe an update, and the next delete in it, even one that removes nothing, SHALL start it.

#### Scenario: Update could not start
- **WHEN** the sidecar refuses the update and the same delete is repeated
- **THEN** the first answer says `failed`, and the repeat answers `deleted: false` with `reindexState` `started`

### Requirement: A delete is a tombstone, not a content ban
After a delete, a document SHALL come back only as a write with `updated` later than the delete and content different from the deleted copy. Anything else SHALL get 409 `stale_version`. Content SHALL be compared by a keyed digest of the redacted text without its `updated` and `date` lines. Only the last deleted version SHALL be remembered. `restoreDeleted=true` SHALL store the document regardless.

#### Scenario: Older copy replayed
- **WHEN** a document is deleted and an older copy of it is posted again
- **THEN** the answer is 409 `stale_version`

#### Scenario: Same content under a later date
- **WHEN** a deleted document is posted again with the same body and a later `updated`
- **THEN** the answer is 409 `stale_version`

#### Scenario: Operator restore
- **WHEN** an unbound admin key that also holds `ingest` posts the deleted document with `restoreDeleted=true`
- **THEN** the document is stored and the answer is 202

### Requirement: A delete stops an upload in flight
A delete that takes a path while an upload of it is running SHALL take that upload's lease. The upload SHALL then answer 409 with code `deleted_during_upload` and SHALL store nothing it had not already finished.

#### Scenario: Delete after the claim
- **WHEN** a delete arrives after an upload is accepted but before its write goes out
- **THEN** the upload answers 409 `deleted_during_upload`, and the delete answers `deleted: false`

### Requirement: Content digests are keyed
Every digest of content the ledger stores SHALL be an HMAC-SHA256 under `Memoria:Ingest:DigestKey`, so the database cannot confirm a guessed text. The key SHALL be at least 32 characters and required whenever API keys are on, or the API does not start. Digests made under a key listed in `Memoria:Ingest:PreviousDigestKeys` SHALL still match.

#### Scenario: Rotated key
- **WHEN** `DigestKey` is changed and the old key is put in `PreviousDigestKeys`
- **THEN** a deleted document's same content is still refused

### Requirement: Ingest refusals are problem documents
Every ingest refusal other than a validation error SHALL be an RFC 9457 problem with the HTTP status, `title` `Ingest refused`, a `detail` sentence, a stable `code` extension, and a `traceId`. A refusal that waiting helps SHALL carry `Retry-After`. A body the server cannot read SHALL get its status with code `bad_request_body`.

#### Scenario: Stale version answer
- **WHEN** a write is refused as stale
- **THEN** the body is a problem with status 409, title `Ingest refused` and `code` `stale_version`
