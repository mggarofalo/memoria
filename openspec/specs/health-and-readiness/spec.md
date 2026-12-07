# health-and-readiness Specification

## Purpose

Health and readiness tell orchestrators and operators whether Memoria.Api is up and whether it can serve. `GET /health` is a process-local liveness check. `GET /ready` probes the memoria-qmd sidecar, shares one probe between callers who are not unbound admins, and tells each caller only as much as its key allows. The code lives in `src/Memoria.Api/Endpoints/HealthEndpoints.cs`, `src/Memoria.Api/Sidecar/ReadinessCache.cs`, `src/Memoria.Core/Contracts/ReadinessReport.cs` and the readiness call in `src/Memoria.Core/Sidecar/MemoriaQmdClient.cs`. The container's `--health-check` switch, authentication and rate limits are covered by other specs.

## Requirements

### Requirement: Health is anonymous and process-local
`GET /health` SHALL answer `200` with `{"status":"ok","version":...}` to any caller, without a key. It SHALL not contact the sidecar.

#### Scenario: Anonymous liveness
- **WHEN** a caller with no key sends `GET /health`
- **THEN** the API answers `200` with `status` "ok"
- **AND** the sidecar receives no request

### Requirement: Health shows the version only to authenticated callers
`/health` SHALL report `version`, the build's informational version, only when the request is authenticated: it carries a valid API key of any scope, or authentication is disabled. Otherwise `version` SHALL be null.

#### Scenario: Anonymous caller
- **WHEN** a caller with no key sends `GET /health` in `ApiKey` mode
- **THEN** `version` is null

#### Scenario: Valid key
- **WHEN** a caller with a valid `read` key sends `GET /health`
- **THEN** `version` is the build's version string

#### Scenario: Invalid key
- **WHEN** a caller sends `GET /health` with a well-formed key that does not exist
- **THEN** the API answers `200` with `status` "ok" and `version` null

#### Scenario: Unstamped build
- **WHEN** the API was built without a version stamp and authentication is disabled
- **THEN** `version` starts with "0.0.0-dev"

### Requirement: Readiness is anonymous and probes the sidecar
`GET /ready` SHALL be served without a key. It SHALL probe the sidecar's `GET /ready` with no query string, so models are not required, using the shared secret. The probe SHALL be bounded by `Memoria:Sidecar:ReadinessTimeout` (default 5 seconds), not by the general sidecar timeout.

#### Scenario: Probe forwarded
- **WHEN** a caller sends `GET /ready`
- **THEN** the sidecar receives `GET /ready` with an empty query string and `Authorization: Bearer` set to the configured secret

#### Scenario: Hanging sidecar
- **WHEN** the sidecar accepts the probe and never answers, and the readiness timeout is 1 second
- **THEN** the API answers `503` well before the 2-minute general timeout

### Requirement: Readiness status when the sidecar answers
When the sidecar answers its readiness probe with a JSON body, whether its HTTP status is `200` or `503`, the API SHALL set `status` from the sidecar's status: `ready` stays `ready`, `degraded` stays `degraded`, and anything else becomes `warming`. The API SHALL answer `200` with `ready` true in all three cases, unless `strict=true` is passed. With `strict=true`, only `ready` SHALL answer `200`, and anything else SHALL answer `503` with `ready` false.

#### Scenario: Degraded is still in rotation
- **WHEN** the sidecar reports `degraded` because no worker serves `rerank`
- **THEN** `GET /ready` answers `200` with `status` "degraded"

#### Scenario: Strict
- **WHEN** the sidecar reports `degraded` or `warming` and a caller sends `GET /ready?strict=true`
- **THEN** the API answers `503` with that `status` and `ready` false, while a `ready` sidecar answers `200`

### Requirement: Readiness when the sidecar fails
When the sidecar cannot be reached, times out, or answers with an error other than a JSON readiness body, the API SHALL answer `503` with `status` `unavailable` and `ready` false. The `503` body SHALL be a readiness report, not a problem document.

#### Scenario: Sidecar rejects the shared secret
- **WHEN** the sidecar answers `401` with `{"error":"unauthorized","message":"Missing or invalid bearer token"}` and authentication is disabled
- **THEN** the API answers `503` with `status` "unavailable" and `reason` "unauthorized: Missing or invalid bearer token"

#### Scenario: Unreachable sidecar
- **WHEN** the sidecar cannot be reached and authentication is disabled
- **THEN** the API answers `503` with `status` "unavailable", `reason` starting "sidecar_unreachable:" and `sidecar` null

### Requirement: Readiness reason for an operator
When the status is not `ready` and the caller may see backend details, `reason` SHALL explain why. For a sidecar that answered, the first that applies SHALL be used: a stuck job ("a job is waiting to retry after N attempts: ..."), a warmup error ("warmup failed: ..."), models not resident ("models are still loading"), an embedding backlog ("N documents await embedding"), or "sidecar reports status '...'". When the status is `ready`, `reason` SHALL be null.

