# sidecar-grep Specification

## Purpose

This capability covers `POST /grep` on the memoria-qmd sidecar: exact-text and regular-expression search over the indexed corpus with the `rg` binary, its selection of files, its limits and its output. The code is `sidecar/src/grep-route.ts`, `grep.ts`, `grep-select.ts`, `grep-output.ts` and `ripgrep.ts`, and the grep settings in `config.ts`. Hybrid search, the glob grammar and frontmatter filters it reuses are specified in `sidecar-corpus-reads`. Auth, the error shape and `/ready` are in `sidecar-service`.

## Requirements

### Requirement: Grep runs only when a usable rg is present
At startup the sidecar SHALL run `rg --version` and then `rg` with every flag grep uses over empty input, and SHALL treat grep as available only when the first exits 0 and the second exits 1. When grep is not available, `POST /grep` SHALL answer 501 `grep_unavailable` and nothing else SHALL change. `GET /ready` SHALL report `grep.available`, `grep.version` (the first line of `rg --version`) and `grep.reason`, and grep's state SHALL not change `/ready`'s `status`.

#### Scenario: No rg installed
- **WHEN** `rg` is not on the path at startup
- **THEN** `POST /grep` answers 501 `grep_unavailable`, `/ready` shows `grep.available: false` with a reason, and search still works

#### Scenario: rg present
- **WHEN** `rg` passes both checks
- **THEN** `/ready` shows `grep.available: true` and its version line

### Requirement: The request names its collections explicitly
`POST /grep` SHALL require `pattern` and exactly one of a non-empty `collections` (1 to 50 names) or `allCollections: true`. A missing or empty list without `allCollections`, or both together, SHALL get 400 `validation`. A name the index does not hold SHALL get 400 `unknown_collection`. The route SHALL require the bearer secret, and unknown fields SHALL get 400 `validation`.

#### Scenario: No collections
- **WHEN** the body is `{ "pattern": "x" }`
- **THEN** the response is 400 `validation`, and no file is read

#### Scenario: All collections said in so many words
- **WHEN** the body is `{ "pattern": "x", "allCollections": true }`
- **THEN** every collection in the index is searched

### Requirement: The pattern is bounded and match options default off
`pattern` SHALL be 1 to 1024 characters with no NUL, line feed or carriage return. `fixed` SHALL match it as a literal, `ignoreCase` SHALL ignore case, and `word` SHALL match whole words; all default to false.

#### Scenario: Line break in the pattern
- **WHEN** `pattern` contains a newline
- **THEN** the response is 400 `validation`

### Requirement: Context and match caps are bounded
`context` SHALL be 0 to 3 lines on each side, default 0. `maxMatches` SHALL be 1 to `MEMORIA_QMD_GREP_MAX_MATCHES` (default setting 1000), default 100 or the setting if lower. `maxPerDocument` SHALL be 1 to `MEMORIA_QMD_GREP_MAX_PER_DOCUMENT` (default setting 100), default 10 or the setting if lower. `filesOnly` SHALL return each matching document's first match with no context.

#### Scenario: Default caps
- **WHEN** a grep omits `maxMatches` and `maxPerDocument` and both settings keep their defaults
- **THEN** at most 100 matches return, and at most 10 from any one document

#### Scenario: Files only
- **WHEN** `filesOnly` is true and `context` is 2
- **THEN** each matching document appears once, with empty `before` and `after`

### Requirement: The engine never backtracks
The sidecar SHALL run `rg` with `--engine default`, which refuses backreferences and look-around, `--no-config`, `--no-follow`, `--no-messages`, one thread, plain output with NUL after the file name and never `--json`, `--max-columns 400` with preview, `--max-count` set to the per-document cap, `--max-filesize` set to `MEMORIA_QMD_GREP_MAX_FILE_BYTES`, `--regex-size-limit 1M` and `--dfa-size-limit 16M`.

#### Scenario: Backreference
- **WHEN** `pattern` is `(a)\1`
- **THEN** the response is 400 `invalid_pattern`

### Requirement: Patterns cannot pose as flags and rejections are reported
The pattern SHALL follow `-e` and the paths SHALL follow `--`, so neither can be read as a flag. A pattern `rg` cannot parse SHALL get 400 `invalid_pattern` with `rg`'s reason, cut to 300 characters, and no path. A pattern that compiles past the size limit SHALL get 400 `pattern_too_complex`. The pattern SHALL be judged even when no document is selected.

#### Scenario: Pattern that looks like a flag
- **WHEN** `pattern` is `--files`
- **THEN** it is searched for as text

#### Scenario: Bad pattern with nothing selected
- **WHEN** `pattern` is `(` and the filters select no document
- **THEN** the response is still 400 `invalid_pattern`

### Requirement: Grep reads only documents the index holds
The files searched SHALL be the active documents the index holds in the chosen collections, never a walk of the folders, so temporary files, `.memoria-root` and files QMD ignores are never read. A document whose collection has no root, or whose path resolves outside its root, SHALL be left out. A file gone since the scan SHALL be left out, and a collection whose root is missing SHALL be searched as empty.

#### Scenario: File the index does not hold
- **WHEN** a temporary file sits in a collection's folder but the index does not hold it
- **THEN** `rg` never reads it

