# api-key-management Specification

## Purpose

This capability covers the lifecycle of API keys: issuing, listing, rotating and revoking them over `/v1/admin/keys`, the rules on what a key may hand out, the `--bootstrap-admin-key` command that creates the first admin key, and the control database that holds keys. The code lives in `src/Memoria.Api/Endpoints/AdminKeyEndpoints.cs`, `src/Memoria.Api/Auth/KeyGrant.cs`, `src/Memoria.Api/Auth/ApiKeyRecord.cs`, `src/Memoria.Api/Auth/SqliteApiKeyStore.cs`, `src/Memoria.Api/Auth/ControlDatabase.cs`, `src/Memoria.Api/Hosting/BootstrapAdminKey.cs` and `src/Memoria.Core/Contracts/AuthContracts.cs`. How a key is checked on each request is `api-authentication`; the audit rows key management writes are `api-audit-log`; validation of `Memoria:Auth:DefaultKeyLifetime` and `DatabasePath` is in `api-configuration`.

## Requirements

### Requirement: Key management needs an unbound admin key and API-key mode
Every route under `/v1/admin/keys` SHALL require the `admin` scope and a key that lists no collections, decided before the body is read. When `Memoria:Auth:Mode` is `Disabled`, every such route SHALL answer 404 with title `Unavailable without API keys`, detail `Memoria:Auth:Mode is Disabled. Key management, operations and writing to the corpus need API keys.` and `code` `auth_disabled`.

#### Scenario: Disabled mode
- **WHEN** `Memoria:Auth:Mode` is `Disabled` and an anonymous caller requests `GET /v1/admin/keys`
- **THEN** the response is 404 with `code` `auth_disabled`

#### Scenario: Read key
- **WHEN** a key with only `read` calls `POST /v1/admin/keys`, `GET /v1/admin/keys`, `DELETE /v1/admin/keys/{id}` or `POST /v1/admin/keys/{id}:rotate`
- **THEN** each response is 403

### Requirement: Issue a key
`POST /v1/admin/keys` SHALL accept a JSON body with `label`, `scopes`, `collections`, `allCollections` and `expiresAt`. On success it SHALL store the key and answer 201 with `Location: /v1/admin/keys/<id>`, `Cache-Control: no-store`, and a body `{ "key": "<token>", "info": <key info> }`. The new key SHALL work at once, even from an address over its failed-authentication budget.

#### Scenario: Issue a reader
- **WHEN** an unbound admin key posts `{"label":"laptop","scopes":["read"],"collections":["claude-sessions"]}`
- **THEN** the response is 201 with `Cache-Control: no-store`, `key` is a `mem_<id>_<secret>` token, and `info.collections` is `["claude-sessions"]`
- **AND** the token reads `claude-sessions` on its first request

### Requirement: Plaintext exists only in the issuing response
The plaintext token SHALL appear only in the response that issued or rotated it. The control database SHALL hold only the SHA-256 hash of the token. The label SHALL be stored trimmed, and duplicate scopes and collections SHALL be stored once.

#### Scenario: Only the hash is stored
- **WHEN** a key has been issued
- **THEN** the control database row holds the SHA-256 hash of the token and no column holds the token or its secret

### Requirement: Label and scope validation
The server SHALL refuse an issue request with a 400 validation problem whose `errors` object names each failing field once. `label` SHALL be required, not blank, and at most 200 characters after trimming. `scopes` SHALL be a non-empty list drawn from `read`, `ingest` and `admin`, in lower case.

#### Scenario: Bad labels and scopes
- **WHEN** issue requests are sent with a null label, a blank label, a 201-character label, no scopes, `[]` scopes, scope `superuser`, or scope `READ`
- **THEN** each response is 400

#### Scenario: One mistake, one message
- **WHEN** a request is valid except for an over-long label
- **THEN** the `errors` object holds only `label`

