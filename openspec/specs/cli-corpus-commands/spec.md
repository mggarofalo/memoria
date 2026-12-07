# cli-corpus-commands Specification

## Purpose

This capability covers the `memoria` CLI commands that read the corpus: `query`, `grep`, `get`, `multi-get`, `collections` and `status`. It describes their arguments and flags, the requests they send, their default output formats and what they print, and their command-specific exit codes. The code is `cli/cmd/query.go`, `cli/cmd/grep.go`, `cli/cmd/documents.go` and the renderers in `cli/internal/output`. Shared behaviour (key and URL resolution, the `--format` rules, sanitizing, general exit codes) is in `cli-foundation`; the server side of these routes is in the API's own specs.

## Requirements

### Requirement: Query sends only what the user set
`memoria query <text>...` SHALL join its arguments with single spaces and send them as `query` to `GET /v1/search`. It SHALL send `collection`, `project`, `branch` and `tag` (each repeatable), `intent`, `since` and `until` only when given; `limit`, `candidateLimit` and `minScore` only when their flags were set, even to zero. A query with no text SHALL exit 2 with "query needs search text".

#### Scenario: Flags omitted
- **WHEN** a user runs `memoria query retries`
- **THEN** the request carries only `query=retries`

#### Scenario: Zero is still sent
- **WHEN** a user runs `memoria query x --limit 0 --min-score 0`
- **THEN** the request carries `limit=0` and `minScore=0`

### Requirement: Query rerank and expand flags
`query` SHALL send `rerank=false` only with `--no-rerank`, and `expand` only when `--expand` was given, so `--expand=false` can overrule a server that expands.

#### Scenario: Expand turned off
- **WHEN** a user runs `memoria query x --expand=false`
- **THEN** the request carries `expand=false`

### Requirement: Query output
`query` SHALL default to a table with the columns `SCORE` (two decimals), `DOCID`, `FILE`, `LINE` and `TITLE`. Markdown SHALL show each hit as `## <n>. <title>`, then the `file:line` location, score and docid in code spans, then the snippet in a code fence.

#### Scenario: Score rounding
- **WHEN** a hit has score 0.8765
- **THEN** the table's `SCORE` column shows `0.88`

### Requirement: Query degraded and filtered notices
When a search response is `degraded`, table and markdown output SHALL start with "Degraded search: results are valid but may rank worse." followed by "Missing: <reasons>." when the server gives reasons. When the server reports `query.filtered` and returned fewer results than `query.limit`, the CLI SHALL say on stderr that filters ran after retrieval over `<fetched>` candidates and more matches may exist.

#### Scenario: Degraded search
- **WHEN** the response has `"degraded": true` and `"degradedReasons": ["reranker"]`
- **THEN** the table starts with the degraded notice ending "Missing: reranker."

#### Scenario: Short filtered result
- **WHEN** the response has `query.filtered: true`, `query.limit: 10`, `query.fetched: 40` and three results
- **THEN** stderr says filters ran after retrieval over 40 candidates

#### Scenario: JSON keeps the degraded state as is
- **WHEN** a degraded search is run with `--format json`
- **THEN** stdout is the response body and has no added notice

### Requirement: Grep request
`memoria grep <pattern>` SHALL take exactly one pattern and send `POST /v1/grep` with `pattern`. It SHALL send `fixed`, `ignoreCase`, `word` and `filesOnly` only when `-F`/`--fixed-strings`, `-i`/`--ignore-case`, `-w`/`--word-regexp` or `-l`/`--files-with-matches` were given, `context` only for `-C`/`--context`, `maxMatches` for `--max`, and `maxPerDocument` for `--max-per-document`. Zero or several positional arguments SHALL exit 2 with "grep takes exactly one pattern".

#### Scenario: Unset flags are left out
- **WHEN** a user runs `memoria grep ECONNRESET`
- **THEN** the body is `{"pattern":"ECONNRESET"}`

#### Scenario: Two words unquoted
- **WHEN** a user runs `memoria grep retry budget`
- **THEN** the command exits 2 and sends nothing

### Requirement: Grep scope filters
`grep` SHALL send repeated `--collection` values in `collections` and repeated `--glob` values in `paths`. `--project`, `--branch`, `--tag`, `--since` and `--until` SHALL go in a `filters` object, sent only when one of them is set.

#### Scenario: Collection and project
- **WHEN** a user runs `memoria grep x --collection notes --project memoria`
- **THEN** the body carries `"collections":["notes"]` and `"filters":{"project":["memoria"]}`

### Requirement: Grep output
`grep` SHALL default to text lines in ripgrep's form: `file:line: text` for a match, `file-line- text` for a context line, and `--` between groups that do not touch, or between files, when any match has context. A context line two matches share SHALL be printed once. A match whose document changed since indexing SHALL read `file:line: [stale] text`. With `-l`, each matching file SHALL be printed once.

#### Scenario: Context groups
- **WHEN** two matches in `a.md` at lines 10 and 20 each come with one line of context
- **THEN** the output has lines `a.md-9- `, `a.md:10: `, `a.md-11- `, then `--`, then the lines for 20

### Requirement: Grep line safety and markdown
In `grep` output, match text and paths SHALL keep their spaces and tabs, and anything that would start a new line SHALL become a space. Markdown SHALL show each match's `file:line` in a code span, marked "(changed since indexed)" when stale, with its numbered lines in a code fence.

