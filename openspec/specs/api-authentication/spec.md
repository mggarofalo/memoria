# api-authentication Specification

## Purpose

This capability covers how Memoria.Api decides who a caller is and what the caller may do: the API key format, the two authentication modes, scopes, collection binding, the failed-authentication budget per client address, trusted proxies, and what authentication writes to the log. The code lives in `src/Memoria.Api/Auth/` (`ApiKeyAuthenticationHandler.cs`, `ApiKeyToken.cs`, `ApiKeyRecord.cs`, `FailedAuthLimiter.cs`, `KnownGoodKeys.cs`, `DisabledAuthGuard.cs`, `AuthHosting.cs`) and `src/Memoria.Api/Http/` (`MemoriaScope.cs`, `CallerScope.cs`, `ForwardedHeaderWarning.cs`, `ContentTypeAfterAuthorization.cs`). Issuing and revoking keys is `api-key-management`; per-key request limits are `api-rate-limits`; the audit trail is `api-audit-log`; the option keys and startup validation are `api-configuration`. How each read, ingest and operations route applies a key's collection list belongs to those routes' own specs.

## Requirements

### Requirement: API key token format
An API key SHALL have the form `mem_<id>_<secret>`, where `<id>` is 16 lower-case hex characters (64 random bits) and `<secret>` is 64 lower-case hex characters (256 random bits). The id is public. The server SHALL store only the SHA-256 hash of the whole token and SHALL compare hashes in constant time. A token of any other shape SHALL be rejected without a control-database lookup.

#### Scenario: Well-formed token
- **WHEN** a request sends `Authorization: Bearer mem_0123456789abcdef_<64 lower-case hex characters>`
- **THEN** the server looks up id `0123456789abcdef` and compares the token's SHA-256 hash with the stored hash

#### Scenario: Upper-case hex or wrong length
- **WHEN** a request sends a token whose id or secret contains upper-case hex, has the wrong length, or uses a prefix other than `mem`
- **THEN** the request is rejected as unauthenticated and the control database is not queried

### Requirement: Bearer header parsing
The server SHALL read the key only from a single `Authorization` header whose value starts with `Bearer `, with the scheme compared case-insensitively and whitespace around the token trimmed. A request with no `Authorization` header SHALL be treated as anonymous. Two or more `Authorization` headers, or another scheme, SHALL count as a malformed credential.

#### Scenario: Lower-case scheme
- **WHEN** a request sends `Authorization: bearer <valid key>`
- **THEN** the key is accepted

#### Scenario: Two Authorization headers
- **WHEN** a request to `GET /v1/collections` carries two `Authorization` headers, each with a valid key
- **THEN** the response is 401

### Requirement: Rejected keys are indistinguishable to the caller
Every authentication failure on a route that needs a key SHALL produce the same 401 problem document: title `Unauthorized`, detail `A valid API key is required: Authorization: Bearer <key>.`, `code` `unauthorized`, and the header `WWW-Authenticate: Bearer realm="memoria"`. The reason SHALL go only to the log (event id 3000), with the public key id at most.

#### Scenario: Different failures, one answer
- **WHEN** requests to `GET /v1/collections` send no key, `Bearer garbage`, a well-formed token with an unknown id, a real id with a wrong secret, an expired key and a revoked key
- **THEN** each response is 401 with the same title, detail and `code`
- **AND** the log records the distinct reasons `malformed`, `unknown id`, `wrong secret`, `expired` and `revoked`

### Requirement: Expiry and revocation are checked on every request
The server SHALL read the key's record from the control database on every authenticated request, so a revocation or rotation takes effect on the key's next request. A key SHALL count as expired from the instant its `expiresAt` is reached. If the lookup fails, the request SHALL fail closed with a 500 problem document that does not name database tables, and SHALL NOT reach the sidecar.

#### Scenario: Revoked key on the next request
- **WHEN** a key that just succeeded on `GET /v1/collections` is revoked and then used again
- **THEN** the next request is 401

#### Scenario: Expiry at the exact instant
- **WHEN** the current time equals a key's `expiresAt`
- **THEN** the key is rejected as expired

#### Scenario: Control database failure
- **WHEN** the keys table cannot be read during authentication
- **THEN** the response is 500, the body does not contain `api_keys`, and no request is sent to the sidecar

