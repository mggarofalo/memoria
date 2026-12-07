# redaction Specification

## Purpose

This capability covers redaction: removing credentials from text before it reaches the index, on by default for every ingest route and off only where an operator says so for a named collection. It says what the rules replace, the markers they leave, how a session's text and finished parts are checked, the time and work budgets, what happens when redaction cannot finish, and the local report tool that runs the rules over a corpus. The code is `src/Memoria.Core/Redaction/` (rules, engine, and the gitleaks rule data in `Gitleaks/`), `src/Memoria.Core/Sessions/SessionRenderer.cs` and `PartGate.cs`, `src/Memoria.Api/Ingest/IngestRedactionPolicy.cs`, `tools/RedactionCheck/` and `scripts/redaction-report.sh`. The ingest routes are `document-ingest`, `session-ingest` and `rendered-ingest`. `memoria migrate report`, the CLI wrapper of the report tool, is `qmd-migration`, and `unredactedCollections` in `GET /v1/status` belongs to the status spec.

## Requirements

### Requirement: Redaction is a precondition of indexing
Every text an ingest route stores SHALL pass the redaction decision before it is sent to the sidecar: a document's envelope and body, a rendered document whole, frontmatter included, and every session part. When redaction is on, the stored text SHALL be the redactor's output. Text that skipped redaction for one collection SHALL be refused by the sidecar client if it is addressed to any other collection.

#### Scenario: Token in a document body
- **WHEN** a document whose body holds a GitHub personal access token is posted to a redacted collection
- **THEN** the sidecar receives the body with the token replaced by `[REDACTED:gitleaks-github-pat]`, and the token appears in no answer or log

### Requirement: No caller can turn redaction off
Whether a collection is redacted SHALL be decided at startup from operator configuration alone. No request parameter, header, envelope field or key attribute SHALL change it.

#### Scenario: Caller tries to switch it off
- **WHEN** a request sends `redaction=Disabled` in the query, `X-Redaction: Disabled` as a header, and `redaction: "Disabled"` in the envelope, with a key labelled `Redaction=Disabled`
- **THEN** the stored text is redacted and the answer says `redaction` `enabled`

### Requirement: Opting a collection out takes an exact setting
Redaction SHALL be off only for a collection whose `Memoria:Ingest:Collections:<name>:Redaction` is exactly `Disabled`, with the value and the collection name compared case-sensitively. Any other value, such as `disabled`, `off`, `false` or ` Disabled `, SHALL leave redaction on, and startup SHALL warn (event 3301) naming the collection. A name spelled in more than one case across configuration sources SHALL stay redacted in every spelling, with a warning (event 3302).

#### Scenario: Wrong case
- **WHEN** the setting is `disabled`
- **THEN** the collection stays redacted and startup warns that the value is not exactly `Disabled`

#### Scenario: Collection name in another case
- **WHEN** `Notes` is set to `Disabled` and a document is posted to `notes`
- **THEN** the document in `notes` is redacted

### Requirement: An unredacted collection says so
Startup SHALL log a warning (event 3300) beginning `REDACTION IS OFF` for each unredacted collection. For such a collection, text SHALL be stored as it came, the answer's `redaction` SHALL be `disabled`, and `redactions` and `refusals` SHALL be empty. Session file names SHALL be the same with redaction on or off. The setting SHALL affect only later ingest and SHALL not change stored documents.

#### Scenario: Exact value
- **WHEN** `Memoria:Ingest:Collections:family-notes:Redaction` is `Disabled` and a document holding a JWT is posted to `family-notes`
- **THEN** the JWT is stored as it came and the answer says `redaction` `disabled`

#### Scenario: Switch turned
- **WHEN** a session stored in a redacted collection is uploaded again after redaction is turned off there
- **THEN** its parts keep the same file names

