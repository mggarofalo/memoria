# session-ingest Specification

## Purpose

This capability covers storing coding-agent sessions: `POST /v1/ingest/session`, which takes a raw Claude Code or Codex JSONL transcript and renders it into markdown parts, and `GET /v1/ingest/session`, which says how a session's upload ended. It covers parsing both formats, the rendered markdown and its frontmatter, file names, splitting into parts, completeness, re-upload rules and the protection of stored history. The code is `src/Memoria.Api/Endpoints/IngestEndpoints.cs`, `src/Memoria.Api/Ingest/SessionIngestor.cs` and `IngestLedger.cs`, and `src/Memoria.Core/Sessions/`. Access, content types, collection opening, busy answers and the refusal format are in `document-ingest`. Already rendered documents and a session's takeover of them are in `rendered-ingest`. What redaction replaces and the final check on each part are in `redaction`.

## Requirements

### Requirement: Session upload parameters
`POST /v1/ingest/session` SHALL take `collection`, `format`, `sessionId`, `updated`, and optional `projectDirectory`, `allowShrink` and `restoreDeleted` in the query string. `format` SHALL be `claude` or `codex`. `collection` and `sessionId` SHALL be present, not blank, at most 1024 characters and free of NUL. `projectDirectory` SHALL be at most 1024 characters with no NUL, and a blank one counts as absent. `updated` SHALL be present and at most an hour ahead of the server's clock.

#### Scenario: Unknown format
- **WHEN** a session is posted with `format=gemini`
- **THEN** the answer is 400 with a `format` error saying it must be claude or codex

#### Scenario: Missing version
- **WHEN** a session is posted without `updated`
- **THEN** the answer is 400 for `updated` and the body is not read

### Requirement: Transcript body limits
The transcript SHALL be read as a stream of at most `Memoria:Ingest:MaxSessionBytes` (default 268435456). A declared length over it SHALL be refused before reading, and an undeclared body stopped as it passes it, both with 413 `payload_too_large` and nothing written. The body SHALL arrive within `Memoria:Ingest:SessionUploadDeadline` (default 1 hour), or the answer is 408 `upload_too_slow`. Rendering SHALL start only once the body is in.

#### Scenario: Declared length over the limit
- **WHEN** a transcript declares a `Content-Length` of 300 MiB with default limits
- **THEN** the answer is 413 `payload_too_large` before anything is read

### Requirement: Large transcripts are limited at once
Transcripts over 8 MiB SHALL count against `Memoria:Ingest:MaxConcurrentLargeUploads` (default 2) until the request ends. Past the limit a large upload SHALL get 503 `ingest_busy` with `Retry-After: 30`, while documents and smaller transcripts carry on.

#### Scenario: Third large upload
- **WHEN** two transcripts over 8 MiB are being received and a third over 8 MiB arrives
- **THEN** the third gets 503 `ingest_busy` with `Retry-After: 30`

### Requirement: JSONL lines
The renderer SHALL read the body as UTF-8 JSONL, one record a line, skipping a byte order mark at a line's start and ignoring blank lines. A line over 16 MiB SHALL be discarded unbuffered and, like a line of more than 500000 JSON tokens, counted as oversized. A line that is not valid UTF-8 or JSON, or nests deeper than 128, SHALL be counted as malformed. A valid JSON line that is not an object SHALL be counted and skipped. A field of the wrong type SHALL be treated as absent.

#### Scenario: Garbage line in the middle
- **WHEN** one line in the middle of a transcript is not JSON
- **THEN** the other lines are rendered, `read.malformedLines` is 1, and the session stays `partial`

### Requirement: A half-written transcript is not finished
A final line with no newline SHALL not be read, because its writer may still be writing it, and SHALL be counted as unterminated. Such an upload SHALL store what it read, answer 207, and leave the session `partial` until a whole copy is sent.

#### Scenario: Live transcript with a torn last line
- **WHEN** a transcript's last line has no trailing newline
- **THEN** that line is not rendered, `read.unterminatedLines` is 1, and the answer is 207

### Requirement: Read summary
Every upload answer SHALL hold a `read` object with `bytesRead`, `lines`, `messages`, `malformedLines`, `oversizedLines`, `unterminatedLines`, `messagesOverLimit` and `skippedContent`. `skippedContent` SHALL be true when any line or message was lost, and the upload SHALL then not be complete. Counts SHALL never include record contents.

