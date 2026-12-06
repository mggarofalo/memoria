# document-retrieval Specification

## Purpose

Document retrieval reads documents out of the corpus: one at a time with `GET /v1/docs/{id}`, or in a batch with `POST /v1/docs:multiGet` by references, globs, or both. Memoria.Api enforces the glob grammar and request limits, sends the caller's allowlist, `similarFiles: false` and a byte budget to the sidecar, and checks each result again against the scope. The code lives in `src/Memoria.Api/Endpoints/DocumentEndpoints.cs`, `src/Memoria.Api/Search/MultiGetPolicy.cs`, `src/Memoria.Api/Search/ScopedCorpus.cs`, `src/Memoria.Api/Http/CallerScope.cs`, `src/Memoria.Core/Contracts/DocumentContracts.cs`, and the reference handling in `src/Memoria.Core/Sidecar/MemoriaQmdClient.cs` and `BoundedReadStream.cs`. The MCP `get_document` and `get_documents` tools share these rules and are covered by `mcp-server`. General error mapping is covered by `request-tracing-and-errors`.

## Requirements

### Requirement: Document routes and scope
The API SHALL serve `GET /v1/docs/{id}` and `POST /v1/docs:multiGet`, and both SHALL require an authenticated key holding the `read` scope. A request without a valid key SHALL get `401`, and a key without `read` SHALL get `403`.

#### Scenario: Read key fetches a document
- **WHEN** a key with `read` on `claude-sessions` sends `GET /v1/docs/claude-sessions/a.md` and the document exists
- **THEN** the API answers `200` with the document

#### Scenario: Ingest-only key
- **WHEN** a key holding only the `ingest` scope sends `POST /v1/docs:multiGet`
- **THEN** the API answers `403`

### Requirement: Single document reference forms
`GET /v1/docs/{id}` SHALL accept a display path (`collection/path.md`), a `qmd://collection/path.md` URI, or a six-character docid as `id`. An encoded slash (`%2F`, in either case) in `id` SHALL be treated as a literal `/`. Slashes SHALL be kept when the reference is sent to the sidecar, and other characters, such as `#`, SHALL be percent-encoded.

#### Scenario: Display path
- **WHEN** a caller sends `GET /v1/docs/claude-sessions/2026-02-11_2e39c784.md`
- **THEN** the sidecar receives `GET /docs/claude-sessions/2026-02-11_2e39c784.md`

#### Scenario: Encoded slash from a generated client
- **WHEN** a caller sends `GET /v1/docs/claude-sessions%2Fa.md`
- **THEN** the sidecar receives the reference `claude-sessions/a.md`

### Requirement: Line ranges and body options
`GET /v1/docs/{id}` SHALL accept `fromLine` (first line, 1-indexed), `maxLines` (lines from `fromLine`), `lineNumbers` (prefix each line with `N: `) and `body` (`false` returns metadata only). Each one given SHALL be forwarded to the sidecar as a query parameter of the same name, and one not given SHALL not be sent.

#### Scenario: Read around a search hit
- **WHEN** a caller sends `GET /v1/docs/claude-sessions/a.md?fromLine=40&maxLines=5`
- **THEN** the sidecar receives the query `fromLine=40&maxLines=5` followed by the caller's scope parameters and `similarFiles=false`

#### Scenario: Metadata only
- **WHEN** a caller sends `GET /v1/docs/f6feba?body=false`
- **THEN** the sidecar receives `body=false`

### Requirement: Reads carry the caller's limits to the sidecar
Every single-document read SHALL send `similarFiles=false` to the sidecar. A collection-scoped caller's read SHALL also send its allowlist as repeated `collections` parameters, so the sidecar never resolves a reference outside it. An unrestricted caller's read SHALL send no `collections` parameter. A batch read SHALL send `similarFiles: false`, the allowlist as `collections` for a scoped caller, and `maxTotalBytes` set to `Memoria:Search:MaxMultiGetBytes`.

#### Scenario: Scoped key reads one document
- **WHEN** a key scoped to `notes` sends `GET /v1/docs/notes/a.md`
- **THEN** the sidecar request carries `collections=notes` and `similarFiles=false`

#### Scenario: All-collections key batch read
- **WHEN** an all-collections key sends `POST /v1/docs:multiGet` with `{"ids":["notes/a.md"]}`
- **THEN** the sidecar request carries `similarFiles: false` and `maxTotalBytes` 16777216, and no `collections`

### Requirement: Out-of-scope and missing documents look the same
For a collection-scoped caller, a document the sidecar does not find, and a document whose canonical `collection` is outside the caller's scope, SHALL both get `404` with title "Not found", `code` `not_found` and detail "No document matches that reference.". The scope check SHALL compare the `collection` field of the sidecar's response, ordinally, and never the caller's reference. The response SHALL carry no `upstreamStatus`, no `details` and no text from the sidecar's message.

