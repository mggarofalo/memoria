# corpus-grep Specification

## Purpose

Corpus grep is `POST /v1/grep`: exact text or a regular expression over the indexed documents, which the memoria-qmd sidecar runs with ripgrep. Memoria.Api validates the request against the sidecar's limits, resolves which collections to search from the caller's scope, and checks each match again on the way out. The code lives in `src/Memoria.Api/Endpoints/GrepEndpoints.cs`, `src/Memoria.Api/Search/GrepRequestFactory.cs`, `src/Memoria.Api/Search/ScopedCorpus.cs` and `src/Memoria.Core/Contracts/GrepContracts.cs`. The MCP `grep` tool shares these rules and is covered by `mcp-server`. The sidecar's own grep engine, deadline and concurrency are not covered here.

## Requirements

### Requirement: Grep route and scope
The API SHALL serve grep at `POST /v1/grep` with a JSON body, and the route SHALL require an authenticated key holding the `read` scope. A request without a valid key SHALL get `401`, and a key without `read` SHALL get `403`.

#### Scenario: Read key greps
- **WHEN** a key with the `read` scope sends `POST /v1/grep` with `{"pattern":"ECONNRESET:"}`
- **THEN** the API answers `200` with a grep result

#### Scenario: Ingest-only key
- **WHEN** a key holding only `ingest` sends `POST /v1/grep`
- **THEN** the API answers `403`

### Requirement: Request fields
The grep body SHALL accept `pattern` (required), `fixed`, `ignoreCase`, `word`, `collections`, `paths`, `filters` (with `project`, `branch`, `since`, `until` and `tags`), `context`, `filesOnly`, `maxMatches` and `maxPerDocument`. Each field given SHALL be forwarded to the sidecar under the same name. A field left out SHALL not be sent, so the sidecar's own default applies.

#### Scenario: Only a pattern
- **WHEN** an unrestricted caller sends `{"pattern":"ECONNRESET:"}`
- **THEN** the sidecar receives exactly `{"pattern":"ECONNRESET:","allCollections":true}`

#### Scenario: Every option
- **WHEN** a caller sends `pattern` "foo.bar(", `fixed` true, `ignoreCase` true, `word` false, `collections` `["claude-sessions"]`, `paths` `["claude-sessions/2026-11*.md"]`, `filters` `{"project":["Memoria"],"since":"2026-11-01","tags":[]}`, `context` 2, `filesOnly` false, `maxMatches` 50 and `maxPerDocument` 5
- **THEN** the sidecar receives each of those values, with `filters` holding only `project` and `since`

### Requirement: Blank values are not sent
Blank `paths` entries, blank filter values and empty filter lists SHALL be dropped from the sidecar request, and no `paths` or `filters` field SHALL be sent when nothing is left.

#### Scenario: Blank paths and filters
- **WHEN** a caller sends `{"pattern":"x","paths":[""," "],"filters":{"project":[" "],"since":" ","tags":[]}}`
- **THEN** the sidecar request has neither `paths` nor `filters`

### Requirement: Pattern validation
The API SHALL refuse a grep with `400` and a validation problem under `pattern`, before calling the sidecar, when `pattern` is missing or empty, longer than 1024 characters, or contains a NUL, a line feed or a carriage return.

#### Scenario: Pattern with a line break
- **WHEN** a caller sends `{"pattern":"a\nb"}`
- **THEN** the API answers `400` with `errors.pattern` "The pattern may not contain a NUL or a line break." and the sidecar receives nothing

#### Scenario: Pattern too long
- **WHEN** a caller sends a pattern of 1025 characters
- **THEN** the API answers `400` and the sidecar receives nothing

### Requirement: Option limits
The API SHALL refuse a grep with `400` and a validation problem naming each offending field, before calling the sidecar, when any of these hold. More than 50 non-blank `collections` are named. More than 10 non-blank `paths` are given, or a path breaks the glob grammar of `document-retrieval`. `context` is outside 0 to 3. `maxMatches` is outside 1 to 1000. `maxPerDocument` is outside 1 to 100.

#### Scenario: Out-of-range limits
- **WHEN** a caller sends `context` 4, `maxMatches` 1001, or `maxPerDocument` 101
- **THEN** the API answers `400` with an entry under that field, such as "context must be between 0 and 3."

#### Scenario: Brace glob in paths
- **WHEN** a caller sends `{"pattern":"x","paths":["claude-sessions/{a,b}.md"]}`
- **THEN** the API answers `400` under `paths`

#### Scenario: Collection cap counts only named collections
- **WHEN** a caller names 50 collections plus two blank entries, and then 51 collections
- **THEN** the first passes validation, and the second gets `400` with "At most 50 collections per request."