#### Scenario: Clean transcript
- **WHEN** a transcript of 4 well-formed lines holding 3 messages is uploaded
- **THEN** `read.lines` is 4, `read.messages` is 3, and `read.skippedContent` is false

### Requirement: Claude Code messages
For `format=claude`, the renderer SHALL keep only records of `type` `user` or `assistant`. A message's text SHALL be `message.content` when it is a string, or else its `text` blocks joined by a blank line, each stripped of surrounding white space. Thinking, tool calls, tool results, progress and system records SHALL not be rendered. A message that is empty, or exactly `[Request interrupted by user for tool use]`, SHALL be dropped.

#### Scenario: Tool use is left out
- **WHEN** an assistant record holds a `text` block and a `tool_use` block
- **THEN** only the text appears in the rendered message

#### Scenario: Interrupted marker
- **WHEN** a user record's only text is `[Request interrupted by user for tool use]`
- **THEN** no message is rendered for it

### Requirement: Claude Code session metadata
For `format=claude`, the caller's `sessionId` SHALL be the session's id even if records name another. The first non-empty `cwd`, `slug` and `gitBranch` in the transcript SHALL be used. Files named in `file-history-snapshot` records under `snapshot.trackedFileBackups` SHALL become `files_touched`, with backslashes turned into slashes, each attributed to the part holding the message it was first seen at.

#### Scenario: Resumed session naming another id
- **WHEN** a transcript uploaded with `sessionId` A holds records whose `sessionId` is B
- **THEN** its parts carry `session_id` A and A's file names

### Requirement: Codex messages
For `format=codex`, the renderer SHALL read only `session_meta`, `turn_context`, `event_msg`, `compacted` and `response_item` records. Messages SHALL come from `response_item` records whose payload `type` is `message` and `role` is `user` or `assistant`, using `input_text`, `output_text` and `text` blocks. Compaction SHALL not remove earlier messages.

#### Scenario: Developer and tool items
- **WHEN** a Codex transcript holds a `response_item` with role `developer` and a `function_call` item
- **THEN** neither is rendered as a message

### Requirement: Codex turn ids
Each Codex message's turn SHALL be the turn id in its own metadata, else the latest `turn_context`, `task_started` or `turn_started` event's turn id, else `unassigned`.

#### Scenario: No turn known
- **WHEN** a Codex message arrives before any turn event and carries no turn id
- **THEN** its part's `turn_ids` holds `unassigned`

### Requirement: Codex session identity
For `format=codex`, the session id SHALL be the first UUID in `sessionId`, or `sessionId` itself when it holds none. `session_meta` records SHALL supply `id`, the root thread `session_id`, `parent_thread_id`, `forked_from_id`, `agent_path`, `agent_role`, `source` and `cwd`, until one with a `cwd` is seen. When a `session_meta.id` differs from the session id, the upload SHALL be refused with 400 and code `session_id_mismatch`, and nothing changes.

#### Scenario: Rollout file name as session id
- **WHEN** `sessionId` is `rollout-2026-10-01T10-00-00-11111111-2222-4333-8444-555555555555`
- **THEN** the session id used is `11111111-2222-4333-8444-555555555555`

#### Scenario: Another session's transcript
- **WHEN** the transcript's `session_meta.id` names a different UUID from `sessionId`
- **THEN** the answer is 400 `session_id_mismatch` and no file is written

### Requirement: Rendered part body
Each part SHALL be a frontmatter block, a blank line, an optional `# <title>` line and blank line, and the part's messages. Each message SHALL be `## User` or `## Assistant`, a blank line, the text and a newline, with one blank line between messages. A part with no user message SHALL have no title.

#### Scenario: Two messages
- **WHEN** a part holds a user message "Fix the parser, please." and an assistant reply
- **THEN** its body is `# Fix the parser, please.`, then `## User` with the text, then `## Assistant` with the reply

### Requirement: Part titles
For Claude Code, a part's title SHALL be the first line of its first user message, cut to 100 code points. For Codex, it SHALL be the first line of that message by Python's line-splitting rules, cut to 100 code points, with every `#` removed and white space stripped. The title SHALL be taken from redacted text.

#### Scenario: Codex heading
- **WHEN** a Codex part's first user message starts with `## Plan the migration`
- **THEN** its title line is `# Plan the migration`

### Requirement: Rendering is deterministic
The renderer SHALL read nothing but the body and the request's parameters: not the clock, the server's home folder, or the filesystem. The same transcript with the same parameters SHALL always render to the same paths and bytes, so sending it again overwrites.