#### Scenario: Warmup failed
- **WHEN** the sidecar reports `warming` with warmup error "CUDA out of memory" and authentication is disabled
- **THEN** `reason` is "warmup failed: CUDA out of memory"

#### Scenario: Embedding backlog
- **WHEN** the sidecar answers `503` with `warming`, models resident and 7 documents needing embedding
- **THEN** the API answers `200` and `reason` contains "7 documents await embedding"

### Requirement: Readiness reason when the sidecar did not answer
When the probe failed and the caller may see backend details, `reason` SHALL be the error code and message, such as "sidecar_unreachable: ...". A probe that ran out of time SHALL give "sidecar_timeout: the sidecar at <BaseUrl> did not answer the readiness probe within N s.".

#### Scenario: Probe timed out
- **WHEN** the sidecar never answers the probe and authentication is disabled
- **THEN** `reason` starts with "sidecar_timeout:"

### Requirement: Readiness detail is for operators only
The full report, with `reason` and `sidecar` (the sidecar's own readiness body, including stuck jobs and documents set aside), SHALL go only to a caller that may see backend details: an authenticated key holding `admin` and bound to no collection, or any caller when authentication is disabled. Every other caller, including anonymous callers and keys without `admin`, SHALL get `status` and `ready` with `reason` and `sidecar` null. For these callers, `unavailable` SHALL be reported as `not_ready`.

#### Scenario: Reader key on a degraded sidecar
- **WHEN** a `read` key sends `GET /ready` and the sidecar is degraded with a stuck job naming a worker address
- **THEN** the body has `status` "degraded", `sidecar` null, and contains neither the address nor `documentsSetAside`

#### Scenario: Anonymous caller and a down sidecar
- **WHEN** an anonymous caller sends `GET /ready` and the sidecar cannot be reached
- **THEN** the API answers `503` with `status` "not_ready", `reason` null and `sidecar` null

#### Scenario: Admin key on a degraded sidecar
- **WHEN** an unbound admin key sends `GET /ready` and the sidecar reports a job stuck after 3 attempts and 4 documents set aside
- **THEN** `reason` names the stuck job, and `sidecar.jobs.stuck.attempts` is 3 and `sidecar.llm.documentsSetAside` is 4

### Requirement: Shared readiness probe
Every `/ready` caller except an unbound admin key in `ApiKey` mode SHALL share one sidecar probe. Callers that arrive while a probe is in flight SHALL wait on it. Its answer, or its failure, SHALL serve every caller for `Memoria:Sidecar:ReadinessCacheTime` (default 2 seconds) after it finishes, measured on a monotonic clock. With a cache time of zero, only a probe still in flight SHALL be shared.

#### Scenario: Twenty callers at once
- **WHEN** 20 anonymous callers send `GET /ready` while one probe is held, and one more calls after it answers
- **THEN** all 21 get `200` and the sidecar receives one probe

#### Scenario: Failure is shared
- **WHEN** the sidecar is unreachable and two anonymous callers ask in quick succession
- **THEN** both get `503` and the sidecar is probed once

#### Scenario: Disabled mode shares
- **WHEN** authentication is disabled and a caller sends `GET /ready` twice within the cache time
- **THEN** the sidecar is probed once

#### Scenario: Wall clock stepped back
- **WHEN** an answer is cached, the wall clock is stepped back an hour, and 3 seconds pass on the monotonic clock with a 2-second cache time
- **THEN** the next caller probes again

### Requirement: Shared probe outlives an impatient caller
A caller who disconnects SHALL not cancel the shared probe that others wait on. The shared probe SHALL end only when the sidecar answers or its own readiness timeout passes. The host SHALL refuse to start when `ReadinessCacheTime` is outside zero to one minute, or when `ReadinessTimeout` is not positive.

#### Scenario: First caller gives up
- **WHEN** one caller's probe is held at the sidecar, that caller disconnects, and a second caller asks before the sidecar answers
- **THEN** the second caller gets `200` from the same probe, and the sidecar sees one probe that was not cancelled

#### Scenario: Cache time too long
- **WHEN** `Memoria:Sidecar:ReadinessCacheTime` is two minutes
- **THEN** the host fails to start with "Memoria:Sidecar:ReadinessCacheTime must be between zero and one minute."

### Requirement: Admin probes on its own
An authenticated `admin` key bound to no collection, in `ApiKey` mode, SHALL probe the sidecar for each request, bypassing the shared probe, with the same readiness timeout. The probe SHALL carry the request's trace id as `request-id` and in `traceparent`, so the sidecar logs it under the trace id the caller received in `X-Trace-Id`.

#### Scenario: Admin after an anonymous caller
- **WHEN** the cache time is 30 seconds, an anonymous caller asks once, and an admin asks twice
- **THEN** the sidecar receives three probes, and the admin's body contains `"sidecar":{` while the anonymous body has `"sidecar":null` and `"reason":null`

#### Scenario: Admin probe times out
- **WHEN** the readiness timeout is 200 ms, the sidecar hangs, and an admin sends `GET /ready`
- **THEN** the API answers `503` and the body contains "did not answer the readiness probe"