### Requirement: Collections grepped
The collections a grep searches SHALL be decided in this order. Named collections SHALL be searched as named, after a scope check. With none named, a collection-scoped key SHALL search exactly its own collections and SHALL never send `allCollections`. With none named, an unrestricted caller SHALL search `Memoria:Search:DefaultCollections` when it is set and not empty. Otherwise the API SHALL send `allCollections: true` and no collection list.

#### Scenario: Scoped key names nothing
- **WHEN** a key scoped to `claude-sessions` sends `{"pattern":"ECONNRESET"}`
- **THEN** the sidecar receives `collections` `["claude-sessions"]` and no `allCollections`

#### Scenario: All-collections key names nothing
- **WHEN** an all-collections key sends `{"pattern":"x"}` and no default collections are configured
- **THEN** the sidecar receives `allCollections` true

#### Scenario: Configured default set
- **WHEN** `Memoria:Search:DefaultCollections` is `["claude-sessions"]` and an unrestricted caller names nothing
- **THEN** the sidecar receives `collections` `["claude-sessions"]` and no `allCollections`

### Requirement: Out-of-scope collection is refused
A grep that names a collection outside the caller's scope SHALL get `403` with code `collection_forbidden`, compared case-sensitively, whether or not that collection exists. The sidecar SHALL receive no request.

#### Scenario: Different case
- **WHEN** a key scoped to `claude-sessions` sends `{"pattern":"x","collections":["claude-sessions","CLAUDE-SESSIONS"]}`
- **THEN** the API answers `403` with `collection_forbidden` and the sidecar receives nothing

### Requirement: Empty scope greps nothing
A caller whose scope allows no collection SHALL get `200` with no matches and every count 0, `truncated` false and `truncatedReason` null, and the sidecar SHALL receive no request.

#### Scenario: Key with an empty allowlist
- **WHEN** a read key with no collections sends `{"pattern":"x"}`
- **THEN** the API answers `200` with empty `matches` and the sidecar receives nothing

### Requirement: Matches are checked again against the scope
Each match SHALL be kept only when its `collection` is in the caller's scope, compared ordinally, and its `file` passes the display-path scope check. `documentsMatched` SHALL be the number of distinct `file` values among the matches kept. `documentsSearched`, `documentsSkipped`, `truncated` and `tookMs` SHALL be the sidecar's values.

#### Scenario: Sidecar sends a match from another collection
- **WHEN** a key scoped to `claude-sessions` greps and the sidecar returns one match there and one in another collection
- **THEN** the response holds only the `claude-sessions` match and `documentsMatched` is 1

### Requirement: Result shape
A successful grep SHALL answer `200` with `matches`, `documentsSearched`, `documentsMatched`, `documentsSkipped`, `truncated`, `truncatedReason` and `tookMs`. Each match SHALL carry `docid`, `file`, `collection`, `path`, `line`, `text`, `before`, `after` and `stale`. `file` and `line` SHALL be the address that `GET /v1/docs/{file}?fromLine={line}` reads around. `stale` true SHALL mean the file changed after the index last read it. `truncatedReason` SHALL be written even when null.

#### Scenario: Two matches
- **WHEN** the sidecar returns two matches, the second marked stale
- **THEN** the first has its `file`, `line`, `docid` and `before` lines, the second has `stale` true, and `truncatedReason` is present as null

### Requirement: Truncation reasons are limited to known tokens
When the sidecar reports `truncated` true, the API SHALL pass its `truncatedReason` only when it is one of `max_matches`, `bytes` or `timeout`, and SHALL send null otherwise. When `truncated` is false, `truncatedReason` SHALL be null. A truncated run SHALL still answer `200` with the matches found.

#### Scenario: Timed-out run
- **WHEN** the sidecar answers `truncated` true with `truncatedReason` "timeout"
- **THEN** the response has `truncated` true and `truncatedReason` "timeout"

#### Scenario: Unknown reason
- **WHEN** the sidecar answers `truncated` true with `truncatedReason` "/srv/corpus/x.md"
- **THEN** the response has `truncated` true and `truncatedReason` null

### Requirement: Sidecar refusals of a grep
A sidecar refusal SHALL keep its status and `code`: a `400` such as `invalid_pattern` (backreferences and look-around are refused) SHALL be `400`, and a `501` `grep_unavailable` SHALL be `501`. A sidecar `503` with a retry time, such as `grep_busy`, SHALL be `503` with `Retry-After` set to that time in whole seconds.

#### Scenario: Backreference
- **WHEN** the sidecar answers `400` with `{"error":"invalid_pattern","message":"Invalid pattern: backreferences are not supported"}`
- **THEN** the API answers `400` with `code` `invalid_pattern`

#### Scenario: No ripgrep
- **WHEN** the sidecar answers `501` with `{"error":"grep_unavailable",...}`
- **THEN** the API answers `501` with `code` `grep_unavailable`

#### Scenario: Greps queued up
- **WHEN** the sidecar answers `503` with `Retry-After: 2`
- **THEN** the API answers `503` with `Retry-After: 2`
