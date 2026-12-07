# corpus-search Specification

## Purpose

Corpus search is `GET /v1/search`: hybrid BM25 and vector retrieval over the indexed documents, fused and optionally reranked by the memoria-qmd sidecar. Memoria.Api validates the request, applies configured defaults and the caller's collection scope, and checks every hit again on the way out. The code lives in `src/Memoria.Api/Endpoints/SearchEndpoints.cs`, `src/Memoria.Api/Search/SearchRequestFactory.cs`, `src/Memoria.Api/Search/ScopedCorpus.cs` and `src/Memoria.Core/Contracts/SearchContracts.cs`. The MCP `search` tool shares these rules and is covered by `mcp-server`; error bodies are covered by `request-tracing-and-errors`.

## Requirements

### Requirement: Search route and scope
The API SHALL serve search at `GET /v1/search`, and the route SHALL require an authenticated key holding the `read` scope. A key without `read`, including a key holding only `admin` or `ingest`, SHALL get `403`. A request with no valid key SHALL get `401`.

#### Scenario: Read key searches
- **WHEN** a key with the `read` scope sends `GET /v1/search?query=auth`
- **THEN** the API answers `200` with a search result

#### Scenario: Admin key without read
- **WHEN** a key holding only the `admin` scope sends `GET /v1/search?query=auth`
- **THEN** the API answers `403` and the sidecar receives no request

### Requirement: Query parameters
The search route SHALL accept these query parameters: `query`, `expand`, `collection` (repeatable), `limit`, `minScore`, `rerank`, `intent`, `candidateLimit`, `project` (repeatable), `branch` (repeatable), `since`, `until` and `tag` (repeatable). Each value given SHALL be forwarded to the sidecar's search request, with `tag` sent as `filters.tags`, `project` and `branch` sent as `filters.project` and `filters.branch`, and `since` and `until` sent as `filters.since` and `filters.until`.

#### Scenario: Every parameter forwarded
- **WHEN** a caller sends `query=x&collection=claude-sessions&limit=5&minScore=0.2&rerank=false&intent=auth&candidateLimit=20&project=Receipts&branch=main&since=2026-01-01&until=2026-02-01&tag=a&tag=b`
- **THEN** the sidecar receives a search request with each of those values, and `filters` holds `project`, `branch`, `since`, `until` and `tags` `["a","b"]`

### Requirement: Search request validation
The API SHALL validate a search before it reaches the sidecar, and SHALL answer `400` with a validation problem document whose `errors` object has one entry per offending field. A value that cannot be parsed, such as `limit=ten`, SHALL also get `400`. A refused search SHALL not reach the sidecar.

#### Scenario: Unparseable limit
- **WHEN** a caller sends `GET /v1/search?query=x&limit=ten`
- **THEN** the API answers `400` and the sidecar receives nothing

### Requirement: Search field limits
`query` SHALL be required, not blank, and at most 4000 characters. `limit` SHALL be between 1 and `Memoria:Search:MaxLimit`. `minScore` SHALL be between 0 and 1. `candidateLimit` SHALL be between 1 and 1000. A value on either edge of its range SHALL be accepted.

#### Scenario: Missing or blank query
- **WHEN** a caller sends `GET /v1/search` or `GET /v1/search?query=%20%20`
- **THEN** the API answers `400` with `application/problem+json`, an `errors.query` entry reading "A non-empty query is required.", and a `traceId`

#### Scenario: Query at and over the length limit
- **WHEN** a caller sends a query of 4000 characters, and then one of 4001 characters
- **THEN** the first is accepted, and the second gets `400` with "The query may be at most 4000 characters."

#### Scenario: Several bad fields at once
- **WHEN** a caller sends `query=x&limit=0&minScore=1.5&candidateLimit=0`
- **THEN** the API answers `400` with entries under `limit`, `minScore` and `candidateLimit`, and the sidecar receives nothing