### Requirement: Memoria's own rules run first
The redactor SHALL apply Memoria's own rules in this order: `private-key`, `jwt`, `memoria-api-key`, `anthropic-oauth-token`, `url-password`, `curl-user-password`, `command-password`, `mysql-password`, `mongo-password`, `secret-flag` and `secret-assignment`. Then it SHALL apply the imported gitleaks rules to whatever Memoria's rules left. All patterns SHALL use a non-backtracking engine.

#### Scenario: Private key block
- **WHEN** a message holds a PEM block that opens with an OpenSSH private-key BEGIN line, then base64 lines, then its END line
- **THEN** the whole block, from BEGIN to END, becomes `[REDACTED:private-key]`

#### Scenario: Key marker named in prose
- **WHEN** a sentence mentions `-----BEGIN RSA PRIVATE KEY-----` with no run of 32 base64 characters after it
- **THEN** the text stays as it is

### Requirement: Formats gitleaks does not know
The redactor SHALL replace a whole Memoria API key, `mem_` followed by 16 lower-case hex digits, `_`, and 64 lower-case hex digits, with no letter, digit or `_` on either side. It SHALL replace an Anthropic OAuth token, `sk-ant-oat01-` followed by 93 base64url characters and `AA`. It SHALL replace JWTs and JWEs.

#### Scenario: Memoria API key
- **WHEN** text holds a Memoria API key in that form
- **THEN** the whole key becomes `[REDACTED:memoria-api-key]`, while `mem_total_bytes` stays

### Requirement: Imported gitleaks rules
The redactor SHALL include the 214 default rules of gitleaks v8.30.1, imported as data and named `gitleaks-<upstream id>`. Eight upstream rules SHALL be left out: `curl-auth-user` and `private-key`, which Memoria's rules cover; `generic-api-key`, whose only judge is entropy; and five that upstream applies only to certain file names. Gitleaks itself SHALL never run during ingest.

#### Scenario: Rule list
- **WHEN** an operator reads `docs/gitleaks-rules.md`, which is generated from the rule data
- **THEN** it names every imported rule, and each of the eight left out with its reason

### Requirement: How a gitleaks rule judges a candidate
A gitleaks rule SHALL fire only when the text holds one of its keywords. It SHALL reject a candidate at or below its entropy threshold, one its allowlists or stopwords cover, or one that is a single character repeated. It SHALL not replace text overlapping a marker another rule wrote.

#### Scenario: Documentation mask
- **WHEN** text holds `ghp_` followed by 36 `x` characters
- **THEN** it stays as it is, as it is at or below the rule's entropy threshold

### Requirement: Assignments are judged by the name
The `secret-assignment` rule SHALL replace a value after a name that holds a credential and an operator: `=`, `:`, `:=`, `=>`, a markdown table's `|`, or a YAML value on the next line, including `Authorization: Bearer x`. A name SHALL hold a credential when a word of it is a password word, ends in `token` or `secret`, is `auth`, `authorization`, `apikey` or `credentials`, or is `key` after a word that names no database or hash key.

#### Scenario: Assignment replaced
- **WHEN** text holds `DB_PASSWORD=hunter2hunter2`
- **THEN** it becomes `DB_PASSWORD=[REDACTED:secret-assignment]`

#### Scenario: Header
- **WHEN** text holds `Authorization: Bearer abc123def456`
- **THEN** `abc123def456` is replaced

### Requirement: Names that describe a secret are not secrets
A name that describes a secret, such as `token_count`, `password_file` or `secret_name`, SHALL not count as holding one. Neither SHALL a bookkeeping token name such as `max_tokens` or `pageToken`, or a database or hash key such as `sort_key`.

#### Scenario: Bookkeeping name kept
- **WHEN** text holds `max_tokens: 4096`
- **THEN** it stays as it is

### Requirement: Values that are not secrets are kept
After a credential's name, the value SHALL be kept when it is under three characters, a stand-in word such as `string`, `required`, `None` or `password`, or a mask such as `xxxx`. It SHALL also be kept when it is a whole reference (`$TOKEN`, `${TOKEN}`, `$(cat file)`, `%TOKEN%`, `{{ token }}`, `<token>`, an environment read, or a call such as `getPassword()`), a relative, home or Windows path, or a URL. A reference with a literal joined to it SHALL be replaced.