#### Scenario: Document resolves into another collection
- **WHEN** a key scoped to `notes` asks for a reference that the sidecar resolves to a document in `codex-sessions`
- **THEN** the API answers `404` exactly as for a missing document

#### Scenario: Collections differing only by case
- **WHEN** a key scoped to `mixed` asks for a document whose canonical collection is `Mixed`
- **THEN** the API answers `404`, and a key scoped to `Mixed` gets `200`

#### Scenario: Sidecar sends suggestions
- **WHEN** the sidecar answers `404` with a message naming `codex-sessions/secret-plan.md` and `details.similarFiles`
- **THEN** a scoped caller's `404` body contains neither the path nor `similarFiles`, and has `code` `not_found`

### Requirement: Unrestricted callers see the sidecar's miss message without suggestions
For an unrestricted caller, a sidecar `404` SHALL be answered `404` with the sidecar's `code` and message as `detail`. Any `details`, such as `similarFiles`, SHALL be dropped for every caller. `upstreamStatus` SHALL be included only for a caller that may see backend details.

#### Scenario: Missing document, all-collections key
- **WHEN** an all-collections key asks for `near-miss.md` and the sidecar answers `404` with `details.similarFiles` `["codex-sessions/near-miss-2.md"]`
- **THEN** the response is `404` and contains neither `near-miss-2.md` nor `similarFiles`

#### Scenario: Missing document in disabled mode
- **WHEN** authentication is disabled and the sidecar answers `404` with message "Document not found: nope.md"
- **THEN** the API answers `404` with `code` `not_found`, `detail` "Document not found: nope.md", `upstreamStatus` 404 and a `traceId`

### Requirement: References that never reach the sidecar
The API SHALL answer `404` without calling the sidecar when the reference is blank, when it is longer than 1024 characters, or when the caller's scope allows no collection. A reference with a `.` or `..` segment, split on `/` or `\`, SHALL never be sent to the sidecar, so no reference can reach another sidecar route. Such a reference SHALL be treated as a sidecar `not_found`.

#### Scenario: Traversal attempt
- **WHEN** a caller sends `GET /v1/docs/claude-sessions/..%2f..%2fstatus`
- **THEN** the API answers `404` and the sidecar receives no request for `/status`

#### Scenario: Over-long reference
- **WHEN** a caller asks for a reference of 1025 characters
- **THEN** the API answers `404` and the sidecar receives nothing, while a reference of 1024 characters is looked up

### Requirement: A sidecar failure is not passed off as a miss
A sidecar failure other than `404` on a single-document read SHALL be reported as a failure under the status mapping, and SHALL not be turned into a `404`.

#### Scenario: Sidecar down during a read
- **WHEN** a scoped caller reads a document and the sidecar cannot be reached
- **THEN** the API answers `503` with `code` `sidecar_unreachable`, not `404`

### Requirement: Batch request shape
`POST /v1/docs:multiGet` SHALL take a JSON body with `ids` (a list of display paths or docids), `pattern` (one or more comma-separated globs or references), `maxBytes` (per-document body cap), `maxLines`, `lineNumbers` and `includeBody`. At least one of `ids` or `pattern` SHALL be present. An empty `ids` list beside a pattern, and a blank `pattern` beside ids, SHALL be left out of the sidecar request. When both are given, both SHALL be sent.

#### Scenario: Neither ids nor pattern
- **WHEN** a caller sends `{}`
- **THEN** the API answers `400` with `errors.ids` "Provide `ids`, `pattern`, or both."

#### Scenario: Empty ids beside a pattern
- **WHEN** a caller sends `{"ids":[],"pattern":"claude-sessions/*.md"}`
- **THEN** the sidecar request has `pattern` and no `ids`

### Requirement: Batch request limits
The API SHALL refuse a batch request with `400` and a validation problem, before calling the sidecar, when any of these hold: more than 200 `ids`; an id containing a comma; more than 200 plain references across `ids` and `pattern`; a plain reference longer than 1024 characters; more than 10 globs; `maxBytes` outside 1 to 1048576; or `maxLines` below 1. Selectors SHALL be counted after trimming, dropping blanks and removing exact duplicates.

#### Scenario: Ids at and over the limit
- **WHEN** a caller sends 200 ids, and then 201 ids
- **THEN** the first passes validation, and the second gets `400` with "At most 200 ids per request."

#### Scenario: maxBytes ceiling
- **WHEN** a caller sends `maxBytes` 1048577
- **THEN** the API answers `400` with "maxBytes must be between 1 and 1048576."

#### Scenario: maxLines zero
- **WHEN** a caller sends `maxLines` 0
- **THEN** the API answers `400` with "maxLines must be at least 1."

