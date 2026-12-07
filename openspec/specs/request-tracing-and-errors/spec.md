# request-tracing-and-errors Specification

## Purpose

Request tracing and errors are the HTTP behaviour every Memoria.Api route shares: a trace id returned to the caller and forwarded to the sidecar, one structured log line per request with nothing sensitive in it, and RFC 9457 problem documents whose status and wording depend on what failed and on what the caller may see. The code lives in `src/Memoria.Api/Http/RequestLoggingMiddleware.cs`, `src/Memoria.Api/Http/RequestDetailLogging.cs`, `src/Memoria.Api/Http/MemoriaExceptionHandler.cs`, `src/Memoria.Api/Http/SidecarDisclosure.cs`, `src/Memoria.Api/Sidecar/SidecarCorrelationHandler.cs`, `src/Memoria.Api/Sidecar/SidecarServiceCollectionExtensions.cs`, `src/Memoria.Core/Sidecar/MemoriaQmdClient.cs`, `src/Memoria.Core/Sidecar/SidecarException.cs` and the pipeline in `src/Memoria.Api/Program.cs`. Authentication, rate limiting and the audit table are covered by other specs, as are the ingest-specific refusals this handler also formats.

## Requirements

### Requirement: Trace id on every response
Every response SHALL carry an `X-Trace-Id` header holding the request's W3C trace id, 32 hexadecimal characters. When the request carries a valid W3C `traceparent` header, its trace id SHALL be continued, not replaced.

#### Scenario: New trace
- **WHEN** a caller sends `GET /v1/collections` with no `traceparent`
- **THEN** the response has one `X-Trace-Id` header of 32 characters

#### Scenario: Incoming traceparent
- **WHEN** a caller sends `traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01`
- **THEN** `X-Trace-Id` is `4bf92f3577b34da6a3ce929d0e0e4736`

### Requirement: Trace id forwarded to the sidecar
Every call from Memoria.Api to the sidecar during a request SHALL carry the request's trace id in a `request-id` header and a W3C `traceparent` header containing that trace id, unless the call already has one. Every sidecar call SHALL also carry `User-Agent: Memoria.Api/<version>`, `Accept: application/json`, and, when `Memoria:Sidecar:Secret` is set, `Authorization: Bearer <secret>`.

#### Scenario: Collections call
- **WHEN** a caller sends `GET /v1/collections` and receives `X-Trace-Id` T
- **THEN** the sidecar's request has `request-id` T, a `traceparent` containing T, and a `User-Agent` starting with "Memoria.Api/"

### Requirement: One log line per request
The API SHALL write exactly one structured log line for each request, after it completes, with the fields `Method`, `Route`, `StatusCode`, `ElapsedMs`, `TraceId`, `RemoteIp` and `KeyId`. Its message SHALL read "HTTP {Method} {Route} -> {StatusCode} in {ElapsedMs} ms (trace {TraceId}, from {RemoteIp}, key {KeyId})". `KeyId` SHALL be the public key id, or null. The status SHALL be the final one, including one written by the exception handler.

#### Scenario: Collections request
- **WHEN** a caller sends `GET /v1/collections` and it succeeds
- **THEN** one line is logged at information with `Method` "GET", `Route` "/v1/collections", `StatusCode` 200 and the response's trace id

### Requirement: The log line names the route pattern
The `Route` field SHALL be the route pattern of the endpoint that ran, such as `/v1/docs/{**id}`, or "(no route)" when none matched. It SHALL never be the raw request path, which can carry a document path.

#### Scenario: Document path stays out of the log
- **WHEN** a caller sends `GET /v1/docs/claude-sessions/x.md`
- **THEN** the line's `Route` is "/v1/docs/{**id}" and does not contain the document path

#### Scenario: No route matched
- **WHEN** a request to `/v1/docs/secret/plans.md` matched no endpoint and ended `404`
- **THEN** `Route` is "(no route)" and the message does not contain "secret"

### Requirement: Log level of the request line
The request line SHALL be logged at error level (event 1002) when the status is 500 or higher. It SHALL be logged at debug level (event 1001) for `/health` and `/ready`, matched case-insensitively, when the request carries no valid key. Every other request SHALL be logged at information level (event 1000).

#### Scenario: Server error
- **WHEN** `GET /v1/status` ends `502` because the sidecar failed
- **THEN** its line is at error level

