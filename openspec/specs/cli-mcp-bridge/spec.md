# cli-mcp-bridge Specification

## Purpose

This capability covers `memoria mcp`, a stdio bridge for MCP clients that can only start a local process. It relays newline-delimited JSON-RPC from stdin to the server's MCP endpoint over HTTP, with the resolved key, and writes the server's frames to stdout. The code is `cli/cmd/mcp.go` and `cli/internal/mcpbridge`. Key and URL resolution, the plain-http and redirect rules, and redaction are in `cli-foundation`; the server's own MCP tools are in the API's specs.

## Requirements

### Requirement: Upstream endpoint and key
`memoria mcp` SHALL take no positional arguments and POST each relayed message to the server URL joined with `--path`, which defaults to `/mcp`. Requests SHALL carry `Content-Type: application/json` and `Accept: application/json, text/event-stream`. The key SHALL be resolved and attached exactly as for other commands, through the same guarded client, so it goes only to the configured origin and cross-origin redirects are refused.

#### Scenario: Default path
- **WHEN** the server URL is `https://memoria.example.com` and a client sends `initialize`
- **THEN** the bridge sends `POST https://memoria.example.com/mcp` with `Authorization: Bearer <stored key>`

#### Scenario: Custom path
- **WHEN** a user runs `memoria mcp --path /v2/mcp`
- **THEN** messages go to `<server>/v2/mcp`

### Requirement: Stdout carries only protocol frames
The bridge SHALL write to stdout only JSON-RPC frames, each validated as JSON, compacted to one line and ended with a newline. Logs and diagnostics SHALL go to stderr, sanitized for the terminal and scrubbed of credentials. Each frame SHALL have the key in use scrubbed after JSON decoding, so escaped forms are caught, except that a string `id` equal to the id of the request it answers SHALL be kept so the client can match it.

#### Scenario: Key used as an id
- **WHEN** a client sends a request whose string `id` happens to equal the key
- **THEN** the answer carries that same `id` and any other occurrence of the key in the frame is `[REDACTED]`

#### Scenario: Escaped key in a frame
- **WHEN** an upstream frame holds the key written with JSON `\u` escapes
- **THEN** the frame written to stdout holds `[REDACTED]` instead

### Requirement: Startup failures are answered in protocol
When the key or URL cannot be resolved at startup, the bridge SHALL keep running, log the failure to stderr once, and answer every request with a JSON-RPC error carrying that failure. The process SHALL exit 0 when stdin closes.

#### Scenario: Not logged in
- **WHEN** no key is available and a client sends `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`
- **THEN** stdout gets an error answer with `id` 1, code -32001 and a message saying no API key was found
- **AND** the process exits 0 after stdin closes

### Requirement: Inbound message validation
Each non-blank stdin line, with a leading UTF-8 byte order mark and surrounding whitespace removed, SHALL be one JSON object with `"jsonrpc": "2.0"`. Member names SHALL be matched exactly, and a repeated member name SHALL be refused. Invalid JSON SHALL be answered with code -32700. Blank lines SHALL be ignored.

#### Scenario: Not JSON
- **WHEN** a client sends `hello`
- **THEN** stdout gets an error with code -32700

### Requirement: Inbound message shapes
An inbound `id` SHALL be a string or a number, and `"id": null` SHALL count as absent. A message SHALL be either a request or notification (a non-empty string `method` and neither `result` nor `error`) or a response (an `id`, no `method`, and exactly one of `result` or `error`). Valid JSON of the wrong shape, including a batch array, SHALL be answered with code -32600 and a `null` id when the id is unknown.

#### Scenario: Batch
- **WHEN** a client sends `[{"jsonrpc":"2.0","id":1,"method":"ping"}]`
- **THEN** stdout gets an error with code -32600, "message must be a single JSON-RPC object", and `"id":null`

#### Scenario: Mixed frame
- **WHEN** a client sends a message with both `method` and `result`
- **THEN** it is answered with code -32600 and not relayed

### Requirement: Message size limits
A message from the client SHALL be at most `--max-message-bytes`, default 4 MiB, and a frame from the server at most `--max-response-bytes`, default 32 MiB. An oversized client message SHALL be read through its newline, answered with code -32600 "message exceeds the size limit", and the stream SHALL stay in sync for the next message. An oversized upstream frame SHALL fail the request.

#### Scenario: Oversized client message
- **WHEN** a client sends a 5 MiB line followed by a valid request
- **THEN** the first gets a -32600 error and the second is relayed normally

