# api-rate-limits Specification

## Purpose

This capability covers the per-key request limits Memoria.Api applies once a key is valid: one default budget per key for every route except ingest, and a separate, larger budget for the ingest routes. The code lives in `src/Memoria.Api/Auth/KeyRateLimits.cs` and the limiter registration and middleware order in `src/Memoria.Api/Auth/AuthHosting.cs`. The per-address budget for failed authentication is part of `api-authentication`; the ingest routes' own concurrency limits and their `503` `ingest_busy` answers belong to the ingest specs; the option keys and their validation are in `api-configuration`.

## Requirements

### Requirement: Limits are per key, not per address
When `Memoria:Auth:RateLimit:Enabled` is true (the default), the server SHALL count requests per authenticated API key id in fixed windows, with no queueing. Requests from different keys SHALL never share a budget, and requests from one key SHALL share its budget whatever address or `X-Forwarded-For` header they come with.

#### Scenario: Two keys at one address
- **WHEN** `PermitLimit` is 2 and keys `A` and `B` each make 2 requests from the same address within a window
- **THEN** all 4 requests succeed

#### Scenario: Forwarded-for does not escape
- **WHEN** `PermitLimit` is 2 and one key makes 3 requests, each with a different `X-Forwarded-For` value
- **THEN** the third request gets 429

### Requirement: Default per-key budget
Each key SHALL have a default budget of `Memoria:Auth:RateLimit:PermitLimit` requests (default 120) per `Memoria:Auth:RateLimit:Window` (default 1 minute). It SHALL cover every request that key makes outside the ingest budget: the read routes, the MCP endpoint, the operations routes, key management, and anonymous routes when the request carries the key. The budget SHALL refill when the window ends.

#### Scenario: MCP is limited
- **WHEN** `PermitLimit` is 1 and a key makes two MCP requests within a window
- **THEN** the second gets 429

#### Scenario: Refill
- **WHEN** a key exhausted its budget and the window then ends
- **THEN** the key's next request succeeds

### Requirement: Separate ingest budget
A request to a route that requires the `ingest` scope, made by a key that holds `ingest`, SHALL spend a separate per-key budget of `Memoria:Auth:RateLimit:Ingest:PermitLimit` requests (default 1200) per `Memoria:Auth:RateLimit:Ingest:Window` (default 1 minute). Exhausting one budget SHALL NOT affect the other.

#### Scenario: Reads and ingest do not starve each other
- **WHEN** the default limit is 2 and the ingest limit is 2, and one key holding `read` and `ingest` makes 2 reads and 2 ingest status checks
- **THEN** none of the 4 gets 429, and a third read and a third ingest request each get 429 with `code` `rate_limited`

#### Scenario: Exhausted ingest leaves reads alone
- **WHEN** a key has used its whole ingest budget
- **THEN** its next `GET /v1/collections` succeeds

### Requirement: Only ingest keys spend the ingest budget
A key without the `ingest` scope that calls an ingest route SHALL spend its default budget for the resulting 403, not the ingest budget. Setting `Memoria:Auth:RateLimit:Enabled` to false SHALL lift both budgets.

#### Scenario: Key without ingest on ingest routes
- **WHEN** a key with only `read` repeatedly calls an ingest route with a default limit of 2
- **THEN** the first two get 403 and the third gets 429

#### Scenario: Limits off
- **WHEN** `RateLimit:Enabled` is false and `PermitLimit` and `Ingest:PermitLimit` are 1
- **THEN** repeated reads and ingest requests from one key are never 429

### Requirement: Limiter runs before authorization
The limiter SHALL run after authentication and before authorization. A key calling a route it is not allowed to use SHALL spend its permits on each 403, and SHALL get 429 once they are gone.

#### Scenario: Hammering a forbidden route
- **WHEN** `PermitLimit` is 5 and a `read` key sends 20 requests to `GET /v1/admin/keys` within a window
- **THEN** 5 responses are 403 and 15 are 429

### Requirement: Unauthenticated requests are not limited here
Requests with no valid key SHALL NOT be counted by the per-key limits. This includes anonymous requests, requests with invalid keys, and every request in `Disabled` mode.

#### Scenario: Anonymous health probes
- **WHEN** `PermitLimit` is 1 and an anonymous caller requests `/health` 5 times
- **THEN** every response is 200

### Requirement: Over-limit response
A request over its key's budget SHALL get 429 with a problem document: title `Too many requests`, detail `This API key exceeded its rate limit; retry after the interval in Retry-After.`, extension `code` of `rate_limited`, and the `traceId` extension. The response SHALL carry a `Retry-After` header holding the whole seconds until the window ends, rounded up and at least 1. The request SHALL NOT reach the sidecar.

#### Scenario: Retry-After covers the window
- **WHEN** `PermitLimit` is 1, `Window` is `00:10:00`, and a key makes a second request right after its first
- **THEN** the response is 429 with `code` `rate_limited` and a `Retry-After` value between 300 and 600 seconds
- **AND** the sidecar receives no request for it