#### Scenario: Re-render is identical
- **WHEN** the same transcript is uploaded twice with the same parameters
- **THEN** both uploads write the same paths with the same bytes

### Requirement: Claude Code frontmatter
A Claude Code part's frontmatter SHALL hold, in order, `session_id`, `slug`, `date`, `start_time`, `end_time`, `project`, `git_branch`, `chunk_index`, `message_start`, `message_count`, `tags`, optionally `files_touched_truncated`, and `files_touched`. `chunk_index` SHALL be the 1-based part number and `message_start` the 0-based index of its first message. `tags` SHALL be `project/<project>`, and `branch/<branch with / turned into ->` when there is a branch.

#### Scenario: Branch tag
- **WHEN** the session's `gitBranch` is `feature/parity` and its project is `demo-app`
- **THEN** `tags` is `project/demo-app` and `branch/feature-parity`

#### Scenario: Files sorted
- **WHEN** a part's first files seen are `src/zeta.cs`, `src/alpha.cs` and `src/later.cs`
- **THEN** `files_touched` lists them sorted by code point

### Requirement: Codex frontmatter
A Codex part's frontmatter SHALL hold, in order, `session_id`, `root_thread_id`, `parent_thread_id`, `forked_from_id`, `agent`, `agent_path`, `agent_role`, `source_kind`, `date`, `start_time`, `end_time`, `project`, `cwd`, `git_branch`, `chunk_index`, `message_start`, `message_end`, `message_count`, `message_sha256`, optionally `turn_ids_truncated`, and `turn_ids`. `agent` SHALL be `codex` and `git_branch` empty. `root_thread_id` SHALL fall back to the session id.

#### Scenario: Subagent source
- **WHEN** `session_meta.source` is an object with the single key `subagent`
- **THEN** `source_kind` is `subagent`

### Requirement: Codex message digest
A Codex part's `message_sha256` SHALL be the SHA-256 of each of its messages' role, a NUL, its redacted text, and a NUL, in order, and `turn_ids` SHALL be a flow list of the part's distinct turn ids. Because it is taken over redacted text, it SHALL equal the old exporter's digest only for a part in which nothing was redacted.

#### Scenario: Part with no redaction
- **WHEN** a Codex part holds two messages and no rule replaced anything
- **THEN** `message_sha256` is the SHA-256 of `user`, NUL, the first text, NUL, `assistant`, NUL, the second text, NUL

### Requirement: Session dates and times
A session's `date` SHALL be the local date of its earliest valid timestamp, keeping that timestamp's offset, and SHALL be `1970-01-01` when no timestamp is usable. A part's `start_time` and `end_time` SHALL be its first and last message's timestamps in Python `isoformat` form. A message with no time SHALL take the previous bound. A timestamp over 64 characters, or not an ISO 8601 date and time, SHALL be ignored.

#### Scenario: No timestamps
- **WHEN** no record carries a usable timestamp
- **THEN** every part's file name and `date` start with `1970-01-01`

#### Scenario: Offset kept
- **WHEN** the earliest timestamp is `2026-10-01T23:30:00-05:00`
- **THEN** `date` is `2026-10-01`

### Requirement: Session project
The project SHALL come from the first `cwd`, split on both slash kinds. Under a home folder (`/Users/<name>`, `/home/<name>`, `/root` or `C:\Users\<name>`), a path under `Source/<project>` SHALL give `<project>`; otherwise the project is the last segment. For Claude Code, `source` SHALL count as well as `Source` and the home folder itself SHALL give `Home`. With no `cwd`, a Claude Code project SHALL be decoded from `projectDirectory`, or be `unknown`.

#### Scenario: Project under Source
- **WHEN** the first `cwd` is `/Users/alex/Source/demo-app/src`
- **THEN** `project` is `demo-app`

#### Scenario: No cwd and no folder
- **WHEN** a Claude Code transcript has no `cwd` and no `projectDirectory` is sent
- **THEN** `project` is `unknown`

### Requirement: Frontmatter fits the sidecar's metadata window
The renderer SHALL keep each part's frontmatter within 8000 UTF-8 bytes, closing fence included, so it closes inside the sidecar's 8192-character metadata window. Every string SHALL be a double-quoted YAML scalar, redacted and then cut to 512 bytes as written. When `files_touched` or `turn_ids` would overflow, the renderer SHALL keep the leading entries that fit and write `files_touched_truncated` or `turn_ids_truncated` with the number left out.