### Requirement: Last-used time is recorded with a throttle
On a successful authentication the server SHALL write the key's `last_used_at`, at most once per key per 5 minutes in one process. A failure to write it SHALL be logged (event id 3001) and SHALL NOT fail the request.

#### Scenario: Repeated requests
- **WHEN** one key makes several successful requests within 5 minutes
- **THEN** `last_used_at` is written once

#### Scenario: Write failure
- **WHEN** the `last_used_at` update fails with a database or I/O error
- **THEN** the request still succeeds and a warning names the key id

### Requirement: API key mode is the default
`Memoria:Auth:Mode` SHALL accept exactly `ApiKey` (the default) or `Disabled`, compared case-sensitively. In `ApiKey` mode every route without explicit anonymous access SHALL require a valid key.

#### Scenario: Mode omitted
- **WHEN** `Memoria:Auth:Mode` is not set and `Memoria:Auth:DatabasePath` is set
- **THEN** requests to `/v1` routes without a key get 401

### Requirement: Disabled mode
In `Disabled` mode every request SHALL be treated as one caller that holds `read`, `ingest` and `admin` on all collections. No audit record SHALL be written and no control database SHALL be needed. Startup SHALL log a warning (event id 3200) that authentication is disabled.

#### Scenario: Anonymous read on loopback
- **WHEN** `Memoria:Auth:Mode` is `Disabled` and the host listens on `http://127.0.0.1:8080`
- **THEN** an anonymous `GET /v1/collections` succeeds and startup logs the warning that authentication is disabled

### Requirement: Disabled mode refuses to listen off loopback
With `Memoria:Auth:Mode = Disabled`, the host SHALL refuse to start unless every address it is configured to listen on is loopback, or `Memoria:Auth:AllowDisabledOnNetwork` is `true`. It SHALL log a critical line (event id 3203) when it refuses. With the opt-in it SHALL start and log a critical line naming the addresses (event id 3204). The guard SHALL NOT apply in `ApiKey` mode.

#### Scenario: Network bind with Disabled mode
- **WHEN** `Memoria:Auth:Mode` is `Disabled` and `urls` is `http://0.0.0.0:8080`
- **THEN** startup fails with an error saying the host would listen on `http://0.0.0.0:8080`, which is not loopback, and naming `Memoria:Auth:AllowDisabledOnNetwork`

#### Scenario: Operator opts in
- **WHEN** `Memoria:Auth:Mode` is `Disabled`, `urls` is `http://0.0.0.0:8080`, and `Memoria:Auth:AllowDisabledOnNetwork` is `true`
- **THEN** the host starts and logs at critical level that authentication is disabled on the network at that address

#### Scenario: Keys on
- **WHEN** `Memoria:Auth:Mode` is `ApiKey` and `urls` is `http://0.0.0.0:8080`
- **THEN** the guard does not stop the host

### Requirement: Which listen addresses the Disabled-mode guard reads
Before binding, the guard SHALL read every `Kestrel:Endpoints:*:Url`, then `urls`, and only when `urls` is unset, `http_ports` and `https_ports`. Loopback SHALL mean the host `localhost` or a loopback IP over http or https. `*`, `+`, `0.0.0.0`, any other name, a Unix socket and a named pipe SHALL count as the network.

#### Scenario: The name loopback
- **WHEN** the configured address is `http://loopback:8080`
- **THEN** it counts as the network, because Kestrel binds that name on every interface

#### Scenario: Endpoints and urls together
- **WHEN** `Kestrel:Endpoints` names `http://127.0.0.1:8080` and `urls` is `http://0.0.0.0:8080`
- **THEN** the guard refuses, even though Kestrel would ignore `urls`

### Requirement: Disabled mode is re-checked while running
Once a Disabled-mode host is running, it SHALL check the addresses it actually bound, and check again whenever configuration reloads. If it finds a non-loopback address without `Memoria:Auth:AllowDisabledOnNetwork`, it SHALL stop itself.

#### Scenario: Reload moves the host off loopback
- **WHEN** a running Disabled-mode host on loopback has its `Kestrel` endpoint changed to a non-loopback address through a watched settings file
- **THEN** the host stops itself