### Requirement: Globs are recognized in ids and pattern
A selector containing any of `* ? { } [ ] ( ) | ! ^ $ \` SHALL be treated as a glob, whether it came in `pattern` or in `ids`. A glob that breaks the glob grammar SHALL be refused with `400` under `pattern`, with a message naming the rule broken, before anything reaches the sidecar.

#### Scenario: Glob in ids
- **WHEN** a caller sends `{"ids":["claude-sessions/(a|b).md"]}`
- **THEN** the API answers `400` under `pattern` and the sidecar receives nothing

### Requirement: Glob grammar
A glob SHALL be at most 256 characters. It SHALL contain only letters, digits, space, `.`, `_`, `-`, `/`, `:`, `*` and `?`, so braces, brackets, parentheses and extglobs are refused. It SHALL not put `*` next to `?`. `**` SHALL be a whole path segment, and a glob SHALL have at most two `**` segments. A glob SHALL have at most 12 wildcards, counting `**` as one.

#### Scenario: Realistic glob
- **WHEN** a caller sends `{"pattern":"claude-sessions/2026-05*.md"}`
- **THEN** the request reaches the sidecar

#### Scenario: Brace expansion
- **WHEN** a caller sends `{"pattern":"claude-sessions/{a,b}.md"}` or `{"ids":["claude-sessions/{a,b}.md"]}`
- **THEN** the API answers `400` under `pattern` and the sidecar receives nothing

#### Scenario: Globstar inside a segment
- **WHEN** a caller sends `{"pattern":"claude-sessions/a**.md"}`
- **THEN** the API answers `400` with "'**' must be a whole path segment."

#### Scenario: Three globstars
- **WHEN** a caller sends `{"pattern":"**/a/**/b/**"}`
- **THEN** the API answers `400` with "A glob may contain at most 2 '**' segments."

### Requirement: Batch results are filtered per result
For a batch read, `docs` SHALL keep only documents whose `collection` is in the caller's scope. `skipped` SHALL keep only entries whose `file` passes the display-path scope check. For a collection-scoped caller, `errors` SHALL always be empty, so a reference that matched nothing the key may read is simply absent. An unrestricted caller SHALL get the sidecar's `errors` list. `truncated` SHALL pass through, meaning globs matched more documents than one request may select.

#### Scenario: Cross-collection glob
- **WHEN** a key scoped to `notes` sends a pattern and the sidecar returns docs, skipped entries and errors from `notes` and `codex-sessions`
- **THEN** the response lists only `notes` docs and skipped entries, and `errors` is empty

#### Scenario: Missing and out-of-scope ids
- **WHEN** a key scoped to `notes` asks for one id that does not exist and one in another collection
- **THEN** both are absent from the response and neither is named in `errors`

### Requirement: Batch response byte budget
The API SHALL hold the batch response to `Memoria:Search:MaxMultiGetBytes` (default 16 MiB) of document bodies, counted in UTF-8 bytes. Walking the documents in order, a document whose body would pass the remaining budget SHALL be moved to `skipped` with reason "Response size budget reached". A document that exactly fills the budget SHALL be kept. The host SHALL refuse to start when `MaxMultiGetBytes` is outside 1 to 268435456.

#### Scenario: Budget out of range
- **WHEN** `Memoria:Search:MaxMultiGetBytes` is 0
- **THEN** the host fails to start naming that key

#### Scenario: Sidecar ignores the budget
- **WHEN** the budget is 10 bytes and the sidecar returns two documents of 6 bytes each
- **THEN** the first is returned and the second is listed under `skipped` with reason "Response size budget reached"

#### Scenario: Budget counts bytes
- **WHEN** a document body has fewer characters than the budget but more UTF-8 bytes
- **THEN** it is skipped

### Requirement: Oversized sidecar batch responses are cut off
The API SHALL read the sidecar's batch response as it arrives, and SHALL stop once it passes six times the byte budget plus 16 MiB. Such a request SHALL be answered `502` with code `sidecar_response_too_large`.

#### Scenario: Runaway sidecar
- **WHEN** the sidecar streams a batch response larger than six times the budget plus 16 MiB
- **THEN** the API stops reading and answers `502` with code `sidecar_response_too_large`

### Requirement: Empty scope batch reads nothing
A caller whose scope allows no collection SHALL get `200` with empty `docs`, `skipped` and `errors` and `truncated` false, and the sidecar SHALL receive no request.

#### Scenario: Key with an empty allowlist
- **WHEN** a read key with no collections sends `{"pattern":"*/*.md"}`
- **THEN** the API answers `200` with an empty result and the sidecar receives nothing

### Requirement: Document shape
A document SHALL be returned with `docid`, `file`, `collection`, `path`, `title`, `context`, `modifiedAt`, `bodyLength`, `fromLine`, `maxLines`, `body` and `metadata`. A batch result SHALL have `docs`, `skipped` (each with `file` and `reason`), `errors` and `truncated`.

#### Scenario: Batch result
- **WHEN** an all-collections key sends a valid batch and the sidecar returns one document and one skipped entry
- **THEN** the response has one entry in `docs` with a `docid`, and one in `skipped` with `file` and `reason`