### Requirement: Collection list validation
A key with `read` or `ingest` SHALL list `collections` or set `allCollections: true`, not both. An empty `collections` list SHALL be refused for every key. A key whose only scope is `admin` MAY omit both. At most 50 collections SHALL be listed, each 1 to 200 characters, with no `/` and no leading or trailing whitespace. Failures SHALL be reported under `collections`.

#### Scenario: Bad collection lists
- **WHEN** a `read` key request has both `collections` and `allCollections: true`, collection `a/b`, collection ` a`, collection `""`, or 51 collections
- **THEN** each response is 400 with an error on `collections`

#### Scenario: Omitted collections for a reader
- **WHEN** a request has scopes `["read"]`, no `collections`, and `allCollections` omitted or `false`
- **THEN** the response is 400 with an error on `collections`

#### Scenario: Admin-only key
- **WHEN** a request has scopes `["admin"]` and neither `collections` nor `allCollections`
- **THEN** the key is issued with no collections

### Requirement: Expiry validation
`expiresAt`, if given, SHALL be in the future and at most 730 days ahead, or the request SHALL get 400 with an error on `expiresAt`. Each validation limit SHALL be inclusive.

#### Scenario: Past expiry
- **WHEN** a request names an `expiresAt` one minute ago
- **THEN** the response is 400 with an error on `expiresAt`

#### Scenario: Limits are inclusive
- **WHEN** a request has a 200-character label, 50 valid collections and an `expiresAt` exactly 730 days ahead
- **THEN** the key is issued

#### Scenario: Just past two years
- **WHEN** a request names an `expiresAt` one tick past 730 days ahead
- **THEN** the response is 400

### Requirement: All-collections keys need an explicit flag
A key SHALL reach every collection only through `allCollections: true` in the issue request. Omitting `collections`, sending an empty list, or sending `allCollections: false` SHALL never produce an all-collections key.

#### Scenario: allCollections false
- **WHEN** a request has scopes `["read"]`, no `collections` and `allCollections: false`
- **THEN** the response is 400

#### Scenario: Explicit all-collections
- **WHEN** a request has scopes `["read"]` and `allCollections: true`
- **THEN** the issued key has `allCollections: true` and an empty `collections` list

### Requirement: Admin cannot be bound to collections
An issue request that holds `admin` and includes a `collections` list, even an empty one, SHALL get 400 with an error on `collections` and `code` `admin_key_bound`. Other validation failures SHALL carry no `code`. A key MAY hold `admin` beside `read` or `ingest` with `allCollections: true`.

#### Scenario: Admin with a collection list
- **WHEN** a request has scopes `["admin","read"]` and collections `["a"]`
- **THEN** the response is 400 with `code` `admin_key_bound`

#### Scenario: Admin with every collection
- **WHEN** a request has scopes `["admin","read"]` and `allCollections: true`
- **THEN** the key is issued

### Requirement: The calling key must still be active
When a key issues, rotates or revokes another key, the server SHALL read the caller's record again. If the caller was revoked or has expired since it authenticated, the request SHALL get 403 with title `Calling key is not active` and `code` `caller_inactive`, and nothing SHALL change.

#### Scenario: Caller revoked mid-request
- **WHEN** the calling admin key is revoked while its issue request is running
- **THEN** the response is 403 with `code` `caller_inactive` and no key is stored

### Requirement: A key never hands out a key wider than itself
A key wider than the caller SHALL be refused with 403, title `Key is wider than the caller`, `code` `key_exceeds_caller`, and `dimension` of `scopes`, `collections` or `lifetime`. The caller grants its own scopes, and `admin` also grants `read` and `ingest`. A caller with no collection list, or all-collections, covers every collection. An expiring caller cannot grant a key that outlives it.

#### Scenario: Expiring admin issues a longer key
- **WHEN** an admin key expiring in 1 day issues a key with `expiresAt` 30 days ahead
- **THEN** the response is 403 with `code` `key_exceeds_caller` and `dimension` `lifetime`

#### Scenario: Expiring admin issues a key that never expires
- **WHEN** an admin key expiring in 1 day issues an admin-only key with no `expiresAt`
- **THEN** the new key expires when the caller does

