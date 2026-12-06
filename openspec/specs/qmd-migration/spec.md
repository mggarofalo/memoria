# qmd-migration Specification

## Purpose

This capability covers `memoria migrate`, which moves a local QMD setup to a Memoria server: `plan`, `report`, `push`, `verify`, `rerender`, `cutover` and `rollback`. The code is in `cli/cmd/migrate*.go`, `cli/internal/migrate/` and `cli/internal/output/{migrate,rerender}.go`. The server's ingest routes, their limits and their redaction belong to the ingest specs, and the redaction rules belong to the redaction spec. The general CLI contract (output formats, auth, exit code mapping) belongs to the CLI spec.

## Requirements

### Requirement: Explicit QMD config and read-only source handling
Every `migrate` subcommand that reads a corpus (`plan`, `report`, `push`, `verify`, `rerender`) SHALL require `--qmd-config <index.yml>`, with no default path, and SHALL exit 2 when it is missing. The commands SHALL read only the collections named in that file and SHALL never open QMD's `index.sqlite`. Running `memoria migrate` with no subcommand SHALL print help.

#### Scenario: Config not given
- **WHEN** a user runs `memoria migrate plan` with no `--qmd-config`
- **THEN** the command exits 2 with a message saying `--qmd-config` is required and has no default

### Requirement: QMD config validation
A QMD config larger than 4 MiB, one that is not valid YAML, or one with no `collections` entries SHALL be refused with exit 2, and a YAML parse error SHALL be reported without quoting the file. A collection with no `pattern` SHALL use `**/*.md`, and a path starting with `~/` SHALL be expanded to the home folder.

#### Scenario: Config without collections
- **WHEN** `--qmd-config` names a YAML file that has no `collections` key
- **THEN** the command exits 2 with a message asking the user to check the spelling of its `collections` key

#### Scenario: Invalid YAML does not leak the file
- **WHEN** the QMD config is not valid YAML
- **THEN** the command exits 2 with "the QMD config is not valid YAML" and no text from the file

### Requirement: File selection matches QMD
The commands SHALL select the files of a collection the way QMD indexes them: the collection's comma-separated patterns and its ignore rules, never following links, skipping any hidden file or folder (a name starting with `.`), skipping the folders `node_modules`, `.git`, `.cache`, `vendor`, `dist` and `build`, and leaving out a file whose text is only whitespace. A collection path that is not absolute SHALL be a problem for that collection.

#### Scenario: Blank file left out
- **WHEN** a selected file holds only spaces and newlines
- **THEN** it is not selected, it is counted as blank, and it does not cause a failure

#### Scenario: Ignore rule ending in a literal name prunes folders
- **WHEN** a collection has the ignore rule `archive`
- **THEN** no file under a folder named `archive` is selected

### Requirement: Unsupported pattern syntax is refused
A pattern or ignore rule SHALL use only names, `*`, `?`, a whole-segment `**`, and `{a,b}` lists. Anything else, such as an extglob, a negation, brackets, an escape, `..`, a leading `/`, a trailing `/` on an ignore rule, or an empty brace choice, SHALL be refused rather than guessed at, and the problem SHALL name the rule.

#### Scenario: Unsupported pattern
- **WHEN** a collection's pattern is `**/!(draft).md`
- **THEN** that collection is reported with a problem saying its pattern or ignore rule is one this cannot read the way QMD would
- **AND** no files are counted for it as if it were empty

### Requirement: Collection targets
`plan`, `push`, `verify` and `rerender` SHALL send each collection to a target collection of the same name, unless `--target local=target` (repeatable) gives another. A `--target` without `=`, with an empty local name, or with a target name holding a slash or surrounding space SHALL exit 2. A `--target` naming a collection the QMD config does not have SHALL exit 2.

#### Scenario: Target for an unknown collection
- **WHEN** `--target missing=x` names a collection that is not in the QMD config
- **THEN** the command exits 2

### Requirement: One source per target collection
`plan` and `push` SHALL exit 2 when two sources would go to the same target collection, including a collection and the raw Codex sessions in `plan`.

#### Scenario: Two collections to one target
- **WHEN** a user runs `memoria migrate push --qmd-config index.yml --target a=shared --target b=shared`
- **THEN** the command exits 2 with a message that two sources would go to the collection `shared`

