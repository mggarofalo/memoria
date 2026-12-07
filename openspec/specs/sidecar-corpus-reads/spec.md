# sidecar-corpus-reads Specification

## Purpose

This capability covers how the memoria-qmd sidecar reads the corpus for `Memoria.Api`: hybrid search with frontmatter filters, reading one document with a line range, reading several documents by glob or reference within a byte budget, and listing collections. The code is the search, document and collection routes in `sidecar/src/routes.ts`, with `search-gate.ts`, `metadata.ts`, `multi-get.ts`, `line-range.ts` and the read methods of `store.ts`. Grep is in `sidecar-grep`. Writes, deletes and `GET /collections/{name}/empty` are in `sidecar-document-jobs`. How model calls behave in remote mode, including the degraded reasons a search reports, is in `sidecar-remote-inference`. Auth and the error shape are in `sidecar-service`.

## Requirements

### Requirement: A search takes exactly one of a query or typed sub-queries
`POST /search` SHALL take either `query`, a plain-text string of 1 to 4000 characters, or `searches`, a list of 1 to 10 objects with `type` of `lex`, `vec` or `hyde` and a `query` of 1 to 4000 characters, and never both. A body with both, or with neither, or with a `query` that is only whitespace and no `searches`, SHALL get 400 `validation` with message ``Provide exactly one of `query` or `searches` ``.

#### Scenario: Both forms given
- **WHEN** the body has `query: "auth"` and `searches: [{ "type": "lex", "query": "auth" }]`
- **THEN** the response is 400 `validation`

### Requirement: A search needs a letter or number and a valid syntax
A plain query or a `lex` sub-query with no letter or digit in any script SHALL get 400 `validation` with message `A search needs at least one letter or number`; `vec` and `hyde` sub-queries SHALL not be checked this way. A query the search engine itself rejects for its syntax SHALL get 400 `validation` with a fixed message, never 500.

#### Scenario: Only quotes
- **WHEN** the body is `{ "query": "\"\"\"" }` or `{ "searches": [{ "type": "lex", "query": "!!!" }] }`
- **THEN** the response is 400 `validation`

#### Scenario: Non-Latin text and vector punctuation
- **WHEN** one search has a `lex` sub-query `"日本語"` and another has a `vec` sub-query `???`
- **THEN** both are accepted

### Requirement: Search options have bounded defaults
`POST /search` SHALL accept `limit` from 1 to `MEMORIA_QMD_SEARCH_MAX_LIMIT` (default setting 100, at most 1000) with default 10, `minScore` from 0 to 1 with default 0, `candidateLimit` from 1 to 1000 passed to the reranker, `rerank` with default true, `intent` up to 4000 characters to steer reranking and snippets, and `expand` with default true. Unknown fields SHALL be refused with 400 `validation`.

#### Scenario: Limit above the cap
- **WHEN** `limit` is 101 with the default cap
- **THEN** the response is 400 `validation`

### Requirement: An unexpanded search skips the expansion model
`expand: false` with a plain `query` SHALL run QMD's hybrid search on the query itself, lexically and by vector, with no call to the expansion model; with `searches` it SHALL be ignored.

#### Scenario: Unexpanded query
- **WHEN** the body is `{ "query": "api key auth", "expand": false }`
- **THEN** no expansion is requested and the search does not report `no_expansion`

### Requirement: Collections are resolved against the index
`collections` on `POST /search` SHALL hold at most 50 non-empty names. Any name the index does not hold SHALL get 400 `unknown_collection` with message `Unknown collection(s): <names>`. Duplicates SHALL be removed. When `collections` is missing or empty, the search SHALL cover QMD's default-included collections, or every collection when none is marked default. The response's `query.collections` SHALL list the collections actually searched.

#### Scenario: Unknown collection
- **WHEN** a search names `collections: ["nope"]`
- **THEN** the response is 400 `unknown_collection` naming `nope`

#### Scenario: No collections given
- **WHEN** a search omits `collections` and the index marks `notes` and `sessions` as included by default
- **THEN** both are searched and listed in `query.collections`

### Requirement: Frontmatter filters have a fixed shape
`filters` SHALL accept `project` and `branch` (a string or a list of up to 50 strings, any-of), `since` and `until` (a date `YYYY-MM-DD` or an ISO timestamp), and `tags` (up to 50, all required), with no other keys. Matching SHALL ignore case. A `since` or `until` that does not parse SHALL get 400 `validation` with a message that does not echo the value.