#### Scenario: Thousands of touched files
- **WHEN** a session's first part touched 5000 files
- **THEN** the part lists as many as fit, `files_touched_truncated` gives the rest, and the frontmatter closes within 8000 bytes

#### Scenario: A cut list alone
- **WHEN** the only thing lost is a cut `files_touched` list
- **THEN** the upload can still be complete

### Requirement: Claude Code file names
Parts SHALL be written flat in the collection root. A Claude Code part SHALL be `<date>_<shortId>.md` for part 1 and `<date>_<shortId>_part-NNN.md` (three digits) after it. `shortId` SHALL be the session id's first 8 characters when it uses only `A-Za-z0-9._-`, and otherwise the first 8 hex characters of its SHA-256. A session id that redaction would change SHALL be replaced by that digest too.

#### Scenario: Ordinary id
- **WHEN** session `abcdef12-3456-7890-abcd-ef1234567890` starting on 2026-10-01 renders to three parts
- **THEN** its files are `2026-10-01_abcdef12.md`, `2026-10-01_abcdef12_part-002.md` and `2026-10-01_abcdef12_part-003.md`

#### Scenario: Hostile id
- **WHEN** a Claude Code session is uploaded with `sessionId` `../../x`
- **THEN** the part's file name uses an 8 hex digest in place of the id and stays in the collection root

### Requirement: Codex file names
A Codex part SHALL be `<date>_codex_<safeId>_chunk-NNNNN.md` (five digits). `safeId` SHALL be the session id when it is 1 to 64 characters of `A-Za-z0-9._-` and neither starts nor ends with a dot. Otherwise it SHALL be the id's first 32 characters with each unsafe run turned into `-`, then `-` and an 8 hex digest of the id.

#### Scenario: UUID session
- **WHEN** Codex session `11111111-2222-4333-8444-555555555555` starting on 2026-09-09 renders to two parts
- **THEN** its files are `2026-09-09_codex_11111111-2222-4333-8444-555555555555_chunk-00001.md` and `_chunk-00002.md`

### Requirement: A resumed Claude Code copy keeps its own names
A Claude Code copy whose first `cwd`, with every non-alphanumeric character turned into `-`, does not match `projectDirectory` (ignoring case) SHALL add `-<8 hex digest of projectDirectory>` to `shortId`. The original in its own folder SHALL keep the plain names, so neither copy overwrites the other.

#### Scenario: Resumed in another directory
- **WHEN** a transcript's first `cwd` encodes to a different folder name from `projectDirectory`
- **THEN** its files carry a `-<digest>` suffix after the short id and the original's files are untouched

### Requirement: A taken short name gets a longer one
When another session already holds a session's short file-name stem and still has files there, the session SHALL retry with `-<digest>` added to the stem, of 8, 16 and then 32 hex characters. A stem SHALL be free again once its owner has no files.

#### Scenario: Two sessions sharing a prefix
- **WHEN** a session whose id starts `abcdef12` is stored and another session whose id also starts `abcdef12` is uploaded
- **THEN** the second is stored under `<date>_abcdef12-<8 hex>.md` and the first is untouched

### Requirement: Splitting into parts
Messages SHALL be grouped greedily into parts, splitting only between messages, where a message costs its role's length plus its code points plus 16. A part SHALL close before a message that would take it past the smaller of 65536 code points and (`MaxDocumentBytes` minus 16384) divided by 4. Splitting SHALL happen after redaction and depend only on earlier text, so appending changes only the last part.

#### Scenario: Appending
- **WHEN** a session is uploaded again with new messages after the old ones
- **THEN** every part but the last renders to the same bytes as before

#### Scenario: Low document limit
- **WHEN** `MaxDocumentBytes` is 65536
- **THEN** parts close at 12288 code points

### Requirement: Giant messages are cut
A message over `MaxDocumentBytes` minus 16384 UTF-8 bytes SHALL be cut into pieces that each fit, never inside a surrogate pair, preferring the last line break within 64K characters before the limit. Each piece SHALL count as a message, so pieces land in separate parts.

#### Scenario: Giant message
- **WHEN** one assistant message is 5 MiB of text and the document limit is 2 MiB
- **THEN** it is cut into pieces in separate parts, every part fits the limit, and all its text arrives

