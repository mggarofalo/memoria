# mcp-server Specification

## Purpose

The MCP server is Memoria's own outward Model Context Protocol endpoint, which Claude Code and other MCP clients connect to over Streamable HTTP. It offers six read-only tools that go through the same request factories, collection scope and error disclosure rules as the REST read routes, and QMD's own MCP transport is never forwarded. The code lives in `src/Memoria.Api/Mcp/McpHosting.cs` and `src/Memoria.Api/Mcp/MemoriaTools.cs`, with the `Memoria:Mcp` options in `src/Memoria.Api/Configuration/`. The rules each tool shares with REST are specified in `corpus-search`, `corpus-grep`, `document-retrieval` and `collections-and-status`; this spec covers what is specific to MCP.

## Requirements

### Requirement: Endpoint location and switch
The API SHALL serve the MCP endpoint over Streamable HTTP at `Memoria:Mcp:Path` (default `/mcp`) when `Memoria:Mcp:Enabled` is `true` (the default). When `Enabled` is `false`, the path SHALL not be mapped and SHALL answer `404`, while REST keeps working. The host SHALL refuse to start when MCP is enabled and the path is blank, does not start with `/`, or starts with `/v1` in any case, with "Memoria:Mcp:Path must start with '/' and must not sit under /v1.".

#### Scenario: Disabled
- **WHEN** `Memoria:Mcp:Enabled` is `false` and a caller posts to `/mcp`
- **THEN** the API answers `404`, and `GET /health` still answers `200`

#### Scenario: Path under /v1
- **WHEN** `Memoria:Mcp:Path` is `/v1/mcp`
- **THEN** the host fails to start

### Requirement: Endpoint authentication
The MCP endpoint SHALL require an authenticated key holding the `read` scope. A request with no key, or an invalid key, SHALL get `401` with a `WWW-Authenticate: Bearer` challenge. A valid key without `read`, such as an `admin`-only or `ingest`-only key, SHALL get `403`.

#### Scenario: Anonymous
- **WHEN** a caller posts a JSON-RPC request to `/mcp` with no key
- **THEN** the API answers `401` with a `Bearer` challenge

#### Scenario: Admin-only key
- **WHEN** a key holding only `admin` posts to `/mcp`
- **THEN** the API answers `403`

### Requirement: Stateless server
The MCP server SHALL run stateless: `initialize` SHALL succeed without returning an `Mcp-Session-Id` header, and the server SHALL make no server-to-client requests. Each tool call SHALL see the collection scope of the key on that HTTP request, so two keys using the endpoint at the same time each see only their own collections.

#### Scenario: Initialize
- **WHEN** a client posts `initialize` with protocol version `2025-06-18`
- **THEN** the response is successful and carries no `Mcp-Session-Id` header

#### Scenario: Two keys interleaved
- **WHEN** a key scoped to `claude-sessions` and a key scoped to `codex-sessions` call `list_collections` 40 times, interleaved
- **THEN** every call returns only the calling key's collection

### Requirement: Server identity and instructions
The server SHALL identify itself with name `memoria`, title `Memoria` and the API's version. Its instructions SHALL tell the client to start with `search`, adding `intent` for better ranking, then read the passage with `get_document` at the hit's `line`. They SHALL point to `grep` for exact text, to `list_collections` for what is indexed, and say that reranked searches take a few seconds.

#### Scenario: Client connects
- **WHEN** an MCP client initializes against `/mcp`
- **THEN** it sees server name "memoria" and title "Memoria"
- **AND** the instructions begin "Memoria searches the user's own accumulated record: Claude Code and Codex transcripts, issues, notes." and end "Reranked searches take a few seconds."

### Requirement: Tool list and annotations
The server SHALL offer exactly six tools: `search`, `grep`, `get_document`, `get_documents`, `list_collections` and `status`. Each SHALL be annotated read-only and idempotent and SHALL return structured content. `search` SHALL require only `query`, and `grep` SHALL require only `pattern`.

#### Scenario: Listing tools
- **WHEN** a client lists tools
- **THEN** it gets those six names, `search` requires `["query"]` and has an `intent` property, and `grep` requires `["pattern"]` and has a `fixed` property