#### Scenario: Bad date bound
- **WHEN** `filters.since` is `not-a-date-SECRET`
- **THEN** the response is 400 `validation` and the body does not contain `SECRET`

### Requirement: Filters read metadata from YAML frontmatter
The sidecar SHALL read metadata from each document's YAML frontmatter within its first 8192 characters: `project`, `git_branch` (or `branch`), `date`, `start_time`, `end_time`, `tags`, `session_id` and `source`. A document's instant SHALL be its `start_time`, else its `date` at UTC midnight. `since` and `until` SHALL be inclusive, and a bare `until` date SHALL cover the whole day. A document without frontmatter, or without the field a filter needs, SHALL fail every active filter.

#### Scenario: Document without frontmatter
- **WHEN** a hit has no frontmatter and `filters.tags` is `["x"]`
- **THEN** that hit is left out

#### Scenario: Whole-day upper bound
- **WHEN** `until` is `2026-02-11` and a document's `start_time` is `2026-02-11T23:30:00Z`
- **THEN** the document passes the bound

### Requirement: Frontmatter filters apply after retrieval
With a filter active, the sidecar SHALL fetch `limit` times `MEMORIA_QMD_FILTER_OVERFETCH` (default 4) candidates, at most `MEMORIA_QMD_FILTER_MAX_FETCH` (default 200), drop those that fail, and return up to `limit`, so a filtered result may be shorter than `limit`.

#### Scenario: Project filter
- **WHEN** a search with `limit: 10` has `filters: { "project": "receipts" }` and frontmatter says `project: Receipts`
- **THEN** that document can match, 40 candidates are fetched, and `query.filtered` is true with `query.fetched` giving how many came back

### Requirement: Search results carry location, snippet and metadata
A search SHALL answer 200 with `results`, `total` (the number of results), `tookMs`, `degraded`, `degradedReasons` and `query` (`collections`, `rerank`, `filtered`, `fetched`, `limit`). Each result SHALL have `docid`, `file` (`collection/path`), `collection`, `path`, `title`, `score` rounded to 4 decimal places, `context`, `line` (the 1-based line of the best-matching chunk), a `snippet` of up to 300 characters chosen with the primary query and `intent`, and `metadata` (or null).

#### Scenario: A hit in a session transcript
- **WHEN** a search matches `claude-sessions/2026-02-11_2e39c784.md` at line 42
- **THEN** the result has `file` `claude-sessions/2026-02-11_2e39c784.md`, `collection` `claude-sessions`, `path` `2026-02-11_2e39c784.md` and `line` 42

### Requirement: The primary query is chosen and missing vectors are reported
The primary query SHALL be the plain query, else the first `lex` sub-query, else the first `vec`, else the first sub-query. When vector search was requested and the index holds no vectors, in either LLM mode, `degradedReasons` SHALL include `no_vectors`.

#### Scenario: An index with no vectors
- **WHEN** a plain-query search runs against an index with no embeddings
- **THEN** the response has `degraded: true` and `degradedReasons` containing `no_vectors`

#### Scenario: Lexical-only sub-queries
- **WHEN** a search has only `lex` sub-queries against an index with no embeddings
- **THEN** `no_vectors` is not reported

### Requirement: Searches pass through a bounded gate
At most `MEMORIA_QMD_SEARCH_CONCURRENCY` searches (default 4, 1 to 256) SHALL run at once, and at most `MEMORIA_QMD_SEARCH_QUEUE` (default 16) SHALL wait, in arrival order. A search that finds the queue full, or waits longer than `MEMORIA_QMD_SEARCH_MAX_WAIT_MS` (default 10000), SHALL get 503 `search_busy` with `Retry-After: 2`. A finishing or failing search SHALL hand its slot to the next in line. The gate SHALL not hold up other routes, and grep SHALL have a gate of its own.

#### Scenario: Queue full
- **WHEN** 4 searches are running and 16 are waiting, and another arrives
- **THEN** it gets 503 `search_busy` with `Retry-After: 2` at once, and `GET /health` still answers

#### Scenario: Waited too long
- **WHEN** a waiting search is not admitted within 10 seconds
- **THEN** it gets 503 `search_busy`