### Requirement: Retention budget
The renderer SHALL keep at most 33554432 UTF-16 code units of session text in memory, charging 64 for each message and touched file. Once a message or file does not fit, it and every later one SHALL be dropped and counted in `read.messagesOverLimit`. What is stored is then a true prefix, and the upload SHALL not be complete.

#### Scenario: Transcript past the budget
- **WHEN** a transcript holds 40 million characters of messages
- **THEN** a prefix of about 32 Mi characters is stored, `read.messagesOverLimit` is above 0, and the answer is 207

### Requirement: Complete uploads answer 202
A session upload SHALL answer 202 only when complete: it had messages, lost none, wrote every part, and removed every superseded part with its index update started or scheduled. Anything less SHALL answer 207 with the same body. The body SHALL hold `collection`, `sessionId`, `format`, `complete`, `retryable`, `parts`, `superseded`, `redaction`, `redactions`, `refusals`, `refusalCount`, `read`, `jobId`, `reindexJobId` and `reindexState`.

#### Scenario: Every part arrives
- **WHEN** a transcript renders to 3 parts and all are written
- **THEN** the answer is 202 with `complete` true and three parts `written`

#### Scenario: Transcript with no messages
- **WHEN** an upload holds no user or assistant text
- **THEN** the answer is 207 with `complete` false, no file is written or removed, and the stored session is unchanged

### Requirement: Part results
Each entry of `parts` SHALL hold `part`, `path` and `state`, which is `written`, `failed`, `deleted` or `not_attempted`. A failed or deleted part SHALL also hold `code` and `message`, and a retryable one `retryable` and `retryAfterSeconds`. `jobId` SHALL be the last written part's indexing job.

#### Scenario: Failed part
- **WHEN** the sidecar refuses part 2 on its merits
- **THEN** part 2's entry holds `state` `failed`, the sidecar's `code`, and `retryable` false

### Requirement: Retry advice
`retryable` SHALL be true only when sending the same upload again can finish it: it had parts, lost no content, kept no superseded part, and no part is deleted or failed for good.

#### Scenario: Busy backend
- **WHEN** an upload stopped because the sidecar was busy
- **THEN** `retryable` is true

#### Scenario: Lost content
- **WHEN** an upload had a malformed line
- **THEN** `retryable` is false

### Requirement: Writing parts in order
Parts SHALL be written in order, each under its path's lock, and each write SHALL run to the sidecar's answer even if the caller disconnects. A part over `MaxDocumentBytes` SHALL fail alone with code `document_too_large`, not retryable, and later parts SHALL still be written. A part the sidecar refuses on its merits SHALL fail alone with the sidecar's code.

#### Scenario: Part too large for the sidecar
- **WHEN** the sidecar refuses part 2 for size
- **THEN** part 2 is `failed` and not retryable, the other parts are written, and the answer is 207

### Requirement: A busy backend stops the upload
When the sidecar is unreachable or busy for a part, that part SHALL fail as retryable with `retryAfterSeconds`, 5 when the sidecar gives none. Every later part SHALL be `not_attempted` and retryable. An unknown collection at the sidecar, or a sidecar that rejects Memoria's secret, SHALL instead be the whole request's error, and the session SHALL stay `partial`.

#### Scenario: Backend down at part 3 of 5
- **WHEN** the sidecar stops answering while part 3 of 5 is written
- **THEN** parts 1 and 2 are `written`, part 3 is `failed` and retryable, parts 4 and 5 are `not_attempted`, and sending the upload again completes it

### Requirement: Superseded parts are removed last
Once every part is written or settled as deleted, the server SHALL delete the paths the ledger holds for this session that are no longer among its parts, and only those. It SHALL then start an index update of the collection as a delete does. A path of another session SHALL never be removed. A path that could not be removed SHALL be listed in `superseded.failed`, and the session stays `partial` and retryable.

#### Scenario: Session that now renders to fewer parts
- **WHEN** a session stored as 3 parts is uploaded with `allowShrink=true` and renders to 1
- **THEN** parts 2 and 3 are deleted after part 1 is written, `superseded.deleted` lists them, and `reindexState` is `started` or `scheduled`

#### Scenario: An upload that failed partway
- **WHEN** a part fails during an upload that renders to fewer parts
- **THEN** no old part is deleted

### Requirement: An upload that lost content keeps old parts
When an upload lost content, the old paths SHALL be kept and listed in `superseded.kept`, and the session SHALL not be complete or retryable.

