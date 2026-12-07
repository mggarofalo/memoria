# rendered-ingest Specification

## Purpose

This capability covers moving an already rendered corpus into Memoria: `POST /v1/ingest/rendered`, which stores markdown someone else rendered at the path it already has, `GET /v1/ingest/rendered`, which says what the ledger holds for that path, and how a raw session upload takes over the migrated documents of the same session. The code is `src/Memoria.Api/Endpoints/IngestEndpoints.cs`, `src/Memoria.Api/Ingest/DocumentIngestor.cs` (`StoreRenderedAsync`, `RenderedStatusAsync`), `IngestLedger.cs` and `SessionIngestor.cs`, and `src/Memoria.Core/Sessions/RenderedDocument.cs`. Access, content types, collection opening, busy answers, deletes and the refusal format are in `document-ingest`; raw transcripts are in `session-ingest`; redaction is in `redaction`; the CLI that pushes a corpus here is `qmd-migration`.

## Requirements

### Requirement: Rendered upload parameters
`POST /v1/ingest/rendered` SHALL take `collection`, `path` and `updated` in the query string and the document as a `text/markdown` body. `collection` SHALL be valid as for any ingest route, and `updated` SHALL be present and at most an hour ahead of the server's clock. Errors SHALL be a 400 validation problem keyed by parameter.

#### Scenario: Missing path
- **WHEN** a rendered document is posted without `path`
- **THEN** the answer is 400 saying path is required because it identifies the document

### Requirement: Rendered paths have one spelling
`path` SHALL be relative to the collection, use forward slashes, and have no empty segment and no segment starting with a dot. It SHALL hold no backslash or NUL and be at most 1024 characters. A path that redaction would change SHALL be refused as looking like a credential.

#### Scenario: Backslash
- **WHEN** `path` is `notes\a.md`
- **THEN** the answer is 400 for `path` and nothing is stored

#### Scenario: Hidden folder
- **WHEN** `path` is `.git/config` or `../x.md`
- **THEN** the answer is 400 for `path`

### Requirement: Scope and collection come before the body
The rendered route SHALL check the key's scope for the collection and the collection's opening to ingest before it reads the body. A key outside the collection SHALL get 403 `collection_forbidden`, and a collection not open to ingest SHALL get 409 `ingest_not_enabled` or `collection_not_empty`.

#### Scenario: Collection not enabled
- **WHEN** a rendered document is posted to a collection that is not enabled
- **THEN** the answer is 409 `ingest_not_enabled` and the body is not read

### Requirement: Rendered body limits
The rendered body SHALL be at most `Memoria:Ingest:MaxDocumentBytes`, or the answer is 413 `payload_too_large`. It SHALL be valid UTF-8, or the answer is 400 with the `body` error "The body must be UTF-8.". Once redacted it SHALL still be at most `MaxDocumentBytes`, or the answer is 413 `document_too_large`. The body SHALL arrive within `DocumentUploadDeadline`, and a body over 256 KiB SHALL count against `MaxConcurrentLargeDocuments`.

#### Scenario: Not UTF-8
- **WHEN** the body holds an invalid UTF-8 byte sequence
- **THEN** the answer is 400 for `body` and nothing is stored

#### Scenario: Over the cap
- **WHEN** a 3 MiB document is posted with default limits
- **THEN** the answer is 413 for that document alone, and it is not split

### Requirement: Rendered documents are kept as they came
The server SHALL store the body at `path` as it came, frontmatter included, except that all of it passes through the collection's redaction decision. It SHALL not trim or rewrite the frontmatter to make it fit.

#### Scenario: Migrated export
- **WHEN** an exporter's file is posted to `2026-01-15_abcdef12.md` with its frontmatter and a token in its body
- **THEN** it is stored at that path with its frontmatter, and the token is replaced

### Requirement: The path is the identity
A rendered document's identity SHALL be its collection and path. Sending it again with an equal `updated` SHALL overwrite with the same result. An older `updated` SHALL get 409 `stale_version`. A deleted path SHALL stay out as `document-ingest` describes, and the route SHALL not delete anything.

#### Scenario: Sent again
- **WHEN** the same document is posted twice with the same `updated`
- **THEN** both answers are 202 and the stored text is the same

#### Scenario: Older copy
- **WHEN** a path was stored with `updated` at 10:00 and a copy dated 09:00 is posted
- **THEN** the answer is 409 `stale_version`

### Requirement: A shorter rendered copy is refused
The server SHALL read how many session messages a rendered document reaches from its frontmatter: `message_start` plus `message_count`, or else `message_end` plus one. When it reaches fewer than the copy recorded at its path, the answer SHALL be 409 `session_shrank` and nothing changes. A document that does not say SHALL not be refused for this.

#### Scenario: Cut copy of a part
- **WHEN** a path holds a part with `message_start: 0` and `message_count: 10`, and a copy saying `message_count: 6` is posted with a later `updated`
- **THEN** the answer is 409 `session_shrank`

### Requirement: Rendered write answer
A stored rendered document SHALL be answered 202 with `collection`, `path`, `file`, `bytes`, `created`, `redaction`, `redactions`, `frontmatter` and `jobId`. `frontmatter` SHALL be `read` when the sidecar parsed the block. Otherwise it SHALL be `missing` when the text does not start with `---`, `past_window` when the block does not close within 8192 characters, and `unparsable` when it closes in time but is not a YAML mapping.

