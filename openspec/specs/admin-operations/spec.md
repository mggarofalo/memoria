# admin-operations Specification

## Purpose

Admin operations are the control-plane routes under `/v1/admin` that act on every collection at once: listing, draining and enabling inference workers, inspecting, pausing and resuming the background queue, retrying and cancelling jobs, and queueing a reindex. Each route proxies one sidecar admin route over the shared-secret channel; the sidecar keeps the state and Memoria.Api keeps the authorization. The code lives in `src/Memoria.Api/Endpoints/AdminControlEndpoints.cs`, `src/Memoria.Api/Endpoints/ContractMapping.cs`, `src/Memoria.Core/Contracts/AdminContracts.cs` and the matching calls in `src/Memoria.Core/Sidecar/MemoriaQmdClient.cs`. Key management under `/v1/admin/keys` is not covered here, and the sidecar's own queue and worker behaviour is specified with the sidecar.

## Requirements

### Requirement: Operations need an unbound admin key
Every route under `/v1/admin` except `/v1/admin/keys` SHALL require an authenticated key holding the `admin` scope and bound to no collection list. An admin-only key and an admin key with `allCollections` SHALL both pass. A request with no valid key SHALL get `401`. A key without `admin` SHALL get `403`, whatever other scopes it has. A key bound to collections SHALL get `403` with code `collection_scoped_key`.

#### Scenario: Reader key
- **WHEN** a key with `read` and `ingest` on all collections sends `POST /v1/admin/queue:pause`
- **THEN** the API answers `403` and the sidecar receives nothing

### Requirement: Operations authorize before reading the body
The key checks on operations routes SHALL be decided before the request body is read or its content type is judged. A refused request SHALL not reach the sidecar.

#### Scenario: Bound key with any body
- **WHEN** a key with `admin` and `read` bound to `claude-sessions` sends `POST /v1/admin/reindex` with `{not json`, `{"collections":[]}`, or an empty body
- **THEN** the API answers `403` with code `collection_scoped_key` every time, and the sidecar receives nothing

#### Scenario: Non-JSON body from a permitted key
- **WHEN** an unbound admin key sends `POST /v1/admin/reindex` with a `text/plain` body
- **THEN** the API answers `415`, while the same request with no key gets `401`

### Requirement: Operations are unavailable without API keys
When `Memoria:Auth:Mode` is `Disabled`, every operations route SHALL answer `404` with title "Unavailable without API keys" and code `auth_disabled`, and the sidecar SHALL receive nothing.

#### Scenario: Disabled mode
- **WHEN** authentication is disabled and a caller sends `GET /v1/admin/workers`, `POST /v1/admin/workers/desktop:drain`, `POST /v1/admin/queue:pause` or `POST /v1/admin/reindex`
- **THEN** each answers `404` with code `auth_disabled`

### Requirement: List workers
`GET /v1/admin/workers` SHALL proxy the sidecar's `GET /workers` and answer `200` with `mode` (`local` or `remote`) and `workers`. Each worker SHALL carry `name`, `host`, `state`, `drained`, `circuit`, `circuits`, `capabilities`, `priority`, `maxConcurrent`, `inFlight`, `queueDepth`, `calls`, `errorRate`, `lastHeartbeat` and the model-compatibility flags. Any other field the sidecar sends, including a worker token, SHALL be dropped.

#### Scenario: Circuits and compatibility
- **WHEN** the sidecar reports a worker with circuits for `embed`, `rerank`, `generate` and `documents`, `embedModelCompatible` true, `rerankModelCompatible` false and `generateModelCompatible` null
- **THEN** the worker's `circuits` has those four entries, and the three flags plus `embedDisagrees` come through unchanged

#### Scenario: Token never forwarded
- **WHEN** the sidecar's worker entry includes a `token` field
- **THEN** the response does not contain the token, and lists the worker's `name`, `host`, `inFlight`, `errorRate` and `circuits.documents`

### Requirement: Drain and enable a worker
`POST /v1/admin/workers/{name}:drain` and `POST /v1/admin/workers/{name}:enable` SHALL proxy the sidecar's routes of the same shape and answer `200` with the worker. The name SHALL be percent-encoded as one path segment when sent.

