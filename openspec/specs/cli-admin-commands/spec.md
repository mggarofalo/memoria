# cli-admin-commands Specification

## Purpose

This capability covers the `memoria` CLI commands for administering a server: `keys` (`create`, `list`, `rotate`, `revoke`), `workers` (`list`, `drain`, `enable`), `queue` (`status`, `retry`, `cancel`, `pause`, `resume`), `reindex` and `ready`. It describes their arguments, the requests they send, what they print, and how they treat issued key plaintext. The code is `cli/cmd/keys.go`, `cli/cmd/ops.go` and `cli/internal/output/{keys,ops,ready}.go`. Key resolution, output format rules and general exit codes are in `cli-foundation`; the server's scope and authorization rules are in the API's own specs.

## Requirements

### Requirement: Arguments checked before sending
Admin commands SHALL validate their positional argument locally and exit 2 without contacting the server when it is wrong. A key id SHALL match `^[A-Za-z0-9-]{1,64}$`, so a whole `mem_<id>_<secret>` key pasted in its place is refused with a message saying it has not been sent. Each SHALL take exactly one argument. Refusals SHALL NOT repeat the argument. `keys`, `workers` and `queue` with no subcommand SHALL show help.

#### Scenario: Key pasted as an id
- **WHEN** a user runs `memoria keys revoke mem_abc123_secretpart`
- **THEN** the command exits 2 saying it is not a key id and that it has not been sent
- **AND** no request is made

### Requirement: Worker name and job id formats
A worker name SHALL match `^[A-Za-z0-9_.:\[\]-]{1,64}$` and SHALL NOT be `.` or `..`. A job id SHALL match `^[A-Za-z0-9-]{1,64}$`.

#### Scenario: Path-like worker name
- **WHEN** a user runs `memoria workers drain ..`
- **THEN** the command exits 2 and sends nothing

### Requirement: Keys create
`memoria keys create` SHALL require `--label` (not blank) and at least one `--scope` (`read`, `ingest` or `admin`, repeatable), and SHALL exit 2 otherwise. It SHALL send `POST /v1/admin/keys` with `label`, `scopes`, `collections` from repeated `--collection` or `null` when none, `allCollections: true` only with `--all-collections` and `null` otherwise, and `expiresAt` from `--expires-at`, which SHALL be an RFC 3339 time, or `null`. `--collection` with `--all-collections` SHALL exit 2.

#### Scenario: Scoped read key
- **WHEN** a user runs `memoria keys create --label laptop --scope read --collection claude-sessions`
- **THEN** the body has `"scopes":["read"]`, `"collections":["claude-sessions"]` and `"allCollections":null`

#### Scenario: Both collection flags
- **WHEN** a user passes `--collection notes --all-collections`
- **THEN** the command exits 2 with "use --collection or --all-collections, not both"

#### Scenario: Bad expiry
- **WHEN** a user passes `--expires-at tomorrow`
- **THEN** the command exits 2 asking for an RFC 3339 time

### Requirement: Keys create never widens a key
Nothing in `keys create` SHALL fall back to an all-collections key: a read key with no collections is sent as such and left to the server to refuse. The response SHALL be `201`; another 2xx status SHALL fail with exit 1.

#### Scenario: Read key with no collections
- **WHEN** a user runs `memoria keys create --label r --scope read` with neither `--collection` nor `--all-collections`
- **THEN** the body has `"collections":null` and `"allCollections":null`

### Requirement: Issued key plaintext goes to stdout once
For `keys create` and `keys rotate`, the CLI SHALL first write to stderr `<Created|Rotated> key <id> (<scopes>; <collections>). This is the only time its plaintext is available.`, then write the plaintext key alone on one line to stdout. With `--format json` it SHALL instead write the server's response, which includes the plaintext. The collections part SHALL read `ALL collections` for an all-collections key and `no collections` for none.

#### Scenario: Capture the key
- **WHEN** a user runs `KEY=$(memoria keys create --label ci --scope ingest --collection notes)`
- **THEN** `KEY` holds only the plaintext key and the description appears on stderr

### Requirement: Issued key plaintext is not kept or leaked
If stdout cannot be written, the command that issued a key SHALL fail and tell the user the key exists and should be revoked. After writing, the new key SHALL be scrubbed from anything else the process prints. A response without a key or an id SHALL fail with exit 1. The plaintext SHALL NOT be written to `config.json` or any store.