### Requirement: Paths and filters narrow the files before rg runs
Optional `paths` (up to 10 globs in the multi-get grammar, matched against `collection/path` and `path`) and `filters` (the search filters) SHALL narrow the list before `rg` reads anything; a glob outside the grammar or a bad date SHALL get 400 `validation`.

#### Scenario: Narrowed by date
- **WHEN** a grep has `filters: { "since": "2026-11-01" }`
- **THEN** documents dated before that day are not handed to `rg`

### Requirement: Documents are searched newest first and once each
Documents SHALL be searched newest first by frontmatter instant, undated ones last, ties broken by `collection/path` in descending order. A file indexed by two collections SHALL be searched once, under the first of its documents in that order.

#### Scenario: Shared file
- **WHEN** one file is indexed by collections `a` and `b`
- **THEN** its matches appear once

### Requirement: Grep runs in bounded batches
`rg` SHALL run over the selected files in batches of at most 1000 paths and at most a command-line byte budget (512000 bytes, 24000 on Windows), in order. `maxPerDocument` SHALL cap matches in one document without truncating. A file larger than `MEMORIA_QMD_GREP_MAX_FILE_BYTES` (default 32 MiB) SHALL not be searched and SHALL be counted in `documentsSkipped`. An `rg` that dies on its own SHALL give 500 `grep_failed`.

#### Scenario: File over the size limit
- **WHEN** a selected file is larger than `MEMORIA_QMD_GREP_MAX_FILE_BYTES`
- **THEN** it is not searched and is counted in `documentsSkipped`

### Requirement: A run stops at the first limit and says why
The grep run SHALL stop and answer 200 with what it has found when any of these is reached: one match more than `maxMatches` arrives (`truncatedReason: "max_matches"`); the matched text, context and paths pass `MEMORIA_QMD_GREP_MAX_RESPONSE_BYTES`, default 1048576 (`"bytes"`); or `MEMORIA_QMD_GREP_DEADLINE_MS`, default 10000 and at most 30000, passes (`"timeout"`), when `rg` is killed. `truncated` SHALL be true exactly when `truncatedReason` is not null.

#### Scenario: More matches than asked for
- **WHEN** `maxMatches` is 5 and the corpus holds 50 matches
- **THEN** 5 matches return with `truncated: true` and `truncatedReason: "max_matches"`

#### Scenario: Deadline
- **WHEN** `rg` is still running at the deadline
- **THEN** it is killed and the matches so far return with `truncatedReason: "timeout"`

#### Scenario: Exactly enough
- **WHEN** `maxMatches` is 5 and the corpus holds exactly 5 matches
- **THEN** all 5 return with `truncated: false`

### Requirement: Matches point at lines get can read, and say when they may not
Each match SHALL have `file` (`collection/path`), `collection`, `path`, `docid` (first 6 characters of the index's hash), `line` (1-based), `text`, `before` and `after` (context lines in order), and `stale`. A line longer than 400 bytes SHALL come back as `rg`'s preview ending in `[... omitted end of long line]`. Matches SHALL be newest document first and in line order within one.

#### Scenario: Unchanged file
- **WHEN** a file matches what the index holds
- **THEN** its matches have `stale: false`, and `GET /docs/{file}:{line}` shows `text` on that line

### Requirement: Matches say when their file may have changed
Each matched file SHALL be hashed once as QMD hashes it, reading it as UTF-8 text, and `stale` SHALL be true when the hash differs from the index's, when the file could not be read, when the 256 MiB hashing budget for the run is spent, or when the deadline left it unchecked.

#### Scenario: File changed after the last scan
- **WHEN** a document is rewritten on disk and the debounced scan has not run
- **THEN** its matches come back with `stale: true`

### Requirement: The grep response reports its counts
Besides the matches, the grep response SHALL give `documentsSearched` (handed to `rg` before the run stopped), `documentsMatched`, `documentsSkipped`, `truncated`, `truncatedReason` and `tookMs`.

#### Scenario: Counts on a completed run
- **WHEN** a grep runs to completion
- **THEN** the response gives `documentsSearched`, `documentsMatched`, `documentsSkipped`, `truncated`, `truncatedReason` and `tookMs` alongside the matches

### Requirement: Greps have their own bounded gate
At most `MEMORIA_QMD_GREP_CONCURRENCY` greps (default 2, 1 to 64) SHALL run at once, and at most `MEMORIA_QMD_GREP_QUEUE` (default 8) SHALL wait. A grep that finds the queue full, or waits longer than `MEMORIA_QMD_GREP_MAX_WAIT_MS` (default 5000), SHALL get 503 `grep_busy` with `Retry-After: 2`. Searches SHALL not wait behind greps. A caller that disconnects SHALL stop its run, and one that left while queued SHALL never start `rg`.

#### Scenario: Grep queue full
- **WHEN** 2 greps run, 8 wait, and another arrives
- **THEN** it gets 503 `grep_busy` with `Retry-After: 2`, and a search sent at the same time is served

#### Scenario: Caller gone while queued
- **WHEN** a caller disconnects before its grep is admitted
- **THEN** `rg` is never started for it

### Requirement: Grep logs counts only
For each grep the sidecar SHALL log one line with the number of collections, `documentsSearched`, the number of matches, `truncatedReason` and `tookMs`, and SHALL never log the pattern or matched text.

#### Scenario: Sensitive pattern
- **WHEN** a grep searches for `sk-live-`
- **THEN** no log line contains `sk-live-`