### Requirement: Search defaults
When a caller omits a parameter, the API SHALL apply the configured default. `limit` SHALL default to `Memoria:Search:DefaultLimit` (10). `rerank` SHALL default to `Memoria:Search:RerankByDefault` (`true`). Query expansion SHALL default to `Memoria:Search:ExpandByDefault` (`false`). `minScore` and `candidateLimit` SHALL be left to the sidecar when omitted. Blank text values and lists holding only blank entries SHALL not be sent, and no `filters` object SHALL be sent when every filter is empty.

#### Scenario: A bare query
- **WHEN** a caller sends `GET /v1/search?query=api%20key` to a server with default settings
- **THEN** the sidecar receives `limit` 10, `rerank` true and `expand` false, and no `filters`

#### Scenario: Blank filters
- **WHEN** a caller sends `query=x&project=&intent=%20`
- **THEN** the sidecar request carries no `intent` and no `filters`

### Requirement: Expansion flag on the wire
The API SHALL send `expand: false` to the sidecar only when expansion is off for the request. When the caller passes `expand=true`, or the server expands by default and the caller does not pass `expand=false`, the API SHALL leave the `expand` field out, so that any sidecar version accepts the request. The query text SHALL be sent unchanged in both cases.

#### Scenario: Caller asks for expansion
- **WHEN** a caller sends `query=x&expand=true`
- **THEN** the sidecar request has `query` "x" and no `expand` field

#### Scenario: Server expands by default and caller declines
- **WHEN** `Memoria:Search:ExpandByDefault` is `true` and a caller sends `query=x&expand=false`
- **THEN** the sidecar request carries `expand: false`

### Requirement: Collections searched
The collections sent to the sidecar SHALL be decided in this order. Named collections SHALL be searched as named, after a scope check. With no collection named, a collection-scoped key SHALL search exactly its own collections. With no collection named, an unrestricted caller SHALL search `Memoria:Search:DefaultCollections` when set, and otherwise SHALL send no collection list, so the sidecar uses QMD's default-included collections. Collection names SHALL be compared case-sensitively.

#### Scenario: Scoped key names nothing
- **WHEN** a key scoped to `claude-sessions` and `notes` sends `query=x`
- **THEN** the sidecar receives `collections` `["claude-sessions","notes"]`

#### Scenario: Unrestricted caller with a configured default
- **WHEN** `Memoria:Search:DefaultCollections` is `["default-set"]` and an all-collections key sends `query=x`
- **THEN** the sidecar receives `collections` `["default-set"]`

#### Scenario: Named collections win over the default
- **WHEN** `Memoria:Search:DefaultCollections` is set and an all-collections key sends `query=x&collection=notes`
- **THEN** the sidecar receives `collections` `["notes"]`

### Requirement: Out-of-scope collection is refused
A search that names any collection outside the caller's scope SHALL be refused with `403`, code `collection_forbidden`, and a `collection` extension naming the first offending collection. The refusal SHALL be the same whether or not that collection exists. The sidecar SHALL receive no request.

#### Scenario: Mixed allowed and forbidden
- **WHEN** a key scoped to `notes` sends `query=x&collection=notes&collection=codex-sessions`
- **THEN** the API answers `403` with code `collection_forbidden` and `collection` "codex-sessions"

#### Scenario: Case differs
- **WHEN** a key scoped to `Mixed` sends `query=x&collection=mixed`
- **THEN** the API answers `403`

### Requirement: Empty scope returns nothing
A caller whose scope allows no collection SHALL get an empty result without any request reaching the sidecar. The result SHALL have empty `results`, `total` 0, `tookMs` 0, `degraded` false and empty `degradedReasons`. Its `query` echo SHALL have empty `collections`, `fetched` 0, `rerank` as requested, `filtered` true only when filters were sent, and `limit` as requested.

#### Scenario: Key with an empty allowlist
- **WHEN** a key with the `read` scope and no collections sends `GET /v1/search?query=x`
- **THEN** the API answers `200` with no results and `total` 0
- **AND** the sidecar receives no request