#### Scenario: Shorter upload with a malformed line
- **WHEN** an upload with a malformed line, sent with `allowShrink=true`, renders to fewer parts than are stored
- **THEN** the old parts stay, `superseded.kept` lists them, and the answer is 207

### Requirement: Session versions and concurrency
Uploads of one session copy SHALL be ordered by `updated`. An older one SHALL get 409 `stale_version`, and an equal one is a retry. A second upload while one is running SHALL get 409 `ingest_in_progress` with `Retry-After`. A path the ledger records for another session or document SHALL get 409 `path_owned`.

#### Scenario: Older upload
- **WHEN** a session was stored with `updated` at 10:00 and an upload dated 09:00 arrives
- **THEN** the answer is 409 `stale_version` and nothing changes

#### Scenario: Two uploads at once
- **WHEN** two uploads of the same session overlap
- **THEN** one is stored and the other gets 409 `ingest_in_progress`

### Requirement: Stored history is protected
Without `allowShrink=true`, an upload with fewer messages than the stored copy SHALL get 409 `session_shrank`. One whose messages do not start with the stored ones SHALL get 409 `lost_content`, whatever its version. Messages SHALL be compared by a keyed digest chain over each message's role and redacted text. `allowShrink=true` SHALL need no scope beyond `ingest`.

#### Scenario: Cut copy
- **WHEN** a session of 10 messages is stored and an upload of its first 6 arrives with a later `updated`
- **THEN** the answer is 409 `session_shrank` and nothing changes

#### Scenario: Rewritten history
- **WHEN** an upload has as many messages as the stored copy but a different first message
- **THEN** the answer is 409 `lost_content`, and the same upload with `allowShrink=true` is stored

### Requirement: A damaged copy still takes new messages
An upload that lost a line other than a torn last line SHALL record no digest chain, so the next upload is compared with it only by message count. A torn last line SHALL not trigger `session_shrank` or `lost_content` on the next upload.

#### Scenario: Next upload after a malformed line
- **WHEN** an upload with a malformed line was stored and a whole copy with more messages follows
- **THEN** the whole copy is stored

### Requirement: Deleted parts stay deleted
A session part removed with `DELETE /v1/documents` SHALL leave the session `partial` and SHALL not be written again by later uploads. Those uploads SHALL report it as `deleted` with code `part_deleted`, write the other parts, and still remove superseded paths. Only `restoreDeleted=true`, with an unbound admin key, SHALL write it again.

#### Scenario: Re-send after a delete
- **WHEN** part 2 of a session was deleted and the same session is uploaded again
- **THEN** part 2 is reported `deleted` with `part_deleted`, the others are `written`, and the answer is 207

#### Scenario: Operator restore
- **WHEN** an unbound admin key with `ingest` uploads the session with `restoreDeleted=true`
- **THEN** part 2 is written again

### Requirement: A delete during an upload wins
When a delete takes a part while its session's upload is running, the upload SHALL stop writing, report that part `deleted`, report the parts after it `not_attempted`, and leave the session `partial`.

#### Scenario: Part deleted mid-upload
- **WHEN** part 2 is deleted while part 1 of a 3-part upload is being written
- **THEN** the upload reports part 2 `deleted` and part 3 `not_attempted`

### Requirement: Session status
`GET /v1/ingest/session` SHALL take `collection`, `format`, `sessionId` and optional `projectDirectory`, validated as for an upload but without `updated`. It SHALL answer 200 with `collection`, `sessionId`, `state`, `updated` and `paths` across every copy recorded under that collection, format and id. `state` SHALL be the worst copy's state in the order `writing`, `partial`, `deleted`, `complete`, or `none` when nothing is recorded.

#### Scenario: Unknown session
- **WHEN** the status of a session never uploaded is asked for
- **THEN** the answer is 200 with `state` `none`, `updated` null and no paths

#### Scenario: Two copies
- **WHEN** a session's original and a resumed copy are both stored complete
- **THEN** the status is `complete`, `updated` is the newer version, and `paths` lists both copies' files

### Requirement: Writing state needs a live lease
The status SHALL report `writing` only for a lease taken by the running process that has not expired. A copy whose upload died with its process SHALL report its recorded state.

#### Scenario: Crashed upload
- **WHEN** the API restarts during an upload
- **THEN** the session's status is `partial`, not `writing`, and its paths are still listed
