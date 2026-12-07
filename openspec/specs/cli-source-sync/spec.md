# cli-source-sync Specification

## Purpose

This capability covers `memoria sources`, which keeps local folders of Markdown in the corpus: `add`, `remove`, `list` and `sync`. It describes the sources file, the per-server cursor, which files are sent and how, the first-run dry run, retries, and when a run stops. The code is `cli/cmd/sources.go`, `cli/cmd/sources_sync.go`, `cli/internal/sources` and `cli/internal/output/sources.go`. Key and URL resolution and exit codes are in `cli-foundation`; how the server stores, redacts and orders ingested documents is in the API's ingest specs.

## Requirements

### Requirement: Sources file
Configured sources SHALL be kept in `sources.json` in the CLI's config directory, as `{"sources": [{"name", "path", "collection"}]}`, read and written with the same private-file rules as the credentials file. It SHALL hold no key and no document text. A missing file SHALL mean no sources, and a file that is not valid JSON SHALL be an error.

#### Scenario: No sources yet
- **WHEN** `sources.json` does not exist and a user runs `memoria sources list`
- **THEN** the command prints an empty table and exits 0

### Requirement: Adding a source
`memoria sources add <name> --path <folder> --collection <name>` SHALL record a source and send nothing. `--path` SHALL be a folder this user can read, and SHALL be stored as an absolute path. A second source with the same name SHALL be refused. Each refusal SHALL exit 2.

#### Scenario: Add
- **WHEN** a user runs `memoria sources add notes --path ~/notes --collection notes`
- **THEN** `sources.json` gains the source with the absolute folder path, stderr says nothing has been sent, and no request is made

### Requirement: Source name and collection rules
A source name SHALL match `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` and SHALL NOT have the `mem_<id>_<secret>` shape of a key; a refusal SHALL NOT repeat it. `--collection` SHALL be non-empty, at most 200 bytes, free of `/` and NUL, and without surrounding space. Each refusal SHALL exit 2.

#### Scenario: Key pasted as a name
- **WHEN** a user runs `memoria sources add mem_abc_secretvalue --path ~/notes --collection notes`
- **THEN** the command exits 2 and the value does not appear in the output

### Requirement: Removing a source
`memoria sources remove <name>` SHALL drop the source, leave its documents on the server, and exit 4 when no source has that name.

#### Scenario: Remove an unknown source
- **WHEN** a user runs `memoria sources remove nope`
- **THEN** the command exits 4 with "no source has that name"

### Requirement: Listing sources
`memoria sources list` SHALL need no key and no network. It SHALL show, for each source, `NAME`, `COLLECTION`, `PATH`, `TRACKED` and `LAST SYNC`. Tracked and last-sync values SHALL come from the cursor for the server the URL resolves to, without the plain-http checks since nothing is sent. With no server URL known, `TRACKED` SHALL be `-`, and a source never synced SHALL show `never`.

#### Scenario: No server known
- **WHEN** no `--api-url`, `MEMORIA_URL` or profile URL exists
- **THEN** the list still prints, with `-` under `TRACKED`

### Requirement: Listing sources as JSON
`memoria sources list --format json` SHALL print the CLI's own array of `{name, path, collection, tracked, lastSync}`, with `tracked` `null` when unknown.

#### Scenario: JSON list with no server known
- **WHEN** no `--api-url`, `MEMORIA_URL` or profile URL exists and a user runs `memoria sources list --format json`
- **THEN** stdout is an array with one `{name, path, collection, tracked, lastSync}` object per source, each with `tracked` set to `null`

### Requirement: Which files are walked
A sync SHALL walk the source's folder without following links. It SHALL leave out, without comment, hidden files and folders (names starting with `.`) and files whose extension is not `.md` (compared without regard to case). Reads SHALL go through a handle rooted at the folder, so a link swapped in later cannot reach outside it.

#### Scenario: Hidden folder
- **WHEN** the folder holds `.git/notes.md`
- **THEN** it is neither sent nor mentioned

### Requirement: Files left out with a reason
A sync SHALL name on stderr, as left out with a reason, a `.md` entry that is not a regular file (such as a link), a file that is not valid UTF-8, a file over 16 MiB, and an entry that could not be read.

#### Scenario: Link to a private key
- **WHEN** the folder holds `id.md`, a symlink to a file outside it
- **THEN** it is not sent and stderr names `id.md` as left out because it is not a regular file

### Requirement: Per-server cursor
For each source and server, the CLI SHALL keep a cursor file in `sources-state/` beside the config, named by a hash of the server origin, source name and collection. Another server SHALL start from its own first run.

#### Scenario: Another server
- **WHEN** a source synced to one server is synced with `--api-url` naming another server
- **THEN** the run is a first run for that server and sends nothing without `--apply`

### Requirement: Cursor contents and damage
The cursor SHALL hold the origin, source, collection, last sync time, and for each sent file its relative path, SHA-256 and the `updated` time sent, but no text. Its writes SHALL be atomic. A damaged cursor SHALL stop the run with an error that says to delete it, rather than be treated as empty.

#### Scenario: Damaged cursor
- **WHEN** the cursor file is not valid JSON
- **THEN** the sync fails, names the file, and says the next run after deleting it will be a dry run

### Requirement: First run is a dry run
When a source has no cursor for the server, `memoria sources sync` without `--apply` SHALL only report what it would send, as `new` or `changed` per file. It SHALL need no key and no network, though it does need a server URL to choose the cursor, and SHALL create no cursor. `--apply` SHALL send. Once a cursor exists, a plain sync SHALL send.

#### Scenario: First run
- **WHEN** a user runs `memoria sources sync notes` for the first time with no key
- **THEN** stdout lists `notes: would send <path> (new)` for each file, stderr says to pass `--apply`, nothing is sent, and the command exits 0