#### Scenario: Drain then enable
- **WHEN** an admin sends `POST /v1/admin/workers/desktop:drain` and then `POST /v1/admin/workers/desktop:enable`
- **THEN** the first answer has `drained` true, the second `drained` false, and the sidecar receives both calls with the shared secret

#### Scenario: Host and port name
- **WHEN** an admin sends `POST /v1/admin/workers/%5B::1%5D:8383:drain`
- **THEN** the sidecar receives `POST /workers/%5B%3A%3A1%5D%3A8383:drain`

### Requirement: Worker name validation
A worker `name` SHALL be 1 to 64 characters from letters, digits, `_`, `.`, `:`, `[`, `]` and `-`, and SHALL not be `.` or `..`. Otherwise the API SHALL answer `400` with `errors.name` "A worker name is 1 to 64 letters, digits, dots, dashes or underscores, or a host and port, as `GET /v1/admin/workers` lists it." and SHALL not call the sidecar.

#### Scenario: Name the sidecar could not hold
- **WHEN** an admin sends `POST /v1/admin/workers/bad%20name:drain` or `POST /v1/admin/workers/..:enable`
- **THEN** the API answers `400` under `name` and the sidecar receives nothing

### Requirement: Queue status
`GET /v1/admin/queue` SHALL call the sidecar's `GET /queue` and `GET /reindex/jobs`, and answer `200` with `paused`, `counts` (`queued`, `held`, `running`, `succeeded`, `failed`), `persistent` (the sidecar's persistence health), `deadLetters`, `interactive` and `background` (each with `inFlight` and `waiting`), and `jobs`.

#### Scenario: Two sidecar calls joined
- **WHEN** an admin sends `GET /v1/admin/queue`, and the sidecar reports counts of 1 queued, 1 running, 3 succeeded and 1 failed, with 3 background calls in flight and 5 waiting
- **THEN** the sidecar receives `GET /queue` and `GET /reindex/jobs`, and the response has those `counts` and `background` `{"inFlight":3,"waiting":5}`

### Requirement: Job shape
Each job the operations routes return SHALL carry `id`, `state`, `collections` (null for every collection), `embed`, `force`, `reason`, `createdAt`, `startedAt`, `finishedAt`, `error`, `attempts` and `worker`.

#### Scenario: Paused queue with a failed job
- **WHEN** the sidecar reports a paused, persistent queue with 2 dead letters and a failed job after 2 attempts on worker `desktop`
- **THEN** the response has `paused` true, `persistent` true, `deadLetters` 2, and one job with `attempts` 2, `worker` "desktop" and `collections` null

### Requirement: Pause and resume the queue
`POST /v1/admin/queue:pause` and `POST /v1/admin/queue:resume` SHALL proxy the sidecar's routes and answer `200` with `paused` and `counts`.

#### Scenario: Pause then resume
- **WHEN** an admin pauses and then resumes the queue
- **THEN** the first answer has `paused` true and the second `paused` false

### Requirement: Retry and cancel a job
`POST /v1/admin/queue/jobs/{id}:retry` and `POST /v1/admin/queue/jobs/{id}:cancel` SHALL proxy the sidecar's routes and answer `202` with the job. `id` SHALL be 1 to 64 letters, digits or dashes. Otherwise the API SHALL answer `400` with `errors.id` "A job id is 1 to 64 letters, digits or dashes, as `GET /v1/admin/queue` lists them." and SHALL not call the sidecar. A sidecar `409`, such as for a job that has already finished, SHALL pass through as `409` with the sidecar's code.

#### Scenario: Retry accepted
- **WHEN** an admin retries job `5b0c2a8e-1c1d-4c7e-9a43-0d4a2f6f9b11`
- **THEN** the API answers `202` with that job's `id`

#### Scenario: Cancel a finished job
- **WHEN** the sidecar answers `409` with `{"error":"not_cancellable","message":"This job has already finished"}`
- **THEN** the API answers `409` with code `not_cancellable`

#### Scenario: Bad id
- **WHEN** an admin sends `POST /v1/admin/queue/jobs/not_an_id:retry`
- **THEN** the API answers `400` under `id` and the sidecar receives nothing