### Requirement: Plan counts what would be sent
`memoria migrate plan` SHALL report, per collection, the target, the count and total bytes of selected files, the largest file, how many are over the default 2 MiB document limit, how many could not be read, how many are blank, how many have decomposed Unicode names, and the selected files a server would always refuse at their path, by reason. It SHALL need no key and contact no server.

#### Scenario: Clean plan
- **WHEN** every selected file can be read and stored
- **THEN** `plan` prints the counts and exits 0

### Requirement: Plan counts raw Codex sessions
With `--codex-sessions <folder>` (given at most once), `plan` SHALL also count raw Codex transcripts (`.jsonl` and `.jsonl.zst`) under `--codex-target`, default `codex-sessions`, including the largest decompressed size and how many exceed the default 256 MiB session upload limit.

#### Scenario: Codex sessions given twice
- **WHEN** a user passes `--codex-sessions` twice to `plan`
- **THEN** the command exits 2 and tells the user to run `plan` once for each folder

#### Scenario: Missing Codex folder
- **WHEN** `--codex-sessions` names a folder that does not exist
- **THEN** `plan` exits 1 with a problem for the raw Codex sessions

### Requirement: Plan exit code
`plan` SHALL exit 1 when a collection or the Codex folder could not be counted, when any selected file can never be stored, or when anything could not be read; `--accept-skips` SHALL excuse only the unread files and folders. A collection with no matching files SHALL produce a warning and not by itself fail.

#### Scenario: Unreadable file
- **WHEN** one selected file cannot be read
- **THEN** `plan` counts it as unreadable and exits 1
- **AND** with `--accept-skips` the same run exits 0 and still counts it

### Requirement: Path rules a server would refuse
The CLI SHALL judge each selected path, after Unicode NFC conversion, by the rules the server applies, and report each failure by reason code. The shape codes are `backslash`, `path_too_long` (more than 1024 UTF-16 code units), `too_many_folders` (more than 32 segments), `ends_in_a_dot`, `space_at_the_edge`, `control_or_invisible_character`, `character_windows_forbids` (any of `<>:"|?*`), `windows_device_name`, `windows_short_name` (such as `~1`) and `name_too_long` (a segment over 255 bytes).

#### Scenario: Windows device name
- **WHEN** a selected file is `notes/CON.md`
- **THEN** the plan counts one file under `windows_device_name` and exits 1

### Requirement: Other reasons a path is refused
The path check SHALL also report `folder_qmd_excludes`, `not_ending_in_md` (case-sensitive), `differs_only_in_case` (in the file or any folder above it, or two names with one NFC spelling), `text_not_valid_utf8`, and `modified_over_an_hour_ahead`. A name that looks like a credential is not judged here; `report` counts those.

#### Scenario: Names differing only in case
- **WHEN** a collection holds `Notes/a.md` and `notes/b.md`
- **THEN** one of them is counted under `differs_only_in_case`

#### Scenario: Future modification time
- **WHEN** a selected file's modification time is two hours ahead of the clock
- **THEN** it is counted under `modified_over_an_hour_ahead`

### Requirement: Redaction report
`memoria migrate report` SHALL run the server's redaction rules over exactly the files `plan` selects by invoking `dotnet <RedactionCheck.dll> --json --lists-on-stdin`, passing the file lists on stdin so none is written to disk. It SHALL report per collection only counts and rule names: files, changed, refused, skipped, names that look like a credential, replacements and files by rule, gitleaks findings by rule, unscanned and ignored counts. It SHALL never print a value, a path or a line.

#### Scenario: Report is advisory by default
- **WHEN** the tool reports refused documents and gitleaks findings and `--strict` is not given
- **THEN** the report prints the counts and exits 0

#### Scenario: Strict report
- **WHEN** `--strict` is given and a document was refused, a name looks like a credential, gitleaks found something not ignored, or gitleaks could not read a document
- **THEN** the command exits 1
- **AND** when the only issue is unread files, `--strict --accept-skips` exits 0

### Requirement: Redaction report prerequisites
For `report`, `--tool` SHALL name an existing file, and gitleaks SHALL be on `PATH` unless `--no-gitleaks` is given, or the command exits 2. `--no-gitleaks` SHALL print a warning that the check is weaker. A collection that cannot be counted SHALL exit 2 before the tool runs.