#### Scenario: Reference kept
- **WHEN** text holds `export API_TOKEN=$GITHUB_TOKEN`
- **THEN** it stays as it is

#### Scenario: Joined literal
- **WHEN** text holds `API_TOKEN=${PREFIX}abc123`
- **THEN** the value is replaced

### Requirement: Where an unquoted value ends
An unquoted value SHALL end at white space, with three exceptions. A list, a braced value or a `$(...)` SHALL run to its closer on the line. An `Authorization` header's value SHALL run to the end of its line. A value straight after a `;`, as in a connection string, SHALL run to the next `;`.

#### Scenario: Connection string
- **WHEN** text holds `Server=db;Password=two words;Database=app`
- **THEN** `two words` is replaced and `Database=app` stays

### Requirement: Passwords on command lines
The redactor SHALL replace the password in `curl -u user:pass`, `sshpass -p`, `docker login -p`, `redis-cli -a`, `az login -p`, `htpasswd -b`, `ssh-keygen -N` and `-P`, `cmdkey /pass:`, `net use`, `setx` with a secret-like name, `mysql -pX` and the other MySQL and MariaDB clients, and the Mongo tools' `-p`. It SHALL replace the value after flags such as `--password x`, `--api-key x` or `["--token", "x"]`. A port mapping after `-p` SHALL stay.

#### Scenario: MySQL attached password
- **WHEN** text holds `mysql -u app -ps3cretpw appdb`
- **THEN** `s3cretpw` becomes `[REDACTED:mysql-password]`

#### Scenario: Docker port flag
- **WHEN** text holds `docker run -p 8080:80 nginx`
- **THEN** it stays as it is

### Requirement: Command flags count only on their commands
The `curl`, MySQL and Mongo password flags SHALL count only on those commands. The command SHALL stand at the start of a shell segment after any prompt or wrapper, be run through `docker exec`, or be quoted in a sentence with only flags and URLs between it and the flag.

#### Scenario: Unrelated -p
- **WHEN** text holds `after mysql finished I ran tar -pxf backup.tar`
- **THEN** it stays as it is

### Requirement: Passwords in URLs
The redactor SHALL replace the password in a URL's user info for any scheme, and in Go's `user:pass@tcp(host)`, keeping the user name and host.

#### Scenario: Database URL
- **WHEN** text holds `postgres://app:s3cretpw@db:5432/app`
- **THEN** it becomes `postgres://app:[REDACTED:url-password]@db:5432/app`

### Requirement: Redaction markers
Each replaced span SHALL become `[REDACTED:<rule name>]`, keeping no part of the original value. A span crossing a message boundary SHALL leave a marker in each message it covered text of, so the message count does not change.

#### Scenario: Marker names its rule
- **WHEN** a JWT is replaced
- **THEN** the text holds `[REDACTED:jwt]` where the token was

### Requirement: Frontmatter stays parseable
In a document's frontmatter, a `key: value` or `- value` whose value now starts with a marker SHALL be wrapped in single quotes, with inner single quotes doubled, so the block still parses as YAML.

#### Scenario: Value starting with a marker
- **WHEN** a rendered document's frontmatter holds `title: ghp_<36 random characters> rotated`
- **THEN** the stored line is `title: '[REDACTED:gitleaks-github-pat] rotated'`

### Requirement: Redaction is a fixed point
The redactor SHALL repeat a full pass of every rule, followed by frontmatter quoting for whole documents, until a pass changes nothing. Redacting its output again SHALL therefore change nothing. When 6 passes still change the text, redaction SHALL fail as not converged.

#### Scenario: Redacting twice
- **WHEN** text the redactor produced is redacted again
- **THEN** the result is identical and no replacement is counted