#### Scenario: Listener added in code
- **WHEN** a Disabled-mode host configured for loopback reports a bound non-loopback address once started
- **THEN** the host stops itself

### Requirement: Fail-closed authorization
Every endpoint that does not explicitly allow anonymous access SHALL require an authenticated caller. The only anonymous routes SHALL be `GET /health`, `GET /ready` and the OpenAPI document `/openapi/v1.json`. A valid key on an anonymous route SHALL still authenticate but SHALL NOT need a scope.

#### Scenario: Anonymous routes
- **WHEN** a caller with no key requests `/health` or `/openapi/v1.json`
- **THEN** the response is 200

#### Scenario: MCP needs a key
- **WHEN** a caller with no key sends a request to the MCP endpoint
- **THEN** the response is 401

### Requirement: Scopes are exact and do not imply one another
A key SHALL carry any of the scopes `read`, `ingest` and `admin`. A route group SHALL require exactly one scope: `read` for the read routes under `/v1` and the MCP endpoint, `ingest` for the ingest routes, and `admin` for `/v1/admin` and `/v1/admin/keys`. Holding one scope SHALL NOT grant another; `admin` SHALL NOT grant `read`.

#### Scenario: Admin does not read
- **WHEN** a key with scopes `["admin"]` and `allCollections: true` requests `GET /v1/collections`
- **THEN** the response is 403 with `code` `insufficient_scope`

#### Scenario: Read does not administer
- **WHEN** a key with scope `read` requests `GET /v1/admin/keys`
- **THEN** the response is 403 with `code` `insufficient_scope`

### Requirement: Insufficient scope response
A key that lacks the route's scope SHALL get 403 with title `Insufficient scope`, detail `This API key lacks the '<scope>' scope.`, `code` `insufficient_scope`, and the header `WWW-Authenticate: Bearer realm="memoria", error="insufficient_scope"`.

#### Scenario: Missing read
- **WHEN** a key with only `ingest` requests `GET /v1/collections`
- **THEN** the response is 403, the detail is `This API key lacks the 'read' scope.`, and the challenge header carries `error="insufficient_scope"`

### Requirement: Collection binding of a key
A key SHALL either list collections, be marked all-collections, or list none. A key that lists collections SHALL be allowed only those, compared ordinally and case-sensitively. An all-collections key SHALL be allowed every collection. A key that lists none and is not all-collections SHALL be allowed no collection. An unauthenticated caller SHALL be allowed no collection.

#### Scenario: Case-sensitive names
- **WHEN** a key bound to `["work"]` asks for collection `Work`
- **THEN** the request is refused as outside the key's scope

#### Scenario: All-collections key
- **WHEN** a key with `read` and `allCollections: true` asks for any collection by name
- **THEN** the collection is allowed

### Requirement: Routes that act on every collection need an unbound key
The operations routes under `/v1/admin` and the key routes under `/v1/admin/keys` SHALL require, beside `admin`, a key that lists no collections. This SHALL be decided before the body is read. An admin-only key and an admin key with `allCollections: true` SHALL pass.

#### Scenario: Unparseable body from a bound key
- **WHEN** a key bound to collections sends `POST /v1/admin/reindex` with a body that is not JSON
- **THEN** the response is 403, not 400 or 415, and the sidecar is not called

#### Scenario: All-collections admin
- **WHEN** a key with `admin`, `read` and `allCollections: true` calls `GET /v1/admin/workers`
- **THEN** the request is authorized

### Requirement: Bound key refusal response
On a route that needs an unbound key, a key that lists collections and either holds the route's scope or had `admin` withheld SHALL get 403 with title `Key is bound to collections` and `code` `collection_scoped_key`. A bound key that lacks `admin` for another reason SHALL get the `insufficient_scope` 403.

#### Scenario: Bound admin key on an operations route
- **WHEN** a key holding `admin` beside the collection list `["a"]` calls `GET /v1/admin/workers`
- **THEN** the response is 403 with `code` `collection_scoped_key`

#### Scenario: Bound key without admin
- **WHEN** a key with `read` on `["a"]` calls `GET /v1/admin/workers`
- **THEN** the response is 403 with `code` `insufficient_scope`