#### Scenario: Gitleaks missing
- **WHEN** gitleaks is not on `PATH` and `--no-gitleaks` is not given
- **THEN** the command exits 2 before running the tool

### Requirement: Running the redaction tool
`report` SHALL run the redaction tool without inherited credentials, and the tool's stderr SHALL not be shown. Its exit 1 SHALL be read as a result, and any other failure SHALL exit 1 with "the redaction check did not finish".

#### Scenario: Tool fails
- **WHEN** the redaction tool fails with an exit code other than 0 or 1
- **THEN** `report` exits 1 with "the redaction check did not finish"

### Requirement: Reviewed gitleaks findings
`report` SHALL accept `--gitleaks-ignore <file>`, a `.gitleaksignore`-form list of fingerprints `<collection>/<path>:<rule>:<line>`, and `--gitleaks-findings <file>`, where the tool writes the fingerprints of findings not listed. Both SHALL be passed through to the tool. Either flag combined with `--no-gitleaks` SHALL exit 2, and a `--gitleaks-ignore` that is missing or is a folder SHALL exit 2, so a typo cannot pass as a clean run.

#### Scenario: Ignore file with no gitleaks
- **WHEN** a user passes `--no-gitleaks --gitleaks-ignore reviewed.gitleaksignore`
- **THEN** the command exits 2

#### Scenario: Missing ignore file
- **WHEN** `--gitleaks-ignore` names a file that does not exist
- **THEN** the command exits 2 with "--gitleaks-ignore must name a readable file"

### Requirement: Push is a dry run unless applied
`memoria migrate push` without `--apply` SHALL send nothing, need no key, read each selected file only to judge it, print `Dry run, so nothing was sent. Pass --apply to send.`, and exit 1 if any selected file can never be stored or (without `--accept-skips`) anything could not be read.

#### Scenario: Dry run
- **WHEN** a user runs `memoria migrate push --qmd-config index.yml` with no key stored
- **THEN** nothing is sent and the command prints the per-collection summary with `dryRun` true

### Requirement: Applied push requests
With `--apply`, push SHALL send each selected file as is with `POST` to the rendered ingest route, with `collection`, the NFC `path`, `updated` set to the file's modification time in UTC truncated to milliseconds, `Content-Type: text/markdown` and a `Content-Length`. `--workers` SHALL default to 4 and accept 1 to 16, and any other value SHALL exit 2. A collection that cannot be counted SHALL exit 2 before anything is sent.

#### Scenario: Workers out of range
- **WHEN** a user passes `--workers 17`
- **THEN** the command exits 2 with "--workers must be from 1 to 16"

### Requirement: Push progress file
Push SHALL keep its progress per server origin, collection and target in an owner-only file under `<config>/memoria/migrate-state/`, holding paths, versions, sizes and results but no document text, saved atomically at least every 25 documents or 5 seconds. A damaged progress file SHALL be an error suggesting `--ignore-state`, not a fresh start. `--ignore-state` SHALL send everything again.

#### Scenario: Damaged progress file
- **WHEN** the progress file is not valid JSON
- **THEN** push stops with a message that the progress file is damaged and that `--ignore-state` sends everything again safely

### Requirement: Server confirms resumed documents
Before skipping a file the progress marks as sent at the same time and size, push SHALL ask the server for the path's ingest status and count it as already sent only when the server reports `complete` at that version, or as taken over when it reports `taken_over`; anything else is sent again. A local copy older than one the server confirms it holds complete SHALL not be sent and SHALL be refused as `older_than_sent`.

#### Scenario: Resume after interruption
- **WHEN** a push is interrupted and run again
- **THEN** documents the server confirms as `complete` at the same version are counted as already sent and not re-sent
- **AND** documents the server does not confirm are sent again

#### Scenario: Server lost its data
- **WHEN** the progress file says a document was sent but the server's status answer does not report it held
- **THEN** push sends the document again

### Requirement: Push answers that store, stop or refuse
Push SHALL count a 202 as stored only when the response names the same collection and path, and otherwise the run stops. 401, 403, 404, and 409 `ingest_not_enabled` or `collection_not_empty` SHALL stop the whole run, saving progress. 413 SHALL count as over the cap. Any other refusal SHALL be reported for that document without retry, by its server code when the code matches `^[a-z][a-z0-9_]{0,63}$` and as `http_<status>` otherwise.