### Requirement: Counts name rules, never values
Every ingest answer SHALL report `redactions`, a map from rule name to the number of replacements, holding no matched value. A document answer SHALL list in `refusals` each envelope field a rule changed, as `part` 1 with its `field` and `rule`.

#### Scenario: Token in a document title
- **WHEN** a document's `title` holds a Slack bot token
- **THEN** `redactions` counts it under `gitleaks-slack-bot-token`, and `refusals` holds part 1, field `title` and that rule

### Requirement: Session refusals
A session answer SHALL list in `refusals` each field or message its redaction or final check replaced. Each SHALL give `part`, 0 for something of the whole session, `field`, which is a frontmatter key, `title`, `metadata` or `message:N` with N the message's index in the session, and `rule`. At most 200 SHALL be listed, with the total in `refusalCount`.

#### Scenario: Many refusals
- **WHEN** a session built to force more than 200 refusals is uploaded
- **THEN** it is stored, `refusals` holds 200 entries, and `refusalCount` gives the total

### Requirement: Session text is redacted before it is shaped
For a session, the renderer SHALL redact every metadata string and all message text before deriving the title, `message_sha256`, sizes, part boundaries or paths. Metadata includes the session id, `cwd`, slug, branch, file names and Codex fields. Message text SHALL be redacted as one string, with a boundary between messages that a replacement keeps.

#### Scenario: Token split across the title cut
- **WHEN** a session's first user message starts with a 120-character line holding a token at position 90
- **THEN** the token is replaced before the title is cut, so no head of it survives in the title

### Requirement: Messages redaction cannot finish are replaced
When redacting a session's messages fails because of their text, the renderer SHALL find the failing messages by halving, replace each with `[REDACTED:refused-message]`, report it, and redact again. After 8 rounds every remaining message SHALL be replaced. A metadata value that cannot be redacted SHALL become `[REDACTED:refused-field]`, reported as part 0, field `metadata`. The rest of the session SHALL be stored.

#### Scenario: One hostile message
- **WHEN** one message of a 50-message session makes redaction exhaust its scan budget
- **THEN** that message is stored as `[REDACTED:refused-message]`, `refusals` names `message:<its index>`, and the other 49 are stored redacted

### Requirement: Final check on each session part
After a session part is assembled, the renderer SHALL check it again with every rule and never fall back to raw text. A hit in the frontmatter SHALL replace that whole field with `[REDACTED:refused-field]`, or `["[REDACTED:refused-field]"]` for a list. A hit in the title SHALL replace the title with that marker, and a hit in a message SHALL replace the message with `[REDACTED:refused-message]`. Each SHALL be reported in `refusals`. The check SHALL not run where redaction is off.

#### Scenario: Branch name assembled into a token
- **WHEN** a session's branch tag, once its slashes become dashes, forms a string a rule matches
- **THEN** the `tags` field becomes `["[REDACTED:refused-field]"]`, the refusal names `tags`, and the part is stored

### Requirement: The final check gives up on a part's body, not the session
Once the check has made 64 replacements in a part, a further hit in the title or a message SHALL replace the title and every message at once. So SHALL a check that cannot finish because of the text. When any message or the title was replaced, a Codex part's `message_sha256` SHALL become `[REDACTED:refused-field]`.

#### Scenario: Codex part with a replaced message
- **WHEN** the final check replaces a message in a Codex part
- **THEN** that part's `message_sha256` is `[REDACTED:refused-field]`

### Requirement: Redaction budgets
Each redaction SHALL have a 5-minute budget across all rules and passes, and each regular expression call a 120-second timeout. Each rule SHALL be allowed to reread 1 MiB plus 8 times the text's length while rejecting candidates. Running out of any of these SHALL be a redaction failure.

#### Scenario: Crafted rescans
- **WHEN** a document holds a long run of near-miss candidates that would make one rule reread the text many times
- **THEN** redaction stops with failure `ScanBudgetExhausted` instead of running on