### Requirement: Admin beside a collection list is withheld
A stored key that holds `admin` beside a non-empty collection list, and is not all-collections, SHALL NOT be given `admin` when it authenticates. It SHALL keep its other scopes on its listed collections. Startup SHALL log a warning naming each active such key by id (event id 3201). Such a key SHALL see no backend detail.

#### Scenario: Old bound admin key still reads
- **WHEN** a stored key with scopes `["admin","read"]` and collections `["a"]` searches collection `a`
- **THEN** the search succeeds

#### Scenario: Old bound admin key on key management
- **WHEN** the same key calls `GET /v1/admin/keys`
- **THEN** the response is 403 with `code` `collection_scoped_key`

### Requirement: Backend detail only for unbound admin callers
Only an authenticated caller holding `admin` with no listed collection, or any caller in `Disabled` mode, SHALL see backend detail: sidecar addresses, internal error text and the full readiness report. Every other caller SHALL get the generic form.

#### Scenario: Bound admin key on readiness
- **WHEN** a key holding `admin` beside a collection list requests `/ready`
- **THEN** it gets only the status word, as an anonymous caller does

### Requirement: Authorization is decided before content type
On the read routes, the operations routes and the key routes, the server SHALL decide authentication and authorization before it checks the content type. A caller with no key SHALL get 401, and a key without the needed scope or binding SHALL get 403, whatever it sends. A wrong content type SHALL get 415 only after those checks pass.

#### Scenario: Wrong content type without the scope
- **WHEN** a key with only `read` sends `POST /v1/admin/keys` with `Content-Type: text/plain`
- **THEN** the response is 403, not 415

#### Scenario: Wrong content type with the scope
- **WHEN** an unbound admin key sends `POST /v1/admin/keys` with `Content-Type: text/plain`
- **THEN** the response is 415

### Requirement: Failed-authentication budget per client address
When `Memoria:Auth:FailedAuth:Enabled` is true (the default), each client address SHALL have `Memoria:Auth:FailedAuth:PermitLimit` failures (default 20) per fixed `Memoria:Auth:FailedAuth:Window` (default 1 minute). Each presented credential SHALL reserve one failure before any lookup, and a valid one SHALL get it back. A request with no `Authorization` header SHALL spend nothing.

#### Scenario: Concurrency
- **WHEN** 50 workers at one address send bad tokens at the same moment with a budget of 20
- **THEN** exactly 20 of them reach the store

#### Scenario: Valid keys cost nothing
- **WHEN** an address makes many requests with a valid key the process has not seen before
- **THEN** each reservation is refunded and the address's budget is unchanged

#### Scenario: Malformed credentials
- **WHEN** an address sends malformed `Authorization` values
- **THEN** each spends one failure without a lookup

### Requirement: Over-budget response
Once an address is over budget, its credentials SHALL get 429 with title `Too many failed authentication attempts`, `code` `auth_rate_limited`, and `Retry-After` set to the whole seconds left in the window, at least 1, with no lookup. The request that uses the budget up SHALL log one warning naming the address (event id 3002); later throttled requests SHALL log nothing. Anonymous routes SHALL still answer.

#### Scenario: Budget runs out
- **WHEN** one address sends 20 bad tokens within a minute and then a 21st
- **THEN** the 21st gets 429 with `code` `auth_rate_limited` and a `Retry-After` header, and the store is not queried for it

#### Scenario: Anonymous probes over budget
- **WHEN** an address is over its budget and requests `/health` with no key
- **THEN** the response is 200

### Requirement: Address identity and memory bound for the budget
The budget SHALL count IPv4-mapped IPv6 addresses as their IPv4 address, group IPv6 addresses by their /64, and count a missing address as `unknown`. At most `Memoria:Auth:FailedAuth:MaxTrackedAddresses` addresses (default 10000) SHALL be held in memory; past that, older addresses are forgotten early.

#### Scenario: IPv6 neighbours
- **WHEN** two addresses in the same IPv6 /64 send bad tokens
- **THEN** they spend one shared budget

#### Scenario: Flood of distinct addresses
- **WHEN** more distinct addresses fail than `MaxTrackedAddresses`
- **THEN** the number of tracked addresses never exceeds `MaxTrackedAddresses`