#### Scenario: Long files list
- **WHEN** a posted document's frontmatter closes after 9000 characters
- **THEN** it is stored whole and searchable, and the answer says `frontmatter` `past_window`

#### Scenario: No frontmatter
- **WHEN** a posted document starts with a heading
- **THEN** it is stored and the answer says `frontmatter` `missing`

### Requirement: Rendered document status
`GET /v1/ingest/rendered?collection=&path=` SHALL validate `collection` and `path` as the upload does and answer 200 with `collection`, `path`, `state` and `updated`. `state` SHALL be `none` with nothing recorded, `writing` during a live upload, `complete` once a write landed, `partial` when the last write's outcome is unknown, `deleted`, or `taken_over` once a session owns the path. `updated` SHALL be the recorded version, or null when no write landed.

#### Scenario: A write that never landed
- **WHEN** the only write of a path got a busy answer from the sidecar
- **THEN** the status is `partial` with `updated` null

#### Scenario: Never sent
- **WHEN** the status of a path never posted is asked for
- **THEN** the answer is 200 with `state` `none` and `updated` null

### Requirement: Migrated documents belong to their session
A rendered document whose frontmatter names a `session_id`, wherever in the block, SHALL be recorded as belonging to that session within its own folder. A session upload whose `sessionId` matches SHALL treat the documents in the collection root as its earlier copy. A document with no `session_id`, or naming another session, SHALL not belong to it.

#### Scenario: Document naming another session
- **WHEN** a root document names session B and session A is uploaded
- **THEN** A takes nothing over and the document stays

### Requirement: Only the original copy takes over
A session SHALL take over its migrated documents only when it shows it is the copy in its own project folder. A Codex session always does. A Claude Code session does only when `projectDirectory` is sent and the transcript's first `cwd`, encoded as Claude Code names folders, matches it. A session that cannot show this SHALL take nothing over, and SHALL get 409 `path_owned` when one of its paths is held by an export.

#### Scenario: Claude Code copy that cannot show its folder
- **WHEN** a Claude Code session is uploaded without `projectDirectory` and its file name is held by an export
- **THEN** the answer is 409 `path_owned` with a message saying to send `projectDirectory`

#### Scenario: Resumed copy
- **WHEN** a Claude Code session resumed from another directory is uploaded
- **THEN** it stores under its own suffixed names beside the export, and the export stays

### Requirement: Takeover replaces the migrated text
On takeover, the documents' paths SHALL count as the session's earlier parts. Its parts SHALL overwrite matching names, the rest SHALL be removed as superseded once every part arrives, and the documents' state SHALL become `taken_over`. If the upload fails partway, the documents under other names SHALL stay.

#### Scenario: Takeover in the root
- **WHEN** a Codex export chunk for session U is stored in the collection root and a raw transcript of U is uploaded
- **THEN** the session's parts are written, the export chunk under another name is removed, and the answer is 202

#### Scenario: Failed takeover
- **WHEN** the sidecar stops answering during the takeover upload
- **THEN** the export under another name stays, and the next upload finishes the takeover

### Requirement: Migrated documents guard the takeover
The documents SHALL order and guard a takeover like a stored copy. A session older than them SHALL get 409 `stale_version`. One with fewer messages than they reach SHALL get 409 `session_shrank` unless `allowShrink=true`, and so SHALL any session while one of them does not say how many messages it holds. One still being written SHALL make the session wait with 409 `ingest_in_progress`.

#### Scenario: Document that does not count its messages
- **WHEN** a root document names session U but has no `message_count` and U is uploaded
- **THEN** the answer is 409 `session_shrank` saying the document does not say how many it holds

#### Scenario: Whole copy confirmed
- **WHEN** the same upload is sent with `allowShrink=true`
- **THEN** the session takes the document over

### Requirement: Exports elsewhere are left alone
Rendered documents of a session in a folder other than the collection root SHALL not be replaced, removed or used to limit the session, so search can find the same text twice. A path someone deleted SHALL stay deleted for the session, whichever copy it is.

#### Scenario: Export in another folder
- **WHEN** an export for session U sits under `old-export/` and U is uploaded
- **THEN** the export under `old-export/` is untouched

#### Scenario: Deleted export path
- **WHEN** an export path was deleted and the session that writes that name is uploaded
- **THEN** that part is reported `deleted` with `part_deleted` and is not written

### Requirement: A taken-over path stays the session's
After a takeover, a rendered document posted to that path SHALL get 409 `path_owned`, even after the session's part there was deleted or the session stopped writing that name. A rendered document under a name never used SHALL be stored, and the session's next upload SHALL take it over.

#### Scenario: Rendered copy after takeover
- **WHEN** a session took over `2026-01-15_abcdef12.md` and the old export is posted to that path again
- **THEN** the answer is 409 `path_owned`

#### Scenario: New name beside the session
- **WHEN** a rendered copy is posted under a name the session never wrote
- **THEN** it is stored, and the session's next upload removes it unless it writes that name