#### Scenario: Later run
- **WHEN** the same source was synced with `--apply` before and a user runs `memoria sources sync notes`
- **THEN** changed files are sent

### Requirement: Sync flags and source selection
`memoria sources sync --dry-run` SHALL report without sending at any time. `--apply` with `--dry-run` SHALL exit 2. A sync with no sources configured SHALL exit 2, and naming an unknown source SHALL exit 4.

#### Scenario: Conflicting flags
- **WHEN** a user runs `memoria sources sync --apply --dry-run`
- **THEN** the command exits 2 and nothing is sent

### Requirement: Only changed content is sent
A sync SHALL compare each file's SHA-256 with the cursor and send only files that are new or whose hash differs. A file listed in the cursor but missing from the folder SHALL only be counted as missing locally; sync SHALL never delete anything on the server. A run with nothing to send SHALL not connect, and so works offline and without a key.

#### Scenario: Touched file
- **WHEN** a file's modification time changes but its content does not
- **THEN** it is counted as unchanged and not sent

#### Scenario: Unmounted folder content
- **WHEN** every file in the cursor is missing from the folder
- **THEN** each counts under `MISSING LOCALLY` and no delete request is made

### Requirement: Document envelope
Each file SHALL be sent as `POST /v1/documents` with `collection` set to the source's collection, `source` to the source's name, `sourceId` and `title` to the file's slash-separated path within the folder, `body` to its text, and `updated` to its modification time in UTC truncated to milliseconds. When the cursor already recorded an `updated` at or after that time for the file, the CLI SHALL send the recorded time plus one second instead.

#### Scenario: Restored backup with an old time
- **WHEN** a file's content changed but its modification time is older than the `updated` the cursor recorded
- **THEN** the request's `updated` is the recorded time plus one second

### Requirement: Accepted documents
A sent file SHALL count as stored only when the server answers `202` with a `path`; anything else SHALL not count as stored. After each accepted file the cursor records its hash and `updated`.

#### Scenario: Unreadable success
- **WHEN** the server answers `202` with no `path`
- **THEN** the run stops with exit 1 and the file is not recorded

### Requirement: Saving progress
Before the first send for a source, the CLI SHALL write the cursor, so a run asked to send counts as started however it ends. It SHALL save the cursor again after every 25 files sent, when the run stops, and at the end, when it also records the last sync time.

#### Scenario: Interrupted run
- **WHEN** a run is killed after 30 files were accepted
- **THEN** at least the first 25 are in the cursor, and the next run sends the rest, possibly resending up to 5 harmlessly

### Requirement: Refused files do not stop the run
A `400`, `408`, `409`, `413` or `422` for one file, or a file that cannot be read when sent, SHALL be named on stderr as not sent with the reason, left out of the cursor so the next sync tries it again, and the run SHALL continue. At the end, the command SHALL exit 1 with "<n> file(s) were not sent".

#### Scenario: One file too large
- **WHEN** the server answers `413` for `a.md` and `202` for `b.md`
- **THEN** `b.md` is recorded, stderr says `a.md was not sent`, and the command exits 1
- **AND** the next sync sends only `a.md`

### Requirement: Other failures stop the run
Any other failure SHALL stop the run at once, including `401`, `403`, `404`, `5xx` and a lost connection. The CLI SHALL save the cursor, still print the report, and exit with that failure's code, with a message giving how many files were sent and how many were not reached, and that syncing again continues.

#### Scenario: Server down mid-run
- **WHEN** the server answers `502` on the third of ten files
- **THEN** the run stops after one request for that file, exits 5, and the report shows 2 sent and 8 not reached

#### Scenario: Key without the scope
- **WHEN** the server answers `403`
- **THEN** the run stops and exits 3

### Requirement: Waiting for a busy server
For a `429` or `503` with a `Retry-After` of more than zero and at most 2 minutes, the CLI SHALL say on stderr that the server is busy, wait that long, and try the same file again, up to 5 retries. Without a usable `Retry-After`, with a longer wait, or after 5 retries, the run SHALL stop with exit 6 for `429` or 5 for `503`. An interrupt while waiting SHALL stop the run.

#### Scenario: Short wait
- **WHEN** the server answers `429` with `Retry-After: 2` and then `202`
- **THEN** the CLI waits 2 seconds and the file is sent

#### Scenario: Long wait
- **WHEN** the server answers `503` with `Retry-After: 600`
- **THEN** the run stops at once with exit 5 and saves its place

### Requirement: Sync report
After a sync, the CLI SHALL print one row per source with `NAME`, `MODE` (`dry run` or `sync`), `COLLECTION`, `WOULD SEND`, `SENT`, `FAILED`, `NOT REACHED`, `UNCHANGED`, `MISSING LOCALLY`, `SKIPPED` and `REDACTED`, followed by a `would send` line per file for a dry run. `REDACTED` SHALL sum the redaction counts per rule the server returned, or read `none`.

#### Scenario: Redaction counts
- **WHEN** the server reports `{"aws-key": 2}` for one file and `{"aws-key": 1}` for another
- **THEN** the `REDACTED` cell reads `aws-key: 3`

### Requirement: Sync report as JSON
`memoria sources sync --format json` SHALL print the CLI's own array of reports with `name`, `collection`, `dryRun`, `wouldSend`, `sent`, `failed`, `remaining`, `unchanged`, `missingLocally`, `skipped`, `redactions` and `storedUnredacted` (the count of files stored in a collection with redaction disabled). Reports SHALL hold counts, rule names and relative paths, never document text.

#### Scenario: JSON report
- **WHEN** a user runs `memoria sources sync notes --format json`
- **THEN** stdout is an array of reports with those fields, holding counts, rule names and relative paths but no document text