### Requirement: One document is read by path, URI or docid with an optional line range
`GET /docs/{reference}` SHALL resolve a reference given as a display path (`collection/path.md`), a `qmd://` URI, or a docid (`abc123` or `#abc123`, URL-encoded as `%23abc123`), up to 1024 characters. A suffix `:N` SHALL start the body at line N and `:N:M` SHALL return M lines from line N, where N and M have at most 9 digits; a longer run of digits SHALL be read as part of the name.

#### Scenario: Read around a search hit
- **WHEN** a client calls `GET /docs/claude-sessions/a.md:100:40`
- **THEN** the body holds 40 lines starting at line 100, and `fromLine` is 100 and `maxLines` 40

#### Scenario: Suffix of 400 digits
- **WHEN** the reference is `x.md:` followed by 400 nines
- **THEN** the whole string is looked up as a name and the response is 404, not 500

### Requirement: Query parameters control lines, numbering and the body
Query parameters `fromLine` and `maxLines` (1 to 999999999) on `GET /docs/{reference}` SHALL take precedence over the suffix. `lineNumbers=true` SHALL prefix each body line with `N: `, and `body=false` SHALL return metadata with `body: null`.

#### Scenario: Query parameters win
- **WHEN** a client calls `GET /docs/notes/a.md:100?fromLine=5`
- **THEN** the body starts at line 5

### Requirement: A read returns a document and refuses bad references
The response to `GET /docs/{reference}` SHALL be a document: `docid`, `file`, `collection`, `path`, `title`, `context`, `modifiedAt`, `bodyLength`, `fromLine`, `maxLines`, `body` and `metadata`. An empty reference, a reference over 1024 characters, and a line number too large to represent SHALL each get 400 `validation`.

#### Scenario: Reference too long
- **WHEN** a client calls `GET /docs/` with a reference of 1025 characters
- **THEN** the response is 400 `validation`

### Requirement: Scoped lookups never scan outside the allowlist
On `GET /docs/{reference}`, `collections` (up to 50 names) SHALL restrict resolution to those collections, and `similarFiles` (default true) SHALL control QMD's scan of every path on a miss. Only when `collections` is absent and `similarFiles` is true SHALL the caller's text reach QMD's own lookup. Otherwise a miss SHALL be 404 `not_found` with message `Document not found: <reference>` and `details.similarFiles` empty, with no scan and no read.

#### Scenario: Document outside the allowlist
- **WHEN** `GET /docs/private/a.md?collections=public&similarFiles=false` is called and `private/a.md` exists
- **THEN** the response is 404 `not_found` with empty `similarFiles`, and QMD is never asked about the reference

### Requirement: Scoped lookups resolve references in a fixed order
When `collections` is given or `similarFiles` is false, the sidecar SHALL resolve the reference itself among the active documents of the allowed collections, by docid prefix, then `qmd://` URI, then `collection/path`, then bare path, then a path ending in `/<reference>`, ignoring case but preferring an exact spelling, and SHALL pass QMD only the exact URI it found.

#### Scenario: Docid inside the allowlist
- **WHEN** a docid prefix matches a document in `public`, and `collections=public`
- **THEN** that document is returned

### Requirement: Unscoped misses carry QMD's suggestions
A miss in QMD's own lookup SHALL be 404 `not_found` with QMD's suggestions in `details.similarFiles`, and a path QMD excludes by an ignore rule SHALL be 404 `excluded_by_ignore` with `details` naming the collection, path and rule.

#### Scenario: Unscoped miss
- **WHEN** an unscoped request with default `similarFiles` names a path that does not exist
- **THEN** the response is 404 `not_found` and `details.similarFiles` may list close paths

### Requirement: Multi-get takes a pattern, ids or both
`POST /docs:multiGet` SHALL take `pattern` (a glob, references, or a comma-separated mix) and `ids` (1 to 200 paths or docids, none containing a comma), at least one of the two, and otherwise 400 `validation` with message ``Provide `pattern`, `ids`, or both``. A request SHALL hold at most 10 globs and 200 references, each reference at most 1024 characters.

#### Scenario: Neither pattern nor ids
- **WHEN** a multi-get body has neither `pattern` nor `ids`
- **THEN** the response is 400 `validation` with message ``Provide `pattern`, `ids`, or both``