#### Scenario: Anonymous probe
- **WHEN** an anonymous caller sends `GET /HEALTH` or `GET /ready`
- **THEN** its line is at debug level, while `GET /healthz` is at information level

#### Scenario: Keyed probe
- **WHEN** an admin key sends `GET /ready`
- **THEN** its line is at information level, so its trace id can be found

### Requirement: Request details stay out of logs
Unless `Memoria:Logging:RequestDetails` is exactly `Enabled`, the API SHALL keep query strings, request paths and tool arguments out of every log, whatever the logging configuration says. The framework's per-request hosting log SHALL write nothing. Categories starting with `Microsoft.AspNetCore`, `System.Net.Http.HttpClient` and `Microsoft.Extensions.Http` SHALL log only at warning level and above, and `ModelContextProtocol` only at critical.

#### Scenario: Default configuration
- **WHEN** `Memoria:Logging:RequestDetails` is unset and a caller searches for a secret phrase
- **THEN** no log line contains the query string

### Requirement: Logging request details is announced
When `Memoria:Logging:RequestDetails` is exactly `Enabled`, the framework's request logging SHALL work at the configured levels, and the API SHALL log a warning (event 1100) at startup that request details are being logged. Any other value, such as `enabled`, SHALL leave request details out.

#### Scenario: Turned on for debugging
- **WHEN** `Memoria:Logging:RequestDetails` is `Enabled`
- **THEN** startup logs "REQUEST DETAILS ARE BEING LOGGED (Memoria:Logging:RequestDetails = Enabled)..." at warning level under the `Memoria.Api.Http` category

### Requirement: Problem documents carry a trace id
Every problem document the API writes, including validation problems, sidecar failures, scope refusals and the `404` for an unknown route, SHALL use `application/problem+json` and carry a `traceId` extension equal to the request's trace id.

#### Scenario: Validation problem
- **WHEN** a caller sends `GET /v1/search` with no query
- **THEN** the `400` body has content type `application/problem+json` and a non-empty `traceId`

#### Scenario: Unknown route
- **WHEN** a caller sends `GET /v1/nothing-here`
- **THEN** the API answers `404` with `application/problem+json`

### Requirement: Sidecar refusal status mapping
A sidecar `400`, `404`, `409` or `413` SHALL keep its status, with titles "Invalid request", "Not found", "Conflict" and "Payload too large". A `501` SHALL stay `501`, "Search backend cannot do this". A `401` or `403`, meaning Memoria's shared secret is wrong, SHALL be `502`, "Search backend rejected Memoria's credentials". A `503` SHALL stay `503`, titled "Search backend busy" when the sidecar sent `Retry-After` and "Search backend not ready" otherwise.

#### Scenario: Wrong shared secret
- **WHEN** the sidecar answers `403` to `GET /collections`
- **THEN** the API answers `502` with title "Search backend rejected Memoria's credentials"

### Requirement: Sidecar fault status mapping
A sidecar that could not be reached SHALL give `503`, "Search backend unavailable". A timeout SHALL give `504`, "Search backend timed out". Every other sidecar status, an unparseable success body, and a response over its size budget SHALL give `502`, "Search backend error". The problem's `code` SHALL be the sidecar's error code, or one of `sidecar_unreachable`, `sidecar_timeout`, `sidecar_malformed_response` and `sidecar_response_too_large`.

#### Scenario: Timeout
- **WHEN** the sidecar does not answer within `Memoria:Sidecar:Timeout`
- **THEN** the API answers `504` with code `sidecar_timeout`

#### Scenario: Unexpected status
- **WHEN** the sidecar answers `422` to `GET /collections`
- **THEN** the API answers `502`

#### Scenario: Error without an envelope
- **WHEN** the sidecar answers `500` with a body that is not a JSON error envelope
- **THEN** the API answers `502` with code `sidecar_malformed_response`

### Requirement: Retry-After on a busy backend
When the sidecar sent `Retry-After`, the API SHALL send `Retry-After` with that delay rounded up to whole seconds, at least 1. A mapped `503` without a sidecar value SHALL get `Retry-After: 5`. A failure that waiting cannot fix, such as a `400`, SHALL get no `Retry-After`.

#### Scenario: Sidecar says 2 seconds
- **WHEN** the sidecar answers a search with `503` and `Retry-After: 2`
- **THEN** the API answers `503` with `Retry-After: 2`