#### Scenario: Not enabled stops the run
- **WHEN** the server answers 409 `ingest_not_enabled`
- **THEN** no further documents are sent, progress is saved, and the error tells the user to run again once that is fixed

#### Scenario: Unknown refusal
- **WHEN** the server answers 400 with code `invalid_path`
- **THEN** that document is counted under refused `invalid_path`, is not retried, and the other documents continue

### Requirement: Push waits for a busy server
Push SHALL wait out 409 `ingest_in_progress` using `Retry-After` (at least 1 second, at most 2 minutes each) for up to 6 minutes in total, then report it. 429 SHALL pause every worker for `Retry-After` (at least 2 seconds), for up to 240 tries. 503 `ingest_busy` SHALL pause every worker, for up to 60 tries. Each wait SHALL print its reason, and the `Retry-After` time when one was given.

#### Scenario: Rate limited
- **WHEN** the server answers 429 with `Retry-After: 10`
- **THEN** every worker waits about 10 seconds, the run prints that the key is rate limited, and the document is sent again

### Requirement: Push retries failed requests
Push SHALL retry other 503s, 502, 504 and transport errors with exponential backoff from 1 second up to 30 seconds, for up to 8 tries, after which the run stops with exit 5. 408 and 500 SHALL be retried up to 3 tries and then reported for that document. When a server asks for a wait longer than 2 minutes, push SHALL not wait: a 408 or 500 is then reported for that document, and any other retried answer stops the run.

#### Scenario: Gateway keeps failing
- **WHEN** the server answers 502 to every try for a document
- **THEN** push retries with backoff for up to 8 tries and then stops with exit 5

### Requirement: Takeover in push
When a document is refused with `path_owned` or `stale_version`, push SHALL ask for the path's status and count it as taken over only if the server reports `taken_over`, and SHALL note when the local copy's version differs from the taken-over one.

#### Scenario: Taken-over path
- **WHEN** a re-push gets 409 `path_owned` and the status route reports `taken_over`
- **THEN** the document counts as taken over, not refused

### Requirement: Spelling and changing files in push
Push SHALL send a file whose name is in decomposed Unicode form in NFC form. When two local files share one NFC name, the first SHALL be sent and each later one SHALL be refused locally as `second_spelling`. A file that disappears or becomes unreadable after selection SHALL be counted as unreadable. Each send SHALL re-read the file's version so the newest copy is sent.

#### Scenario: Second spelling
- **WHEN** a collection holds two files whose names are the same after NFC normalisation
- **THEN** the second is never sent and is counted under refused `second_spelling`

### Requirement: Push summary
Push SHALL print a per-collection summary of counts with no file names: selected, bytes, sent, already sent, taken over, refused by reason, over cap, unreadable, folders skipped, not reached, frontmatter issues by result, stored unredacted, redactions this run by rule, and paths in progress no longer selected.

#### Scenario: Frontmatter issue
- **WHEN** a stored document's 202 response reports a frontmatter result other than `read`
- **THEN** the summary counts it by that result and the report names it as `frontmatter`, and it does not fail the exit

### Requirement: Push private report
Push SHALL write the files it could not store, with statuses `refused`, `over_cap`, `unreadable`, `not_reached`, `frontmatter`, `blank` and `taken_over_local_changes_not_sent`, only to an owner-only report `<config>/memoria/migrate-state/<hash>-report.json`, and print its path.

#### Scenario: Unreadable file in the report
- **WHEN** a push cannot read one selected file
- **THEN** the file is named with status `unreadable` only in `<hash>-report.json`, the summary names no file, and the report's path is printed

### Requirement: Push exit code
Push SHALL exit 1 if the counts do not add up to the selection, if any document was refused or not reached, if any was over the cap without `--accept-over-cap`, or if anything could not be read without `--accept-skips`. `--accept-over-cap` SHALL not excuse a refusal.

#### Scenario: Over cap acknowledged
- **WHEN** one document is refused with 413 and the rest are stored, and `--accept-over-cap` is given
- **THEN** push exits 0, and the summary still counts one over the cap

#### Scenario: Refusal not excused
- **WHEN** one document is refused with 400 and `--accept-over-cap` is given
- **THEN** push exits 1 and names the report path