### Requirement: Relaying responses
For a `2xx` JSON response, the bridge SHALL relay its frame. For a `text/event-stream` response, it SHALL relay each `message` event (unnamed or named `message`, with multi-line `data` joined by newlines) as one frame, and close the stream once the request's answer arrives. A `202` or `204` SHALL relay nothing. An upstream body with no usable or an unexpected content type SHALL fail the request.

#### Scenario: Server-sent events
- **WHEN** upstream answers with an event stream holding a notification and then the answer
- **THEN** both frames reach stdout, each on its own line, and the stream is closed

#### Scenario: Notification accepted
- **WHEN** a client sends a notification and upstream answers `202`
- **THEN** nothing is written to stdout

### Requirement: Matching upstream frames to requests
The bridge SHALL relay a frame with a `method` from the server. A response frame SHALL be relayed only when its `id` equals the request's `id` as JSON text; any other response SHALL be dropped with a log line. A request that gets no answer SHALL be answered with an error.

#### Scenario: Answer to another id
- **WHEN** upstream answers request id 1 with a frame whose id is `1.0`
- **THEN** that frame is dropped and the client gets an error for id 1

### Requirement: Session and protocol headers
The bridge SHALL remember the `Mcp-Session-Id` response header and send it on later requests, and SHALL send the `protocolVersion` from the `initialize` result as `Mcp-Protocol-Version`. Each value SHALL be 1 to 256 visible ASCII characters, or it SHALL be ignored.

#### Scenario: After initialize
- **WHEN** `initialize` returns `Mcp-Session-Id: s1` and `protocolVersion` `2025-06-18`
- **THEN** the next request carries `Mcp-Session-Id: s1` and `Mcp-Protocol-Version: 2025-06-18`

### Requirement: Upstream failures become JSON-RPC errors
A failed exchange SHALL be answered, for a request, with a JSON-RPC error whose `data` holds `kind`, and `status`, `retryAfterSeconds` and `traceId` when known. A non-`2xx` response SHALL be classified from at most 64 KiB of its body, as other commands do. A failure for a notification or a client's response SHALL only be logged.

#### Scenario: Rate limited
- **WHEN** upstream answers `429` with `Retry-After: 30` and `X-Trace-Id: t1`
- **THEN** the error has code -32005 and `data` `{"kind":"rate_limited","status":429,"retryAfterSeconds":30,"traceId":"t1"}`

### Requirement: Upstream failure codes
The JSON-RPC error code for a failed exchange SHALL be -32001 for `auth`, -32002 for `forbidden`, -32003 for `not_found`, -32004 for `unavailable` (including a timeout), -32005 for `rate_limited`, -32006 for `insecure`, and -32000 otherwise.

#### Scenario: Redirect to another origin
- **WHEN** upstream redirects to another origin
- **THEN** the client gets an error with code -32006 and the other origin never sees the key

### Requirement: Concurrency
The bridge SHALL run up to 16 exchanges at once, so a slow request does not block others. Requests waiting for a slot SHALL be limited to 1024 messages and 64 MiB; beyond that a request SHALL be answered with an error saying too many requests are waiting.

#### Scenario: Slow request does not block
- **WHEN** one request is waiting on a slow upstream answer and the client sends a second request
- **THEN** the second request is relayed and answered without waiting for the first

### Requirement: Timeouts and cancellation
Each exchange, including time spent waiting, SHALL be limited to 5 minutes, or to `--timeout` when that flag is given; there is no other whole-request timeout. A request that runs out of time SHALL be answered with an `unavailable` error. A `notifications/cancelled` message SHALL cancel the named request, which then gets no answer, and SHALL NOT be relayed upstream.

#### Scenario: Cancelled request
- **WHEN** a client sends request 7 and then `notifications/cancelled` with `requestId` 7 before the answer
- **THEN** the upstream call is cancelled and no answer for 7 is written

#### Scenario: Timeout flag
- **WHEN** a user runs `memoria mcp --timeout 10s` and upstream takes 30 seconds
- **THEN** the request is answered with code -32004 after about 10 seconds

### Requirement: Shutdown
On end of stdin, the bridge SHALL let exchanges in flight finish and then exit 0. On a signal, it SHALL stop reading, cancel what is in flight, and wait at most 2 seconds for it before exiting. A read error on stdin SHALL exit 1. A failure to write a frame to stdout SHALL be logged and SHALL NOT end the bridge.

#### Scenario: Write then close
- **WHEN** a client writes one request and closes stdin at once
- **THEN** the answer is still written before the process exits 0