#### Scenario: Sidecar says zero
- **WHEN** the sidecar answers `503` with `Retry-After: 0`
- **THEN** the API answers with `Retry-After: 1`

#### Scenario: No value
- **WHEN** the sidecar answers `503` without `Retry-After`
- **THEN** the API answers `503` "Search backend not ready" with `Retry-After: 5`

### Requirement: Backend faults are hidden from most callers
For a failure that maps to `500` or higher, a caller that may not see backend details SHALL get only the `code` and the detail "The search backend could not complete this request. Quote the trace id to the operator.", with no `upstreamStatus` and no `details`. A transport failure's message, which names the sidecar's address, SHALL therefore reach only a caller that may see backend details.

#### Scenario: Reader and a sidecar crash
- **WHEN** an all-collections reader lists collections and the sidecar answers `500` with a message naming an index path and `details`
- **THEN** the API answers `502` with `code` "internal", and the body contains neither the path nor `details`

#### Scenario: Reader and an unreachable sidecar
- **WHEN** a reader lists collections and the sidecar cannot be reached
- **THEN** the body contains `sidecar_unreachable` and not the sidecar's host name

### Requirement: Operators see how the backend failed
Only an authenticated `admin` key bound to no collection, or any caller in disabled mode, SHALL see backend details. For a failure that maps to `500` or higher, such a caller SHALL get the sidecar's message as `detail`, and `upstreamStatus` when there was an HTTP answer. It SHALL get `details` only when its scope is not limited to listed collections.

#### Scenario: Unbound admin with read
- **WHEN** a key with `read` and `admin` on all collections lists collections and the sidecar answers `500` with "boom at sidecar"
- **THEN** the body contains "boom at sidecar" and `upstreamStatus`

#### Scenario: Admin bound to collections
- **WHEN** a legacy key holding `read` and `admin` bound to one collection meets the same failure
- **THEN** the body contains neither "boom at sidecar" nor `upstreamStatus`

### Requirement: Sidecar client errors and disclosure
For a sidecar `404`, a collection-scoped caller SHALL get `code` `not_found` and detail "No document matches that reference.", and an unrestricted caller SHALL get the sidecar's code and message. No caller SHALL get the `details` of a `404`. For other client errors, such as `400`, `409` and `413`, every caller SHALL get the sidecar's code and message, and only an unrestricted caller SHALL get `details`. `upstreamStatus` SHALL be included only for a caller that may see backend details.

#### Scenario: Scoped caller and a validation error
- **WHEN** the sidecar answers a scoped caller's search with `400` and "Unknown collection(s): claude-sessions"
- **THEN** the API answers `400` with that message as `detail`

#### Scenario: Unrestricted operator and a miss
- **WHEN** the sidecar answers `404` with code `document_missing`, message "No document notes/a.md" and `details`, for an unrestricted caller that may see backend details
- **THEN** the problem has `code` "document_missing", that message, `upstreamStatus` 404 and no `details`

### Requirement: Collection scope refusal
A request naming a collection outside the caller's scope SHALL get `403` with title "Collection outside caller scope", detail "Collection '<name>' is outside this caller's scope.", `code` `collection_forbidden` and a `collection` extension naming it.

#### Scenario: Forbidden collection
- **WHEN** a key scoped to `open` names `closed`
- **THEN** the API answers `403` with `collection` "closed" and `code` "collection_forbidden"

### Requirement: Unreadable request bodies
A request body over the server's size limit SHALL get `413` with `code` `payload_too_large` and detail "The request body is too large.". Any other body the server could not read SHALL keep the framework's status with `code` `bad_request_body` and detail "The request body could not be read.", without the framework's own wording.

#### Scenario: Body too large
- **WHEN** a request body passes the server's limit
- **THEN** the API answers `413` with `code` `payload_too_large`

### Requirement: Sidecar failures are logged without caller data
A sidecar failure that maps to `500` or higher SHALL be logged at error level (event 2000) with its code and upstream status, which is null for a transport failure. A sidecar refusal below `500` SHALL be logged at information level (event 2001) with its code and upstream status, and without the sidecar's message, which can quote a document reference.

#### Scenario: Sidecar rejection
- **WHEN** the sidecar answers `404` with a message quoting a document path
- **THEN** one information line with event 2001 records the code and 404, and does not contain the message