### Requirement: Verify compares the server with local files
`memoria migrate verify` SHALL change nothing, need a key, and per collection SHALL: compare the selected file count with the server's document count for the target; check each path's ingest status and version; fetch a sample of confirmed documents (`--sample`, default 20, at least 1) chosen by `--seed` (random and printed when not given) and compare each with its local text; and, with `--queries <file>`, compare local QMD's top 10 with the server's top 10.

#### Scenario: Clean verify
- **WHEN** every path is `complete` at the local version, the counts agree and every sampled document matches apart from redaction
- **THEN** verify exits 0 and prints the sample seed

#### Scenario: Version differs
- **WHEN** a path is `complete` on the server at a version other than the local file's time
- **THEN** it is counted as at another version and verify exits 1

#### Scenario: Count check off after takeover
- **WHEN** any path in a collection is taken over or held by its session
- **THEN** the count comparison is not made for that collection

### Requirement: Verify text comparison
Verify SHALL count a document as the same apart from redaction when every line matches outside `[REDACTED:...]` marks, where a mark may stand for a key block or for lines with no spaces, and quotes are ignored. A document that lines up only when each mark may also stand for one line with spaces (plus any lines without) SHALL be counted as could not compare, named in the report, and not fail.

#### Scenario: Redacted line without spaces
- **WHEN** a sampled document's server text has a `[REDACTED:...]` mark where the local file has a line with no spaces, and every other line matches
- **THEN** the document counts as the same apart from redaction

### Requirement: Verify sessions and search overlap
Verify SHALL count a document whose Codex session the server holds complete as held by session. Search overlap SHALL be reported as a mean and lowest share and never fail.

#### Scenario: Low overlap
- **WHEN** local QMD's top 10 and the server's top 10 share few results for the given queries
- **THEN** verify reports the mean and lowest overlap share, and the low overlap does not make it exit 1

### Requirement: Verify search options and report
Verify SHALL take local results from `qmd search` unless `--local-mode query` is given, and `--no-rerank` SHALL search the server without reranking. Problem files and queries SHALL be named only in an owner-only `<hash>-verify.json` report.

#### Scenario: Invalid options
- **WHEN** a user passes `--sample 0`, `--local-mode hybrid`, or a queries file with a control character other than tab
- **THEN** verify exits 2

### Requirement: Verify exit code
Verify SHALL exit 1 when the sum of these is above zero: paths at another version, paths not held, second spellings, local files unreadable, paths not checked, folders skipped, sampled documents that differ or could not be fetched, failed queries (local QMD failing or the server search failing), plus one when the counts differ with no takeover. Low overlap, queries with no local results and documents that could not be compared SHALL not count.

#### Scenario: Local QMD fails
- **WHEN** the local `qmd` command fails for a query
- **THEN** that query counts as failed and verify exits 1

### Requirement: Verify notes a catching-up index
When sampled documents could not be fetched, or the server holds fewer documents than expected, the verify output SHALL say the index may still be catching up.

#### Scenario: Just pushed
- **WHEN** verify runs straight after a push and the server reports 0 documents
- **THEN** verify exits 1 and notes that the index may still be catching up

### Requirement: Rerender over-cap Codex exports
`memoria migrate rerender` SHALL require `--codex-sessions` (repeatable) and a positive `--max-session-bytes` (default 268435456), or exit 2. It SHALL pick each selected document larger than 2 MiB, and with `--apply` also each the last push to the same server reported as over the cap. It SHALL warn when a `sessions` folder is given without the `archived_sessions` folder beside it. Without `--apply` it SHALL send nothing and need no key.

#### Scenario: Codex folder not given
- **WHEN** a user runs `memoria migrate rerender` without `--codex-sessions`
- **THEN** the command exits 2

### Requirement: Rerender finds the session transcript
For each picked document, rerender SHALL read the frontmatter `session_id` and use the one transcript whose file name contains that id and whose first `session_meta` names that session.

#### Scenario: No transcript
- **WHEN** an over-cap export names a session with no matching transcript in the given folders
- **THEN** it is counted as `no_transcript`, named in the report, and rerender exits 1 saying the export is the only copy

#### Scenario: Two transcripts
- **WHEN** two transcripts name the same session
- **THEN** neither is sent and the document counts as `several_transcripts`