### Requirement: Keys the process knows pass an exhausted budget
The process SHALL remember the hashes of valid keys: every active key at startup, every key issued or rotated through the API, and every key that authenticates, up to 10000. A credential matching a known hash SHALL skip the budget but SHALL still be looked up, so the store decides expiry and revocation. A wrong secret for a known id SHALL get no bypass.

#### Scenario: Valid key at a flooded address
- **WHEN** an address is over its budget and a key the process already knows makes a request
- **THEN** the request succeeds

#### Scenario: Wrong secret for a known id
- **WHEN** an address is over budget and a token carries a known id with a different secret
- **THEN** the response is 429

### Requirement: Known keys that fail lose the bypass
A known key that fails its lookup, because it was revoked, expired or rotated elsewhere, SHALL be forgotten and SHALL spend a failure. A revoked key SHALL be forgotten at once. A key the process has not seen, such as one bootstrapped by another process since startup, SHALL wait out the window like any other credential at that address.

#### Scenario: Revoked key loses the bypass
- **WHEN** a known key is revoked through the API and its address is then over budget
- **THEN** the key's next request gets 429 without a lookup

#### Scenario: Unseen key
- **WHEN** a valid key created by another process since startup is used from an address over budget
- **THEN** the response is 429 until the window ends

### Requirement: Client address and trusted proxies
The client address for the failed-authentication budget and the request log SHALL be the socket peer, unless the peer is in `Memoria:Auth:TrustedProxies`. The list SHALL be empty by default, and loopback SHALL NOT be trusted implicitly. For a trusted peer the server SHALL read `X-Forwarded-For` from the right and stop at the first address that is not a trusted proxy.

#### Scenario: No proxy configured
- **WHEN** `TrustedProxies` is empty and a client sends `X-Forwarded-For: 192.0.2.1`
- **THEN** the header is ignored and the client's failures count against its socket address

#### Scenario: Spoofed left-hand entry
- **WHEN** the peer is a trusted proxy and the header is `X-Forwarded-For: 198.51.100.7, 203.0.113.9`, where the proxy appended `203.0.113.9`
- **THEN** the client is `203.0.113.9`

#### Scenario: Loopback peer with a proxy configured
- **WHEN** `TrustedProxies` lists another address and a loopback peer sends `X-Forwarded-For`
- **THEN** the header is ignored

### Requirement: Trusted proxy entries
Each `Memoria:Auth:TrustedProxies` entry SHALL be an IP address or a CIDR range with a prefix length above 0. Blank entries SHALL be ignored. An entry that does not parse, or a `/0` range, SHALL stop the host at startup with a message naming the entry.

#### Scenario: Trust-all range
- **WHEN** `TrustedProxies` contains `0.0.0.0/0`
- **THEN** the host refuses to start with a message naming the entry

#### Scenario: Blank entry
- **WHEN** `TrustedProxies` holds one empty string
- **THEN** the host starts and trusts no proxy

### Requirement: Warning about an unconfigured proxy
When a request from a private peer (loopback, RFC 1918, IPv4 link-local, IPv6 link-local or unique-local) carries an `X-Forwarded-For` the server did not consume from a trusted proxy, the server SHALL log a warning naming the peer (event id 3003), at most once per hour. The header SHALL NOT be believed because of this check.

#### Scenario: Private peer with the header
- **WHEN** two requests from `172.20.0.2`, which is not a trusted proxy, carry `X-Forwarded-For` within one hour
- **THEN** one warning is logged

#### Scenario: Public peer
- **WHEN** a request from a public address carries `X-Forwarded-For`
- **THEN** no warning is logged

### Requirement: Key material is never logged
The server SHALL NOT write any key's secret, full token, or the `Authorization` header to the log. Log lines about keys SHALL name only the public key id, and the per-request log line SHALL name it for an authenticated request. The sidecar SHALL never receive the caller's key, only its own shared secret.

#### Scenario: Logs after a mix of requests
- **WHEN** valid, invalid and revoked keys have made requests and keys have been issued and rotated
- **THEN** no log entry contains any token, any secret part, or the `Authorization` header value

#### Scenario: Sidecar request
- **WHEN** a valid key searches the corpus
- **THEN** the request to the sidecar carries the configured sidecar secret and not the caller's key
