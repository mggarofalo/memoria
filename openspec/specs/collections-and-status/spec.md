# collections-and-status Specification

## Purpose

Collections and status describe what is indexed, as one caller may see it: `GET /v1/collections` lists the collections, and `GET /v1/status` reports document totals, embedding backlog and per-collection counts. Memoria.Api filters both by the caller's collection scope and withholds whole-index numbers and operator detail from callers who may not see them. The code lives in `src/Memoria.Api/Endpoints/CollectionEndpoints.cs`, `src/Memoria.Api/Search/ScopedCorpus.cs`, `src/Memoria.Api/Endpoints/ContractMapping.cs` and `src/Memoria.Core/Contracts/CollectionContracts.cs`. The MCP `list_collections` and `status` tools return the same data and are covered by `mcp-server`. Readiness is covered by `health-and-readiness`.

## Requirements

### Requirement: Routes and scope
The API SHALL serve `GET /v1/collections` and `GET /v1/status`, and both SHALL require an authenticated key holding the `read` scope. A request without a valid key SHALL get `401`, and a key without `read` SHALL get `403`.

#### Scenario: Admin-only key
- **WHEN** a key holding only the `admin` scope sends `GET /v1/collections`
- **THEN** the API answers `403`

#### Scenario: Read key
- **WHEN** a key with `read` sends `GET /v1/status`
- **THEN** the API answers `200` with an index status

### Requirement: Collection list contents
`GET /v1/collections` SHALL answer `200` with a `collections` array. Each entry SHALL carry `name`, `documents` (the active document count), `lastModified`, `includeByDefault` and `context`. The response SHALL not carry the collection's root directory or glob on the sidecar's host. `lastModified` and `context` SHALL be null when the sidecar has none.

#### Scenario: Two collections
- **WHEN** an all-collections key lists collections and the sidecar reports `claude-sessions` with 1200 documents and context "Claude Code transcripts", and a second collection with no context
- **THEN** the first entry has `name` "claude-sessions", `documents` 1200, `includeByDefault` true and that `context`, and the second has `context` null
- **AND** the body contains no host path or glob pattern

### Requirement: Collections are filtered by scope
`GET /v1/collections` SHALL list only collections in the caller's scope, compared case-sensitively. A caller whose scope allows no collection SHALL get an empty `collections` array.

#### Scenario: Scoped key
- **WHEN** a key scoped to `claude-sessions` lists collections and the sidecar reports `claude-sessions` and `codex-sessions`
- **THEN** the response lists only `claude-sessions`

#### Scenario: Empty allowlist
- **WHEN** a read key with no collections lists collections
- **THEN** the API answers `200` with an empty `collections` array

### Requirement: Status contents
`GET /v1/status` SHALL answer `200` with `totalDocuments`, `needsEmbedding`, `hasVectorIndex`, `collections`, `documentsSetAside` and `unredactedCollections`. Each `collections` entry SHALL carry `name`, `documents` and `lastUpdated`. `hasVectorIndex` SHALL be the sidecar's value for every caller.

#### Scenario: Unrestricted caller
- **WHEN** an all-collections key asks for status and the sidecar reports 1502 documents in total, 3 needing embedding, a vector index, and two collections
- **THEN** the response has `totalDocuments` 1502, `needsEmbedding` 3, `hasVectorIndex` true and two `collections` entries

### Requirement: Scoped status totals
For a collection-scoped caller, `collections` SHALL list only collections in scope. `totalDocuments` SHALL be the sum of `documents` across those collections, and `needsEmbedding` SHALL be null, because the sidecar reports that backlog only for the whole index. For an unrestricted caller, `totalDocuments` SHALL be the sidecar's own total, not the sum of the collections listed, and `needsEmbedding` SHALL be the sidecar's value.

#### Scenario: Scoped key
- **WHEN** a key scoped to `claude-sessions` asks for status and the sidecar reports 1502 in total, 1200 of them in `claude-sessions`
- **THEN** the response has `totalDocuments` 1200, `needsEmbedding` null, and one `collections` entry
- **AND** the body contains neither 1502 nor the other collection's name

#### Scenario: Empty allowlist
- **WHEN** a read key with no collections asks for status
- **THEN** the response has `totalDocuments` 0 and an empty `collections` array

### Requirement: Operator-only status fields
`documentsSetAside`, the count of documents left out of vector search because a worker refused them, SHALL be reported only to a caller that may see backend details: an authenticated key holding `admin` and bound to no collection, or any caller when authentication is disabled. Every other caller SHALL get null. `unredactedCollections`, the collections an operator set to `Redaction = Disabled`, SHALL follow the same rule, listed in ordinal order.

#### Scenario: Reader and admin
- **WHEN** the sidecar reports `documentsSetAside` 4, and an all-collections key with `read` asks, then an all-collections key with `read` and `admin` asks
- **THEN** the reader gets `documentsSetAside` null and the admin gets 4

#### Scenario: Unredacted collection
- **WHEN** collection `open` has redaction disabled, and an unbound admin key with `read` and a reader of `open` both ask for status
- **THEN** the admin gets `unredactedCollections` `["open"]` and the reader gets null

### Requirement: Backend failures on these routes
A sidecar failure on either route SHALL be answered with the status mapping of `request-tracing-and-errors`. An unreachable sidecar SHALL give `503` with code `sidecar_unreachable`. A sidecar `401` or `403` SHALL give `502`. A sidecar `500`, or a success body that is not valid JSON, SHALL give `502`.

#### Scenario: Sidecar down
- **WHEN** a caller lists collections and the sidecar cannot be reached
- **THEN** the API answers `503` with a problem document

#### Scenario: Sidecar rejects the shared secret
- **WHEN** the sidecar answers `401` to `GET /collections`
- **THEN** the API answers `502` with title "Search backend rejected Memoria's credentials"