### Requirement: Hits are checked again against the scope
Each hit the sidecar returns SHALL be kept only when its `collection` is in the caller's scope, compared ordinally, and its `file` is a display path whose first segment is in scope. A `file` with a backslash, an empty segment, a `.` or `..` segment, or fewer than two segments SHALL be dropped for every caller. `total` and `query.fetched` SHALL be reduced by the number of hits dropped. `query.collections` SHALL list only the in-scope collections the sidecar reports.

#### Scenario: Sidecar returns another collection
- **WHEN** a key scoped to `notes` searches and the sidecar returns one hit in `notes` and one in `codex-sessions`, with `total` 2
- **THEN** the response holds only the `notes` hit and `total` 1

#### Scenario: Collection field allowed but file elsewhere
- **WHEN** a hit has `collection` "notes" but `file` "codex-sessions/a.md"
- **THEN** that hit is dropped

### Requirement: Result shape
A successful search SHALL answer `200` with `results`, `total`, `tookMs`, `query`, `degraded` and `degradedReasons`. `query` SHALL echo `collections`, `rerank`, `filtered`, `fetched` and `limit` as the sidecar ran them.

#### Scenario: Default search
- **WHEN** the sidecar returns two hits for `query=x`
- **THEN** the response has `total` 2, each hit has a `docid` and a `line`, and `query.rerank` is true

### Requirement: Hit shape
Each hit SHALL carry `docid`, `file`, `collection`, `path`, `title`, `score`, `line`, `snippet`, `context` and `metadata`. `line` SHALL be the 1-indexed line of the best chunk, for use as `fromLine` on the document route. `metadata` SHALL be null for a document without frontmatter, and otherwise carry `project`, `branch`, `date`, `startTime`, `endTime`, `tags`, `sessionId` and `source`.

#### Scenario: Hit leads to a passage
- **WHEN** a hit has `file` "claude-sessions/a.md" and `line` 42
- **THEN** `GET /v1/docs/claude-sessions/a.md?fromLine=42` reads the passage around it

### Requirement: Degraded searches report known reasons only
The API SHALL pass through the sidecar's `degraded` flag, and SHALL pass through only the `degradedReasons` tokens `no_rerank`, `no_expansion`, `cpu_embedding` and `no_vectors`. Any other token SHALL be dropped. A sidecar that omits these fields SHALL produce `degraded` false and an empty `degradedReasons`.

#### Scenario: Unknown reason token
- **WHEN** the sidecar answers `degraded` true with `degradedReasons` `["no_rerank","worker desktop down"]`
- **THEN** the response has `degraded` true and `degradedReasons` `["no_rerank"]`

#### Scenario: Older sidecar
- **WHEN** the sidecar's response has no `degraded` or `degradedReasons` field
- **THEN** the response has `degraded` false and `degradedReasons` `[]`

### Requirement: Sidecar refusals of a search
When the sidecar refuses a search, the API SHALL answer with the status mapping in `request-tracing-and-errors`. A sidecar `400` SHALL reach every caller as `400` with the sidecar's `code` and message, including a collection-scoped caller. A sidecar `503` SHALL carry a `Retry-After` header.

#### Scenario: Sidecar validation error
- **WHEN** the sidecar answers `400` with `{"error":"unknown_collection","message":"Unknown collection(s): claude-sessions"}` to a scoped key's search
- **THEN** the API answers `400` and the body contains "Unknown collection(s): claude-sessions"

#### Scenario: Sidecar busy
- **WHEN** the sidecar answers `503` with `Retry-After: 2`
- **THEN** the API answers `503`, title "Search backend busy", with `Retry-After: 2`

### Requirement: Search configuration bounds
The host SHALL refuse to start when `Memoria:Search:MaxLimit` is outside 1 to 100, or when `Memoria:Search:DefaultLimit` is outside 1 to `MaxLimit`. The startup failure SHALL name the key to fix.

#### Scenario: MaxLimit too high
- **WHEN** `Memoria:Search:MaxLimit` is 101
- **THEN** the host fails to start with "Memoria:Search:MaxLimit must be between 1 and 100 (the sidecar's own ceiling)."