### Requirement: Rerender sends the session
Rerender SHALL send the transcript decompressed as `application/x-ndjson` to the session ingest route with `format=codex`, the session id, and `updated` set to the later of the transcript's file time and the newest file time among that session's exports. Before sending, it SHALL skip a session the server already holds `complete` at that version or later. It SHALL never send `allowShrink`, and SHALL wait out 409 `ingest_in_progress` for up to 6 minutes.

#### Scenario: Already held
- **WHEN** the server reports the session `complete` at a version not before the computed `updated`
- **THEN** nothing is sent and the document counts as already sent

### Requirement: Rerender loss checks
Rerender SHALL not send a transcript when doing so could lose messages held only in the export. A transcript (or subagent thread) whose size, decompressed, is over `--max-session-bytes` SHALL not be sent and SHALL count as `transcript_too_large`. A transcript with fewer messages than its exports reach (`message_start` plus `message_count`, or `message_end` plus one) SHALL count as `transcript_shorter`.

#### Scenario: Transcript too large
- **WHEN** a transcript decompresses to more than 256 MiB and no `--max-session-bytes` is given
- **THEN** it is not sent, it counts as too large, and the output tells the user to pass `--max-session-bytes` if the server's limit is higher

#### Scenario: Shorter transcript
- **WHEN** a transcript holds 40 messages and its export says `message_start: 0` and `message_count: 50`
- **THEN** it is not sent, and the report records "10 messages"

### Requirement: Exports that do not count their messages
Rerender SHALL send the session for an export that does not count its messages only if its body is exactly the first messages of the session's threads as the Codex exporter renders them, in which case each thread with messages is sent under its own id. Otherwise it SHALL count as `export_uncounted`, unless `--accept-uncounted` is given, when it SHALL be sent and named in the report as `accepted_uncounted`.

#### Scenario: Uncounted export that does not match
- **WHEN** an export has no message counts, its body is not the first messages of the session's threads as the Codex exporter renders them, and `--accept-uncounted` is not given
- **THEN** its transcript is not sent and the document counts as `export_uncounted`

### Requirement: Rerender exit code and report
Rerender SHALL exit 1 unless every over-cap document is now held through its session, or counted as would-send in a dry run, and SHALL write the problems only to an owner-only `<hash>-rerender.json` report.

#### Scenario: Partial session
- **WHEN** the session route answers 207, or 202 without `complete` true
- **THEN** the document counts as partial and rerender exits 1

### Requirement: Cutover swaps client config
`memoria migrate cutover` SHALL look for a `qmd` server in `~/.mcp.json`, Claude Code's `.claude.json` (under `CLAUDE_CONFIG_DIR` when set, otherwise the home folder) and Codex's `config.toml` (under `CODEX_HOME`, default `~/.codex`). In each file that defines `qmd` it SHALL remove that entry and add a `memoria` entry running `memoria mcp` (JSON: `{"type":"stdio","command":"memoria","args":["mcp"]}`; TOML: `[mcp_servers.memoria]`), unless `memoria` is already there.

#### Scenario: Dry by default
- **WHEN** a user runs `memoria migrate cutover --skill skills/memoria/SKILL.md`
- **THEN** it prints each file and its changes, prints "Nothing was changed. Pass --apply to make this change.", writes nothing, and exits 0

#### Scenario: qmd nowhere
- **WHEN** none of the three configs defines `qmd` or `memoria`
- **THEN** cutover lists where it looked, changes nothing, and exits 1

#### Scenario: Already cut over
- **WHEN** every config that had `qmd` now has only `memoria`
- **THEN** cutover prints "Nothing to change." and exits 0

### Requirement: Cutover scope and summaries
Cutover SHALL change only user-level entries and SHALL say how many projects name `qmd` in their own settings. It SHALL add no hook, and SHALL show any `SessionEnd` hook command by program and script name only. Summaries SHALL never show an entry's arguments, env or URL beyond its host.

#### Scenario: Entry with secrets
- **WHEN** the `qmd` entry being replaced has arguments, env values and a URL with a path
- **THEN** the cutover summary shows none of the arguments or env values and shows the URL only by its host

### Requirement: Cutover permission rules
In Claude Code's `settings.json` and `settings.local.json`, cutover SHALL add `mcp__memoria__*`-style allow rules mapped from existing qmd rules (`mcp__qmd` to `mcp__memoria`, `mcp__qmd__*` to `mcp__memoria__*`, `mcp__qmd__query` to `mcp__memoria__search`, `mcp__qmd__get` to `mcp__memoria__get_document`, `mcp__qmd__multi_get` to `mcp__memoria__get_documents`, `mcp__qmd__status` to `mcp__memoria__status`), and leave the qmd rules in place.