### Requirement: A document redaction cannot finish is refused
A document or rendered document whose redaction times out, exhausts a rescan allowance, does not converge or hits an internal fault SHALL not be stored. It SHALL be answered 422 with title `Redaction could not finish`, `code` `redaction_failed`, `rule`, `failure` and `part`, and nothing from the text. `rule` SHALL be `*` when no single rule is to blame. Running short of memory SHALL instead be answered 503 `ingest_busy`.

#### Scenario: Document redaction fails
- **WHEN** redaction of a posted document throws inside a rule
- **THEN** the answer is 422 `redaction_failed` naming only the rule, and the sidecar receives nothing

### Requirement: A session is refused only for a budget or a fault
A session SHALL be refused with the same 422 only when its overall 5-minute budget runs out or an internal fault occurs. The final check failing to remove a hit, or not settling within 128 steps, SHALL count as such a fault. Failures caused by the session's text SHALL be handled by replacing fields and messages.

#### Scenario: Session past its budget
- **WHEN** finding a session's failing messages takes longer than 5 minutes
- **THEN** the session is refused with 422 `redaction_failed` and failure `TimedOut`, and no part is written

### Requirement: Credential-looking names are refused or hidden
A collection name or path that redaction would change, or cannot finish redacting, SHALL be refused with 400 and a message saying it looks like a credential and was not used or logged, without repeating it. A document `source` that holds one SHALL be left out of its file name, and such a session id SHALL be replaced by a digest in file names.

#### Scenario: Token as a path
- **WHEN** `POST /v1/ingest/rendered` names a `path` that is a Memoria API key followed by `.md`
- **THEN** the answer is 400 for `path` saying it looks like a credential, and the key is not in the answer

### Requirement: Redaction report input
`tools/RedactionCheck`, run directly or through `scripts/redaction-report.sh`, SHALL redact in memory every `.md` file under each directory given, or each `{ root, paths }` list read as JSON from standard input with `--lists-on-stdin`. It SHALL write no copy of the text to disk. Unless `--no-gitleaks` is given, gitleaks SHALL read the redacted text on its standard input.

#### Scenario: Two directories
- **WHEN** the tool is given `notes/` and `sessions/`
- **THEN** it reports each directory separately, in the order given

### Requirement: Redaction report output
The tool SHALL print only counts and rule names per list: files, documents changed, documents refused, files skipped, file names that look like a credential, and replacements by rule. With gitleaks it SHALL add findings by rule, documents gitleaks could not read, and findings excused by `--gitleaks-ignore`. It SHALL never print a value, a path or a line. `--json` SHALL print one JSON array line.

#### Scenario: Without gitleaks
- **WHEN** `scripts/redaction-report.sh --no-gitleaks notes/` runs
- **THEN** it prints counts and says gitleaks did not run and the check is weaker

### Requirement: Reviewed findings
`--gitleaks-ignore <file>` SHALL read fingerprints `<list>/<path>:<rule>:<line>`, one a line, each excusing one finding. `--gitleaks-findings <file>` SHALL be deleted when the run starts and then hold the fingerprints of findings not excused.

#### Scenario: One excused finding
- **WHEN** a finding's fingerprint is listed once in the ignore file and the same line holds a second finding
- **THEN** one is counted as ignored and the other still counts

### Requirement: Redaction report exit codes
The tool SHALL exit 0 when nothing was refused, skipped, found, left unscanned or named like a credential, and 1 otherwise. It SHALL print its usage and exit 2 when no list is given, a directory or the ignore file is missing, an option lacks its value, or an ignore or findings file is combined with `--no-gitleaks`. It SHALL exit 3 when it could not finish, without printing the error. The script SHALL exit 2 when gitleaks is not on `PATH` and `--no-gitleaks` is not given.

#### Scenario: Refused document
- **WHEN** one file under the directory cannot be redacted
- **THEN** `documents refused` is 1 and the tool exits 1

#### Scenario: No arguments
- **WHEN** the tool runs with no directory and no `--lists-on-stdin`
- **THEN** it prints its usage and exits 2
