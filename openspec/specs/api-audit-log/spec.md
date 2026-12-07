# api-audit-log Specification

## Purpose

This capability covers the audit trail Memoria.Api keeps of what each API key did: which requests are recorded, the fields of a record, what is never recorded, where records go, and how the table is bounded. The code lives in `src/Memoria.Api/Auth/Audit.cs` (`AuditMiddleware`, `SqliteAuditLog`, `HttpRequestAudit`), with the `audit_log` table defined in `src/Memoria.Api/Auth/ControlDatabase.cs`. Which collections and counts each read, grep, ingest or MCP operation reports is set by those routes and belongs to their specs; the per-request log line is the request-logging spec's; the option keys are in `api-configuration`.

## Requirements

### Requirement: Which requests are audited
In `ApiKey` mode, the server SHALL write one audit record for every request made with a valid API key to a route that requires a scope: the read routes under `/v1`, the ingest routes, `/v1/admin`, `/v1/admin/keys` and the MCP endpoint. This SHALL include requests that end in 403 or 429.

#### Scenario: Insufficient scope is audited
- **WHEN** a key with only `admin` requests `GET /v1/collections` and gets 403
- **THEN** one audit record with status 403 is written for that key

#### Scenario: Rate-limited requests are audited
- **WHEN** a `read` key with a default limit of 5 sends 20 requests to `GET /v1/admin/keys`
- **THEN** 20 audit records exist for the key, 5 with status 403 and 15 with status 429

### Requirement: Which requests are not audited
Requests with no key or an invalid key SHALL NOT be audited. Requests with a valid key to an anonymous route, such as `/health`, SHALL NOT be audited. In `Disabled` mode no audit record SHALL be written and no control database SHALL be needed.

#### Scenario: Anonymous and invalid keys
- **WHEN** requests with no key and with an invalid key reach `/v1/search`
- **THEN** no audit record is written

#### Scenario: Anonymous route with a key
- **WHEN** a valid key requests `/health` and then `GET /v1/collections`
- **THEN** exactly one audit record exists for the key, for the collections request

### Requirement: Audit record fields
Each audit record SHALL hold: an audit id the server generates, 32 lower-case hex characters and never taken from the caller; a UTC timestamp; the public key id; the operation; the collections the request touched; the collections a denied request asked for; the result count; the status; the trace id; a target; and the query.

#### Scenario: A search
- **WHEN** a key bound to `["claude-sessions"]` searches and gets one hit
- **THEN** the record has that key id, operation `search`, collections `["claude-sessions"]`, result count 1, status 200, a timestamp within the request, and no query

#### Scenario: Repeated trace id
- **WHEN** two requests send the same `traceparent`
- **THEN** their records share a trace id but have different audit ids

### Requirement: Operation, status and trace id
The operation SHALL be the route's endpoint name, such as `search`, `createApiKey` or `drainWorker`, or the route pattern when the route has no name, or `mcp.<tool>` for an MCP tool call. The status SHALL be how the operation ended: the HTTP status for REST, and the tool's own outcome for an MCP tool call. The trace id SHALL be the response's `X-Trace-Id`, so it serves only for correlation.

#### Scenario: MCP denial
- **WHEN** an MCP `search` tool call names a collection outside the key's scope
- **THEN** the record has operation `mcp.search`, status 403 although the HTTP status is 200, and the requested collections as the attempted collections

#### Scenario: Unnamed route
- **WHEN** a key sends an MCP `initialize` request to `/mcp`
- **THEN** the record's operation is the route pattern

### Requirement: Denied and failed requests record their outcome
A request refused because it named a collection outside the key's scope SHALL record status 403 and every collection the caller asked for as attempted collections. A request that fails because the sidecar failed SHALL record the status the API answered with. An out-of-scope document read SHALL record status 404, an empty collection list and a result count of 0.

#### Scenario: Forbidden collection over REST
- **WHEN** a key bound to `["claude-sessions"]` searches with `collection=codex-sessions`
- **THEN** the record has status 403 and attempted collections `["codex-sessions"]`

#### Scenario: Out-of-scope document
- **WHEN** a key bound to `["codex-sessions"]` requests a document that is in `claude-sessions`
- **THEN** the record has status 404, collections `[]` and result count 0

### Requirement: What is never recorded
An audit record SHALL NOT hold document content or any key's token or secret. The query field SHALL be null unless `Memoria:Auth:Audit:IncludeQueries` is true. When it is true, the field SHALL hold the search query, grep pattern or document reference the caller sent.

#### Scenario: Queries off by default
- **WHEN** `IncludeQueries` is unset and a key searches for `the-private-question`
- **THEN** neither the audit row nor the audit log line contains `the-private-question`

#### Scenario: Queries opted in
- **WHEN** `IncludeQueries` is true and a key searches for `deploy notes`
- **THEN** the record's query is `deploy notes`

### Requirement: Audit targets
For key management the target SHALL hold the target key's id, scopes, collections and all-collections flag, and nothing derived from its secret. For a single document read, the target SHALL hold the found document's display path, and when nothing in scope was found, the placeholder `[unresolved]` instead of the caller's text.

#### Scenario: Key management target
- **WHEN** an admin issues, rotates and revokes a `read` key bound to `["claude-sessions"]`
- **THEN** the `createApiKey`, `rotateApiKey` and `revokeApiKey` records each name that key's id, scope `read` and collection `claude-sessions`
- **AND** none contains the issued or rotated secret

#### Scenario: Missed read
- **WHEN** a key asks for a document reference that resolves to nothing
- **THEN** the target records the reference as `[unresolved]`

### Requirement: Records go to the table and the log stream
Each record SHALL be written to the `audit_log` table of the control database and logged as one information line (event id 3100). The log line SHALL omit which files an ingest wrote and which document a read found; the table SHALL keep them. A failure to store a record SHALL be logged as an error (event id 3101) and SHALL NOT fail the request.

#### Scenario: Storage failure
- **WHEN** the audit table cannot be written
- **THEN** the request still answers normally and an error log line names the audit id

#### Scenario: Read target stays out of the log
- **WHEN** a key reads a document
- **THEN** the table row's target names the document, and the log line's target is empty

### Requirement: Rows are bounded per key
The table SHALL keep at most `Memoria:Auth:Audit:MaxRowsPerKey` records per key (default 100000), newest first. Older rows of that key SHALL be removed every tenth of the cap in writes, clamped between 1 and 1000 writes, so a key's rows never exceed the cap by more than that. Trimming one key SHALL NOT remove another key's rows. The first time a key's rows are trimmed in a process, the server SHALL log one warning naming the key id and the cap (event id 3102).

#### Scenario: A noisy key
- **WHEN** `MaxRowsPerKey` is 5 and one key writes 40 records after another key wrote one
- **THEN** the noisy key has 5 rows, the newest being its last, and the other key's row remains
- **AND** exactly one trim warning names the noisy key

### Requirement: Rows expire after the retention period
When `Memoria:Auth:Audit:RetentionDays` is greater than 0 (default 90), the server SHALL delete records older than that many days, checking at most once per hour, on a write. A value of 0 or less SHALL keep records forever.

#### Scenario: Old rows pruned
- **WHEN** `RetentionDays` is 90 and a record is written while the table holds a 100-day-old record
- **THEN** the old record is deleted, provided no prune ran in the last hour

#### Scenario: Retention off
- **WHEN** `RetentionDays` is 0
- **THEN** no record is deleted for its age