### Requirement: search tool
The `search` tool SHALL take `query`, `intent`, `collections`, `limit`, `minScore`, `rerank`, `project`, `branch`, `since`, `until`, `tags` and `expand`, and SHALL build its sidecar request with the same defaults, limits and scope rules as `GET /v1/search`. It SHALL not take `candidateLimit`. It SHALL return the same search result as REST.

#### Scenario: Same defaults as REST
- **WHEN** a client calls `search` with `query` "api key auth", `intent` "asp.net core auth", `collections` `["claude-sessions"]` and `project` `["Receipts"]`
- **THEN** the sidecar receives `expand` false, `rerank` true, `limit` 10, those collections, and `filters.project` `["Receipts"]`, with a `request-id` header
- **AND** the structured content has `total` and each hit's `docid` and `line`

#### Scenario: Empty allowlist
- **WHEN** a read key with no collections calls `search`
- **THEN** the tool returns zero results and the sidecar receives no search

### Requirement: grep tool
The `grep` tool SHALL take `pattern`, `fixed`, `ignoreCase`, `word`, `collections`, `paths`, `context`, `filesOnly`, `maxMatches`, `maxPerDocument`, and the filters `project`, `branch`, `since`, `until` and `tags` as top-level arguments. It SHALL send the same sidecar request as `POST /v1/grep` with the filters nested under `filters`.

#### Scenario: Same request as REST
- **WHEN** an unrestricted caller calls `grep` with `pattern` "ECONNRESET:", `fixed` true and `project` `["Memoria"]`
- **THEN** the sidecar receives exactly `{"pattern":"ECONNRESET:","fixed":true,"allCollections":true,"filters":{"project":["Memoria"]}}`

### Requirement: get_document tool
The `get_document` tool SHALL take `reference` (a display path, `qmd://` URI or docid), `fromLine`, `maxLines`, `lineNumbers` and `includeBody`. It SHALL read through the same scope checks as `GET /v1/docs/{id}`, with `includeBody` sent as the sidecar's `body` parameter. A blank `reference` SHALL be a tool error reading "reference is required.".

#### Scenario: Read a passage
- **WHEN** a client calls `get_document` with `reference` "claude-sessions/2026-02-11_2e39c784.md", `fromLine` 40 and `maxLines` 5 in disabled mode
- **THEN** the sidecar receives the query `?fromLine=40&maxLines=5&similarFiles=false` and the structured content holds the document's `docid` and `body`

#### Scenario: Blank reference
- **WHEN** a client calls `get_document` with `reference` " "
- **THEN** the tool error reads "An error occurred invoking 'get_document': reference is required."

### Requirement: get_document hides what a scoped key may not see
For a collection-scoped caller, a missing document and an out-of-scope document SHALL produce the same tool error, "not_found: No document matches that reference.". A reference with a dot segment SHALL never reach another sidecar route.

#### Scenario: Out of scope and missing
- **WHEN** a key scoped to `claude-sessions` asks for a docid that resolves to `codex-sessions`, and then for a missing path whose sidecar error suggests a similar file
- **THEN** both are tool errors with identical text containing "not_found", and neither names the other collection's file or body

#### Scenario: Dot segments
- **WHEN** a scoped key calls `get_document` with `../status`, `claude-sessions/../../status`, `qmd://claude-sessions/../../../status` or `./status`
- **THEN** each is a tool error containing "not_found" and the sidecar's `/status` route is never called

### Requirement: get_documents tool
The `get_documents` tool SHALL take `ids` (up to 200), `pattern`, `maxBytes`, `maxLines` and `includeBody`, and SHALL apply the batch validation, glob grammar, byte budget and per-result filtering of `POST /v1/docs:multiGet`. It SHALL not take `lineNumbers`. When both `ids` and `pattern` are given, both SHALL be sent. An empty `ids` list beside a pattern, and a blank pattern beside ids, SHALL be left out.

#### Scenario: Neither ids nor pattern
- **WHEN** a client calls `get_documents` with `maxBytes` 0 and nothing else
- **THEN** the tool error reads "An error occurred invoking 'get_documents': ids: Provide `ids`, `pattern`, or both. maxBytes: maxBytes must be between 1 and 1048576."

#### Scenario: Scoped batch
- **WHEN** a key scoped to `claude-sessions` calls `get_documents` with pattern `*/*.md` and the sidecar returns docs, skipped entries and errors from two collections
- **THEN** the structured content has one doc, no skipped entries and no errors, and names nothing from `codex-sessions`