#### Scenario: Stdout closed
- **WHEN** writing the plaintext to stdout fails
- **THEN** the command exits 1 with a message that key `<id>` exists but its plaintext could not be written, and to revoke it

### Requirement: Keys list
`memoria keys list` SHALL send `GET /v1/admin/keys` and never show key material. The default table SHALL show `ID`, `STATE`, `LABEL`, `SCOPES`, `COLLECTIONS`, `CREATED`, `EXPIRES` and `LAST USED`, with times in UTC RFC 3339 or `-`. `STATE` SHALL be `revoked` when the key has a revocation time, `expired` when its expiry is not after now, and `active` otherwise. A `200` without a `keys` array SHALL fail with exit 1.

#### Scenario: Revoked and expired keys
- **WHEN** the list has one revoked key and one whose expiry has passed
- **THEN** their `STATE` cells read `revoked` and `expired`

### Requirement: Keys rotate
`memoria keys rotate <id>` SHALL send `POST /v1/admin/keys/<id>:rotate`, expect `200`, and print the new plaintext as for `create`. When the rotated id is the id of the key this command used, read from a `mem_<id>_<secret>` key, it SHALL warn that the key has stopped working and to run `memoria auth login` with the new one. A `409` for a revoked or expired key SHALL exit 1 with the server's detail.

#### Scenario: Rotating the key in use
- **WHEN** the command's own key is `mem_k1_<secret>` and the user runs `memoria keys rotate k1`
- **THEN** stdout has the new key and stderr warns to log in again with it

### Requirement: Keys revoke
`memoria keys revoke <id>` SHALL send `DELETE /v1/admin/keys/<id>` and expect `204`, then report `Revoked key <id>.` on stderr. When `<id>` is the id of the key this command is using, it SHALL exit 2 without sending unless `--force` is given.

#### Scenario: Revoking the key in use
- **WHEN** the command's own key has id `k1` and the user runs `memoria keys revoke k1`
- **THEN** the command exits 2 with "pass --force to revoke it anyway" and sends nothing

#### Scenario: Forced
- **WHEN** the same command is run with `--force`
- **THEN** the request is sent and the command exits 0 on `204`

### Requirement: Scope hints on 403
For a `403`, the CLI SHALL add a hint chosen by the problem's `code`. For `collection_scoped_key` it SHALL say operations act on every collection and need an admin key bound to none, with `memoria keys create --label ops --scope admin`. All `403` responses SHALL exit 3.

#### Scenario: Collection-bound admin key
- **WHEN** `memoria workers list` gets `403` with `"code":"collection_scoped_key"`
- **THEN** the command exits 3 and the message suggests `memoria keys create --label ops --scope admin`

### Requirement: Insufficient-scope hints
For a `403` with code `insufficient_scope` whose detail names `'read'`, the CLI SHALL say scopes do not imply one another and show how to issue and log in with a read key. For `insufficient_scope` naming `'admin'`, it SHALL say the first admin key comes from running the server with `--bootstrap-admin-key`.

#### Scenario: Admin key reading
- **WHEN** `memoria query x` with an admin key gets `403` with `"code":"insufficient_scope"` and a detail naming `'read'`
- **THEN** the message says an admin key cannot read, by design

### Requirement: Workers list
`memoria workers list` SHALL send `GET /v1/admin/workers`. The default table SHALL show `NAME`, `STATE`, `CIRCUIT`, `IN FLIGHT`, `CALLS`, `ERRORS` (a whole percent), `ROLES`, `PRIORITY`, `LAST HEARTBEAT` and `HOST`, with a drained worker's state shown as `drained (<state>)`. With no workers it SHALL print `No workers: the sidecar runs in <mode> LLM mode.`

#### Scenario: No workers
- **WHEN** the server lists no workers
- **THEN** stdout reads `No workers: the sidecar runs in <mode> LLM mode.` with the server's mode

### Requirement: Worker drain and enable
`memoria workers drain <name>` and `memoria workers enable <name>` SHALL send `POST /v1/admin/workers/<name>:drain` or `:enable` and print `Worker <name> is <state>, with <n> calls in flight.`

#### Scenario: Drain
- **WHEN** a user runs `memoria workers drain desktop` and the server answers with the drained worker and 2 calls in flight
- **THEN** stdout reads `Worker desktop is drained (<state>), with 2 calls in flight.`