### Requirement: Default expiry of an issued key
With no `expiresAt` in the request, the key SHALL expire at the sooner of the caller's own `expiresAt` and, when `Memoria:Auth:DefaultKeyLifetime` is set and the key holds `read` or `ingest`, the issue time plus that lifetime. A key whose only scope is `admin` SHALL NOT get the default lifetime. With neither, the key SHALL never expire.

#### Scenario: Default lifetime applies
- **WHEN** `DefaultKeyLifetime` is `365.00:00:00` and an admin key that never expires issues a `read` key without `expiresAt`
- **THEN** the new key expires 365 days after it was issued

#### Scenario: Admin-only key is exempt
- **WHEN** `DefaultKeyLifetime` is set and an admin-only key is issued without `expiresAt`
- **THEN** the new key never expires

#### Scenario: Admin beside a data scope is not exempt
- **WHEN** `DefaultKeyLifetime` is set and a key with `admin` and `read` on all collections is issued without `expiresAt`
- **THEN** the new key gets the default lifetime

### Requirement: List keys
`GET /v1/admin/keys` SHALL answer 200 with `{ "keys": [...] }`, holding every key, including revoked and expired ones, ordered by creation time and then id. Each entry SHALL carry `id`, `label`, `scopes`, `collections`, `allCollections`, `createdAt`, `expiresAt`, `revokedAt` and `lastUsedAt`, and SHALL NOT carry a token, a secret or a hash.

#### Scenario: Listing after an issue
- **WHEN** a key labelled `laptop` for `claude-sessions` has been issued and the admin lists keys
- **THEN** the list holds that key with label `laptop` and collections `["claude-sessions"]`
- **AND** the body contains neither the token, its secret, nor the word `hash`

### Requirement: Revoke a key
`DELETE /v1/admin/keys/{id}` SHALL mark the key revoked and answer 204, and the key SHALL be refused from its next request. Revoking an already revoked key SHALL answer 204 and keep the first revocation time. An unknown id SHALL get 404 with title `Not found`, detail `No API key has that id.` and `code` `not_found`.

#### Scenario: Revoke and repeat
- **WHEN** an admin revokes a working reader key, then revokes it again
- **THEN** both responses are 204 and the reader's next request is 401

#### Scenario: Unknown id
- **WHEN** an admin calls `DELETE /v1/admin/keys/0000000000000000`
- **THEN** the response is 404 with `code` `not_found`

### Requirement: Who may revoke whom
A key MAY always revoke itself. Revoking another key that is still active SHALL follow the wider-than-caller rule, so an expiring key cannot revoke an active key that outlives it (403, `key_exceeds_caller`). Revoking a key that is already revoked or expired SHALL NOT be checked against the caller.

#### Scenario: Expiring admin revokes itself
- **WHEN** an admin key that expires tomorrow revokes its own id
- **THEN** the response is 204

#### Scenario: Expiring admin revokes a longer-lived key
- **WHEN** an admin key that expires tomorrow revokes an active key that never expires
- **THEN** the response is 403 with `code` `key_exceeds_caller`

### Requirement: Rotate a key
`POST /v1/admin/keys/{id}:rotate` SHALL give the key a new secret and answer 200 with `Cache-Control: no-store` and `{ "key": "<new token>", "info": <key info> }`. The id, label, scopes, collections and expiry SHALL stay the same. The previous token SHALL stop working at once. An unknown id SHALL get 404 with `code` `not_found`.

#### Scenario: Old token stops
- **WHEN** an admin rotates a working reader key
- **THEN** the response carries a new token with the same id, the new token works, and the old token gets 401

### Requirement: Keys that cannot be rotated
A revoked or expired key SHALL get 409 with title `Key is not active` and `code` `key_inactive`. This SHALL include a key revoked between the lookup and the update, which SHALL keep no new secret. A key holding `admin` beside a collection list SHALL get 409 with `code` `bound_admin_key`. A key wider than the caller SHALL get 403 with `code` `key_exceeds_caller`.