### Requirement: list_collections and status tools
The `list_collections` tool SHALL return the same collection list as `GET /v1/collections` for the caller, and the `status` tool SHALL return the same index status as `GET /v1/status`, except that `unredactedCollections` SHALL always be null from the tool. Both SHALL take no arguments.

#### Scenario: Scoped status
- **WHEN** a key scoped to `claude-sessions` calls `status` and the sidecar reports 1502 documents in total, 1200 in that collection
- **THEN** the structured content has `totalDocuments` 1200 and `needsEmbedding` null, and contains neither 1502 nor `codex-sessions`

#### Scenario: Collections without host paths
- **WHEN** a client calls `list_collections`
- **THEN** each entry has `context` and no `path`

### Requirement: Structured content writes null fields
Each tool's structured content SHALL match the tool's own output schema, and SHALL write every property, with null values written as `null` rather than left out. The tool result SHALL also carry the same data as one text content block. This applies only to MCP; REST responses are unchanged.

#### Scenario: Null fields present
- **WHEN** a grep returns no truncation reason, or a document has null `context`, `fromLine`, `maxLines`, `body` and `metadata`
- **THEN** the structured content holds each of those properties with the value `null`

### Requirement: Validation failures are tool errors
A request that fails validation SHALL return a tool result with `isError` true, without calling the sidecar. The text SHALL be "An error occurred invoking '<tool>': " followed by each offending field as "<field>: <message>", separated by spaces.

#### Scenario: Two bad search fields
- **WHEN** a client calls `search` with `query` " " and `limit` 500 on a server whose maximum limit is 50
- **THEN** the tool error reads "An error occurred invoking 'search': query: A non-empty query is required. limit: limit must be between 1 and 50."

#### Scenario: Grep context out of range
- **WHEN** a client calls `grep` with `pattern` "x" and `context` 9
- **THEN** the result is a tool error whose text names `context`, and the sidecar receives nothing

### Requirement: Scope refusals are tool errors
A tool call naming a collection outside the caller's scope SHALL return a tool error with the text "Collection '<name>' is outside this caller's scope." and SHALL not call the sidecar.

#### Scenario: Different case
- **WHEN** a key scoped to `claude-sessions` calls `search` with `collections` `["CODEX-SESSIONS"]`
- **THEN** the result is a tool error containing "outside this caller's scope" and no search reaches the sidecar

### Requirement: Sidecar failures are tool errors with disclosure rules
A sidecar failure during a tool call SHALL return a tool error with the text "<code>: <message>", where code and message follow the same disclosure rules as REST problem documents. When the API would send `Retry-After` for the same failure, the text SHALL end with " Try again in N seconds.". Any other unexpected exception SHALL return a tool error that does not include the exception's message.

#### Scenario: Unreachable sidecar
- **WHEN** a scoped key calls `list_collections` and the sidecar cannot be reached
- **THEN** the tool error contains "sidecar_unreachable" and not the sidecar's address

#### Scenario: Busy sidecar
- **WHEN** the sidecar answers a search with `503` and `Retry-After: 2`
- **THEN** the tool error contains "busy" and "Try again in 2 seconds"

#### Scenario: Missing document, unrestricted caller
- **WHEN** authentication is disabled and the sidecar answers `404` with "Document not found: gone.md"
- **THEN** the tool error reads "An error occurred invoking 'get_document': not_found: Document not found: gone.md"

### Requirement: Tool calls are audited by tool
Each tool call SHALL be audited under the operation `mcp.<tool>`. Because a tool failure travels as HTTP `200`, the audit record SHALL carry the status the call would have had: `400` for a validation failure, `403` for a scope refusal with the collections attempted, `404` for a document not found, the mapped status for a sidecar failure, and `500` for an unexpected exception.

#### Scenario: Blank reference
- **WHEN** a scoped key calls `get_document` with `reference` "  "
- **THEN** the audit record for `mcp.get_document` has status 400

#### Scenario: Unexpected failure
- **WHEN** the sidecar client throws an unexpected exception during `list_collections`
- **THEN** the tool error hides the exception's message and the audit record for `mcp.list_collections` has status 500