#### Scenario: Line break inside a match
- **WHEN** a match's text holds a carriage return or line feed
- **THEN** it is printed on one line with a space in its place

### Requirement: Grep notices and exit codes
After the output, `grep` SHALL report on stderr how many matches are stale and how many documents were too large to search, when either is above zero. When the result is truncated it SHALL say why: the match limit (suggesting `--max`), the server's time limit, the response size limit, or a generic early stop for an unknown reason.

#### Scenario: Stopped at the limit
- **WHEN** the response is truncated with reason `max_matches`
- **THEN** stderr says it stopped at the match limit and suggests raising `--max`, and the command exits 0

### Requirement: Grep exit codes
With no matches `grep` SHALL exit 4 with "no matches", or "no matches before the server's time limit; narrow the search" when the reason is `timeout`. This SHALL apply in every format. A `501` from a server without ripgrep SHALL exit 1, and a refused pattern (`400`) SHALL exit 2.

#### Scenario: No match
- **WHEN** the response has no matches
- **THEN** the command exits 4 with "no matches"

#### Scenario: Server without ripgrep
- **WHEN** the server answers `501`
- **THEN** the command exits 1

### Requirement: Get one document
`memoria get <ref>` SHALL take exactly one reference (a path, a `qmd://` URI or a docid) and send `GET /v1/docs/<ref>`. It SHALL send `fromLine` and `maxLines` only when set, `lineNumbers=true` with `--line-numbers`, and `body=false` with `--no-body`. A `404` SHALL exit 4.

#### Scenario: A slice of a document
- **WHEN** a user runs `memoria get claude-sessions/2026-05-01.md --from-line 40 --max-lines 20`
- **THEN** the request carries `fromLine=40` and `maxLines=20` and stdout is the returned text

#### Scenario: Wrong argument count
- **WHEN** a user runs `memoria get` with no reference
- **THEN** the command exits 2 with "get takes exactly one document reference"

### Requirement: Get output
`get` SHALL default to markdown, which prints the sanitized body ending in a newline, or, without a body, `# <title>` and a line with the file, byte count and modification time. Table output SHALL show `DOCID`, `FILE`, `BYTES`, `MODIFIED` and `TITLE`.

#### Scenario: No body
- **WHEN** a user runs `memoria get <ref> --no-body`
- **THEN** stdout is `# <title>` followed by a line with the file, byte count and modification time

### Requirement: Multi-get
`memoria multi-get [ref]...` SHALL send `POST /v1/docs:multiGet` with the references as `ids` and `--pattern` as `pattern`. It SHALL send `maxBytes` and `maxLines` only when set, `lineNumbers: true` with `--line-numbers`, and `includeBody: false` with `--no-body`; every member not set is sent as `null`. With neither references nor `--pattern` it SHALL exit 2 before contacting the server.

#### Scenario: Nothing to fetch
- **WHEN** a user runs `memoria multi-get` with no arguments
- **THEN** the command exits 2 with "multi-get needs document references, --pattern, or both" and sends nothing

#### Scenario: Glob
- **WHEN** a user runs `memoria multi-get --pattern 'claude-sessions/2026-05*.md'`
- **THEN** the body carries that `pattern` and `"ids": null`

### Requirement: Multi-get output
`multi-get` SHALL default to markdown, one `## <file>` heading per document followed by its body in a code fence; table output SHALL use the document table.

#### Scenario: Two documents in markdown
- **WHEN** the response holds two documents
- **THEN** stdout has a `## <file>` heading for each, each followed by that document's body in a code fence

### Requirement: Multi-get partial results
`multi-get` SHALL write whatever documents were returned first. It SHALL then warn on stderr for each skipped document with its file and reason, and print each error. It SHALL exit 4 when any reference failed, when every match was skipped (pointing to `--max-bytes`), or when nothing matched.

#### Scenario: One reference fails
- **WHEN** two references are asked for and the response has one document and one error
- **THEN** stdout has the found document, stderr has the error, and the command exits 4

#### Scenario: Everything skipped
- **WHEN** the response has no documents and two skipped entries
- **THEN** the command exits 4 with "nothing was returned: every match was skipped; see --max-bytes"

### Requirement: Collections
`memoria collections` SHALL take no arguments and send `GET /v1/collections`. The default table SHALL show `NAME`, `DOCUMENTS`, `DEFAULT`, `MODIFIED` and `CONTEXT`. Markdown SHALL list `- **<name>**: <n> documents`.

#### Scenario: Collections table
- **WHEN** the server lists `claude-sessions` with 120 documents
- **THEN** the table has a row for `claude-sessions` with 120 in the `DOCUMENTS` column

#### Scenario: Stray argument
- **WHEN** a user runs `memoria collections extra`
- **THEN** the command exits 2 without repeating `extra`

### Requirement: Status
`memoria status` SHALL take no arguments and send `GET /v1/status`. The default table SHALL start with `documents: <n>`, `needs embedding: <n>` and `vector index: <true|false>`, then a table of `COLLECTION`, `DOCUMENTS` and `UPDATED`. When the server leaves out the embedding count, the CLI SHALL print `unknown` for it. Markdown SHALL show the same figures as a bullet list.

#### Scenario: Missing embedding count
- **WHEN** the status response has no `needsEmbedding` field
- **THEN** the output reads `needs embedding: unknown`