#### Scenario: Revoked key
- **WHEN** an admin rotates a revoked key
- **THEN** the response is 409 with `code` `key_inactive`

#### Scenario: Old bound admin key
- **WHEN** an admin rotates a stored key holding `admin` beside collections `["a"]`
- **THEN** the response is 409 with `code` `bound_admin_key`

### Requirement: Key management is logged by key id
Issuing, revoking and rotating a key SHALL each log one information line naming the target key id and the acting key id (event ids 3300, 3301 and 3302). These lines SHALL NOT hold any token or secret.

#### Scenario: Issue is logged
- **WHEN** admin key `A` issues key `B`
- **THEN** the log holds `API key B issued by A` and no token

### Requirement: Bootstrap the first admin key
Running the API with `--bootstrap-admin-key <label>` as its first arguments SHALL create an admin-only key with no collections and no expiry, print its token once on stdout, print a notice naming the key id on stderr, and exit 0 without starting a host. The remaining arguments SHALL reach the configuration stack.

#### Scenario: First key
- **WHEN** the control database has no admin key and the operator runs `--bootstrap-admin-key ops --Memoria:Auth:DatabasePath=/data/control.db`
- **THEN** stdout holds exactly one `mem_` token, the exit code is 0, and the key has scopes `["admin"]`
- **AND** the token manages keys but gets 403 on `GET /v1/collections`

### Requirement: Bootstrap refuses a second admin by default
The bootstrap command SHALL refuse with exit code 1 and a message on stderr while an active admin key exists, unless `--allow-additional-admin` is also passed. Only an unexpired, unrevoked key holding `admin` with no collection list SHALL count as an active admin.

#### Scenario: Admin already exists
- **WHEN** an active unbound admin key exists and the operator runs `--bootstrap-admin-key second`
- **THEN** the exit code is 1 and no key is created

#### Scenario: Deliberate second admin
- **WHEN** an active admin key exists and the operator runs `--bootstrap-admin-key second --allow-additional-admin`
- **THEN** a second admin key is created and the exit code is 0

#### Scenario: Only a bound admin exists
- **WHEN** the only admin key holds `admin` beside a collection list
- **THEN** `--bootstrap-admin-key new` creates a key and exits 0

### Requirement: Bootstrap argument errors
A missing label, or a label that starts with `--`, SHALL print `Usage: --bootstrap-admin-key <label> [--allow-additional-admin]` on stderr and exit 2. A missing `Memoria:Auth:DatabasePath` SHALL print a message on stderr and exit 1.

#### Scenario: No label
- **WHEN** the operator runs `--bootstrap-admin-key` alone
- **THEN** the exit code is 2 and stderr holds the usage line

#### Scenario: No database path
- **WHEN** the operator runs `--bootstrap-admin-key ops` with no `DatabasePath` configured
- **THEN** the exit code is 1

### Requirement: The control database is durable and private
Keys and audit records SHALL live in one SQLite file at `Memoria:Auth:DatabasePath`, separate from the search index. At startup in `ApiKey` mode the server SHALL create the file and its parent directory if needed, use write-ahead logging with `synchronous = NORMAL`, and on non-Windows systems set the file mode to owner read and write only.

#### Scenario: Fresh path
- **WHEN** `DatabasePath` names a file in a directory that does not exist
- **THEN** the directory and file are created, and the file mode is 0600 on Linux and macOS

### Requirement: Control database schema versions
The server SHALL migrate the control database to schema version 3 in one transaction at startup. A database whose schema version is newer than the build understands SHALL stop the host with a message naming both versions. Every active key's hash SHALL be loaded into memory at startup.

#### Scenario: Newer schema
- **WHEN** the control database reports `user_version` 4
- **THEN** startup fails saying the database has schema version 4 and the build understands up to 3

#### Scenario: Repeated startup
- **WHEN** the host starts twice on the same database
- **THEN** the second start applies no migration and succeeds