### Requirement: Queue a reindex
`POST /v1/admin/reindex` SHALL take an optional JSON body with `collections`, `embed` and `force`, forward them to the sidecar's `POST /reindex`, and answer `202` with the job. With no body, or with `collections` omitted, no collection list SHALL be sent, which means every collection. Duplicate collection names SHALL be folded, keeping first occurrence order.

#### Scenario: Duplicates folded
- **WHEN** an admin sends `{"collections":["claude-sessions","claude-sessions","notes"],"embed":false,"force":true}`
- **THEN** the API answers `202` and the sidecar receives `collections` `["claude-sessions","notes"]`, `embed` false and `force` true

#### Scenario: No body
- **WHEN** an admin sends `POST /v1/admin/reindex` with no body
- **THEN** the API answers `202` and the sidecar's request has no `collections` field

#### Scenario: Unknown collection
- **WHEN** the sidecar answers `400` with `{"error":"unknown_collection","message":"Unknown collection(s): nope"}`
- **THEN** the API answers `400` with code `unknown_collection`

### Requirement: Reindex collection list validation
The API SHALL refuse a reindex with `400` under `collections`, before calling the sidecar, when the list is empty ("Omit collections to reindex every collection. An empty list is refused."), holds more than 50 names ("At most 50 collections per request."), or holds any name that is blank, longer than 200 characters, contains `/`, or has surrounding whitespace.

#### Scenario: Empty list
- **WHEN** an admin sends `{"collections":[]}`
- **THEN** the API answers `400` with "Omit collections to reindex every collection. An empty list is refused." and the sidecar receives nothing

#### Scenario: Name with a slash or padding
- **WHEN** an admin sends `{"collections":["fine","a/b"]}` or `{"collections":["fine"," padded"]}`
- **THEN** the API answers `400` with "Collection names must be 1 to 200 characters with no slash or surrounding whitespace. They are case-sensitive."

#### Scenario: Fifty and fifty-one
- **WHEN** an admin sends 50 collection names, and then 51
- **THEN** the first is accepted with `202`, and the second gets `400` with "At most 50 collections per request."

### Requirement: Sidecar refusals pass through
On these routes, a sidecar `400`, `404` or `409` SHALL be answered with the same status, the mapped title, the sidecar's message as `detail`, its `code`, and `upstreamStatus`. It SHALL be logged at information level with the code and upstream status. A 404 SHALL not be described as a missing document.

#### Scenario: Unknown worker
- **WHEN** the sidecar answers `404` with `{"error":"unknown_worker","message":"No worker is named ghost"}` to an enable
- **THEN** the API answers `404` with title "Not found", `detail` "No worker is named ghost", code `unknown_worker` and `upstreamStatus` 404

### Requirement: A sidecar without the route
When the sidecar answers `404` with code `no_route`, or a `404` without a parseable error envelope, the API SHALL answer `502` with title "Search backend does not offer this operation", detail "The sidecar does not have this route. Run the API and the sidecar from the same release.", code `sidecar_route_missing` and `upstreamStatus` 404.

#### Scenario: Older sidecar
- **WHEN** the sidecar answers `POST /queue:resume` with `404` and code `no_route`
- **THEN** the API answers `502` with code `sidecar_route_missing`

#### Scenario: Bare 404
- **WHEN** the sidecar answers `POST /queue:pause` with `404` and an empty body
- **THEN** the API answers `502` with code `sidecar_route_missing`

### Requirement: Backend faults on operations
Any other sidecar failure on these routes SHALL be handled by the shared mapping of `request-tracing-and-errors`. An unreachable sidecar SHALL give `503`.

#### Scenario: Sidecar down
- **WHEN** the sidecar cannot be reached and an admin sends `GET /v1/admin/workers`
- **THEN** the API answers `503`

### Requirement: Operations are audited
Each call to an operations route SHALL be audited under the route's operation name, such as `drainWorker`, with its final status, including refusals.

#### Scenario: Allowed and refused drains
- **WHEN** an unbound admin key and a collection-bound admin key each send a drain
- **THEN** the audit trail has a `drainWorker` record with status 200 for the first key and 403 for the second