#### Scenario: Unknown worker
- **WHEN** the server answers `404`
- **THEN** the command exits 4

### Requirement: Queue status
`memoria queue status` SHALL send `GET /v1/admin/queue`. Table output SHALL print `Paused: <yes|no>. Persistent: <yes|no>. Documents set aside: <n>.`, the job counts as `<q> queued (<h> held), <r> running, <s> succeeded, <f> failed`, and model calls running and waiting for interactive and background work.

#### Scenario: Paused queue summary
- **WHEN** the queue is paused, not persistent, and has no documents set aside
- **THEN** the table output starts `Paused: yes. Persistent: no. Documents set aside: 0.`

### Requirement: Queue status job list
After the summary, `memoria queue status` SHALL list the most recent jobs, 10 by default, with columns `ID`, `STATE`, `COLLECTIONS` (`all` when none are named), `EMBED`, `FORCE`, `ATTEMPTS`, `CREATED` and `ERROR`, or `No jobs.` when there are none. `--jobs 0` SHALL list every job the response holds, and a negative `--jobs` SHALL exit 2.

#### Scenario: All jobs
- **WHEN** the response holds 25 jobs and the user passes `--jobs 0`
- **THEN** all 25 are listed

#### Scenario: Negative limit
- **WHEN** a user passes `--jobs -1`
- **THEN** the command exits 2 with "--jobs must be 0 or more"

### Requirement: Job retry and cancel
`memoria queue retry <id>` and `memoria queue cancel <id>` SHALL send `POST /v1/admin/queue/jobs/<id>:retry` or `:cancel`, expect `202`, and print `<Retried|Cancelled> job <id> (<state>, collections: <list|all>).` A `2xx` other than `202`, or a body without a job id, SHALL fail with exit 1.

#### Scenario: Retry
- **WHEN** a user runs `memoria queue retry j1` and the server answers `202` with job `j1` queued
- **THEN** stdout reads `Retried job j1 (queued, collections: all).`

### Requirement: Queue pause and resume
`memoria queue pause` and `memoria queue resume` SHALL send `POST /v1/admin/queue:pause` or `:resume`, expect `200` with a `paused` field, and print `The queue is <paused|running>: <counts>.` A `2xx` other than `200`, or a body without the `paused` field, SHALL fail with exit 1.

#### Scenario: Pause answer without state
- **WHEN** the server answers `200` with `{}`
- **THEN** the command exits 1

### Requirement: Reindex
`memoria reindex` SHALL send `POST /v1/admin/reindex` with `collections` from repeated `--collection` or `null` for every collection, `embed` set to `false` with `--no-embed` and `true` otherwise, and `force: true` only with `--force` (otherwise `null`). `--force` with `--no-embed` SHALL exit 2 before sending. It SHALL expect `202` and print `Queued job <id> (<state>, collections: <list|all>).`

#### Scenario: Rescan one collection
- **WHEN** a user runs `memoria reindex --collection notes --no-embed`
- **THEN** the body is `{"collections":["notes"],"embed":false,"force":null}`

#### Scenario: Contradictory flags
- **WHEN** a user passes `--force --no-embed`
- **THEN** the command exits 2 with "--force re-embeds, so it cannot go with --no-embed"

### Requirement: Ready
`memoria ready` SHALL send `GET /ready` with the resolved key, adding `strict=true` only with `--strict`. It SHALL print `Status: <status>.` and a `Reason:` line when given, and SHALL end with `Trace: <X-Trace-Id>` when the header is present. It SHALL exit 0 on `200` and exit 5 on `503`, after printing the report. A `200` without a `status` SHALL exit 1, and other statuses follow the shared exit codes.

#### Scenario: Not ready
- **WHEN** the server answers `503` with `{"status":"not_ready"}`
- **THEN** stdout shows `Status: not_ready.` and the command exits 5

#### Scenario: Empty answer
- **WHEN** the server answers `200` with `{}`
- **THEN** the command exits 1

### Requirement: Ready backend report
After the status lines, `memoria ready` SHALL print the backend report when the response has one: sidecar version and uptime, index totals, pending jobs and persistence, a stuck job, model-work mode, workers up of total, unavailable roles, and documents set aside. Without the report it SHALL print `No backend detail: that takes a key with the admin scope.`

#### Scenario: Non-admin key
- **WHEN** the response has no `sidecar` member
- **THEN** stdout says backend detail takes a key with the admin scope