#### Scenario: Query rule mapped
- **WHEN** `settings.json` allows `mcp__qmd__query`
- **THEN** cutover adds an allow rule `mcp__memoria__search` and keeps `mcp__qmd__query`

### Requirement: Cutover enables the server and installs the skill
Cutover SHALL add `memoria` to `enabledMcpjsonServers` where `qmd` is listed. With `--skill <path>` it SHALL install that file as `memoria/SKILL.md` in each skills folder of a client that is present (`<claude>/skills`, `<codex>/skills`, `~/.agents/skills`).

#### Scenario: Enabled server list
- **WHEN** a Claude Code settings file lists `qmd` in `enabledMcpjsonServers`
- **THEN** cutover adds `memoria` to that list

### Requirement: Cutover safety and backups
Cutover SHALL refuse, with exit 1 and no change, a config that is not a single JSON object or valid TOML, a `mcpServers`, `mcp_servers`, `permissions` or `enabledMcpjsonServers` of the wrong type, a TOML file whose edit would change anything beyond the `qmd` and `memoria` servers, and any file to change that is read-only or is a link or under a link below the home folder. A skills folder or settings file reached through a link SHALL be skipped with a note.

#### Scenario: Read-only config
- **WHEN** `~/.claude.json` defines `qmd` and is read-only
- **THEN** cutover exits 1 saying it is read-only and nothing was changed

### Requirement: Cutover confirmation
With `--apply`, cutover SHALL ask "Make this change? Type yes to go ahead:" on a terminal, SHALL exit 2 when there is no terminal and `--yes` is not given, and SHALL exit 1 when the answer is not `yes`. It SHALL stop with exit 1 if a file changed after it was shown.

#### Scenario: No terminal
- **WHEN** cutover runs with `--apply` from a script with no terminal and no `--yes`
- **THEN** it exits 2 and tells the user to pass `--yes`

### Requirement: Cutover backups and writes
Cutover SHALL save a manifest and an owner-only backup of each existing file under `<config>/memoria/migrate-cutover/<n>/` before writing anything, keep the first backup across repeated cutovers, and replace each file atomically, keeping its mode. JSON files SHALL be rewritten with two-space indentation, keeping key order and values.

#### Scenario: Repeat run
- **WHEN** cutover is applied twice
- **THEN** the second run changes only what is left, and the backup taken by the first run is kept

### Requirement: Rollback undoes the last cutover
`memoria migrate rollback` SHALL act on the newest cutover manifest that is not rolled back. For each recorded file it SHALL: do nothing when the file already equals its backup; restore the backup whole when the file is exactly what the cutover wrote; remove a file the cutover created; and otherwise reverse only the cutover's own change (remove the added `memoria` entry, rules or `enabledMcpjsonServers` item, and put back the original `qmd` entry) while keeping other edits.

#### Scenario: Client edited the file since
- **WHEN** a client added a key to `~/.claude.json` after the cutover
- **THEN** rollback restores the `qmd` entry and removes `memoria` while keeping the new key, and says it reverses only the cutover's change

### Requirement: Rollback and files edited since the cutover
A file where rollback cannot reverse the cutover's change, such as an edited skill or an unreadable config, SHALL count as edited since the cutover, and `--apply` SHALL then exit 1 with nothing changed unless `--overwrite-edits` is given. Without `--apply` rollback SHALL only show the steps.

#### Scenario: Edited skill
- **WHEN** the installed skill was changed after the cutover and `--apply` is given without `--overwrite-edits`
- **THEN** rollback exits 1 saying one file was edited since the cutover, and nothing is changed

### Requirement: Applying a rollback
With `--apply`, rollback SHALL confirm as cutover does, stop if a file changed after it was shown, remove folders the cutover created only when empty, and mark the manifest rolled back so it is never reused. When no manifest is left to roll back it SHALL print "Nothing to roll back." and exit 0. It SHALL change nothing on the server or in local QMD.

#### Scenario: Second rollback
- **WHEN** rollback is applied and then run again
- **THEN** the second run prints "Nothing to roll back." and exits 0