### Requirement: Multi-get refuses globs outside a restricted grammar
Any multi-get selector holding one of `*?{}[]()|!^$\` SHALL be treated as a glob and SHALL be refused with 400 `validation` (`Refused glob: <reason>`) unless it uses only letters, digits, space, `.`, `_`, `-`, `/`, `:`, `*` and `?`, has at most 256 characters, has no `*` next to `?`, uses `**` only as a whole segment and at most twice, and has at most 12 wildcards.

#### Scenario: Extglob refused
- **WHEN** `pattern` is `+(*)Z`
- **THEN** the response is 400 `validation` and the index is not touched

### Requirement: Multi-get selects by restricted glob and references
The sidecar SHALL match globs itself, where `*` and `?` stay within one segment, `**` spans segments, and no wildcard matches a leading dot, against `collection/path`, bare `path` and `qmd://collection/path`. QMD SHALL only ever receive the exact URIs that matched.

#### Scenario: Month of sessions
- **WHEN** `pattern` is `claude-sessions/2026-05*.md`
- **THEN** every active document in that collection whose name starts with `2026-05` and ends in `.md` is selected

#### Scenario: Hidden file
- **WHEN** `pattern` is `notes/*` and `notes/.draft.md` is indexed
- **THEN** `.draft.md` is not selected

### Requirement: Multi-get reports each selector's misses
Each multi-get selector SHALL resolve on its own and the results SHALL merge, one entry per file, keeping the first. A glob that matches nothing SHALL add `No files matched pattern: <glob>` to `errors`, a reference that matches nothing SHALL add `File not found: <reference>`, and a path that matches several documents SHALL add `Ambiguous path <reference>: <uris>`; a docid matching several copies SHALL take any one.

#### Scenario: Mixed hit and miss
- **WHEN** `ids` is `["notes/a.md", "notes/missing.md"]` with `similarFiles: false`
- **THEN** `docs` holds `notes/a.md` and `errors` holds `File not found: notes/missing.md`

### Requirement: Multi-get caps work and honours its allowlist
Globs in one multi-get request SHALL select at most 1000 documents, and past that the response SHALL have `truncated: true`. Without `collections` and with `similarFiles` true, references go to QMD's scanning lookup, and more than 10 of them SHALL get 400 `validation`. `collections` (up to 50) SHALL restrict matching and reading to those collections, and an empty list SHALL select nothing.

#### Scenario: Empty allowlist
- **WHEN** `collections` is `[]`
- **THEN** no document is selected or read

#### Scenario: Too many scanning references
- **WHEN** 11 references are sent with no `collections` and default `similarFiles`
- **THEN** the response is 400 `validation`

### Requirement: Multi-get reads bodies within size limits
`maxBytes` (1 to 1048576, default 65536) SHALL be the largest single document multi-get returns; larger ones SHALL be listed in `skipped` with a reason. `maxTotalBytes` (1 to 256 MiB, default 16 MiB) SHALL be the budget for all bodies in the response. The response SHALL be `{ docs, skipped, errors, truncated }`.

#### Scenario: Over the ceiling
- **WHEN** `maxBytes` is 2000000
- **THEN** the response is 400 `validation`

### Requirement: Multi-get sizes documents before reading them
The sidecar SHALL size documents before reading, read bodies one at a time, and list in `skipped` with reason `Response size budget reached` any document whose length would pass the remaining budget, without reading it. A document whose UTF-8 bytes, once read, pass the budget SHALL also be listed as skipped. A document that disappears between sizing and reading SHALL be left out.

#### Scenario: Budget reached
- **WHEN** three 10 MiB documents are selected with the default budget
- **THEN** one is returned and the other two are in `skipped` with reason `Response size budget reached`, and their bodies are never read

### Requirement: Multi-get can return metadata only or shortened bodies
`includeBody: false` SHALL return metadata only, with `body: null`, and SHALL not spend the budget. `maxLines` SHALL truncate each body to that many lines, and a truncated document SHALL report it in `maxLines`; `lineNumbers` SHALL number lines from 1.

#### Scenario: Metadata only
- **WHEN** a multi-get has `includeBody: false`
- **THEN** each entry in `docs` has `body: null`

### Requirement: Collections are listed with counts and root context
`GET /collections` SHALL list every collection in the index with `name`, `path` (its root on the sidecar host), `pattern`, `documents` (active), `totalDocuments` (including inactive rows), `lastModified`, `includeByDefault`, and `context`, the context text set for the collection's root (path empty, `/` or `.`), or null.

#### Scenario: Collection with a root context
- **WHEN** collection `notes` has context `Personal notes` at path `/`
- **THEN** its entry has `context: "Personal notes"`
