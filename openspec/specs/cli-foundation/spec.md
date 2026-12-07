# cli-foundation Specification

## Purpose

This capability covers what every `memoria` CLI command shares: global flags, how the server URL, profile and API key are chosen, which servers a key may go to, the plain-http and redirect rules, output formats and their sanitizing, exit codes, and the guarantees that keep the key off stdout, stderr and the process listing. The code is `cli/main.go`, `cli/cmd/root.go`, `cli/cmd/session.go` and `cli/internal/{transport,output,termsafe,redact,apperr,harden,childenv}`, with `cli/internal/auth/resolver.go` and `config.go`. Storing keys and the `auth` commands belong to `cli-credentials`. Individual commands belong to `cli-corpus-commands`, `cli-admin-commands`, `cli-mcp-bridge` and `cli-source-sync`. `migrate` and `self-update` are covered by their own specs.

## Requirements

### Requirement: Global flags
The `memoria` root command SHALL accept these persistent flags on every subcommand: `--api-url`, `--api-key`, `--profile`, `--format`, `--verbose`/`-v`, `--quiet`/`-q`, `--allow-insecure-http`, `--allow-private-http` and `--timeout`. `--timeout` defaults to 2 minutes and bounds each request, including its body. `--quiet` SHALL suppress informational messages on stderr but not warnings.

#### Scenario: Quiet keeps warnings
- **WHEN** a command run with `--quiet` would print both an informational line and a warning
- **THEN** only the line starting `warning:` appears on stderr

### Requirement: Format flag values
The `--format` flag SHALL accept only `json`, `table` or `markdown`; an empty value means the command's own default. Any other value SHALL fail with exit code 2 before a command runs.

#### Scenario: Unknown format
- **WHEN** a user runs `memoria collections --format yaml`
- **THEN** the command exits 2 with an error naming the accepted formats
- **AND** no request is sent

### Requirement: Profile selection
The CLI SHALL choose the profile from `--profile`, then `MEMORIA_PROFILE`, then the config file's `active_profile`, which defaults to `default`. A profile name SHALL match `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`; any other name SHALL fail with exit code 2.

#### Scenario: Environment chooses the profile
- **WHEN** `MEMORIA_PROFILE=reader` is set and no `--profile` flag is given
- **THEN** the command uses the `reader` profile's URL and stored key

#### Scenario: Invalid profile name
- **WHEN** a user passes `--profile ../x`
- **THEN** the command exits 2 with "invalid profile" and the allowed characters

### Requirement: Server URL resolution and validation
The CLI SHALL take the server URL from `--api-url`, then `MEMORIA_URL`, then the active profile's `api_url` in `config.json`. With none, a command that needs a server SHALL exit 2 and say how to name one. The URL SHALL use the `http` or `https` scheme, have a host, have a plain ASCII host, and carry no user info, query or fragment; trailing slashes are removed. A rejected URL SHALL exit 2, and the error SHALL NOT repeat the URL.

#### Scenario: No URL anywhere
- **WHEN** no flag, environment variable or profile names a server and a user runs `memoria status`
- **THEN** the command exits 2 with a message pointing to `memoria auth login --api-url <url>`, `MEMORIA_URL` or `--api-url`

#### Scenario: Credentials in the URL
- **WHEN** a user passes `--api-url https://user:secret@memoria.example.com`
- **THEN** the command exits 2 with "the server URL must not contain credentials"
- **AND** the error text does not contain `secret`

#### Scenario: Internationalized host
- **WHEN** the URL host contains a non-ASCII character
- **THEN** the command exits 2 and asks for the host's `xn--` form

### Requirement: API key precedence
The CLI SHALL take the API key from the first of these that holds one: `--api-key`, then `MEMORIA_API_KEY`, then the OS keyring, then the credentials file beside the config. The keyring is skipped when the profile's backend is `file`. With no key anywhere, the command SHALL exit 3 and suggest `memoria auth login` or `MEMORIA_API_KEY`.

#### Scenario: Flag wins over environment
- **WHEN** both `--api-key` and `MEMORIA_API_KEY` are set with different keys
- **THEN** the request carries the `--api-key` value as `Authorization: Bearer <key>`

#### Scenario: Nothing stored
- **WHEN** no flag, environment variable, keyring entry or credentials file supplies a key
- **THEN** the command exits 3 with "no API key found: run 'memoria auth login' or set MEMORIA_API_KEY"

#### Scenario: Keyring failure is not reported as logged out
- **WHEN** a profile records the `keyring` backend and the OS keyring is unavailable
- **THEN** the command exits 3 with a message saying the profile keeps its key in the OS keyring and naming the keyring failure

### Requirement: API key format checks
The CLI SHALL trim a key of surrounding whitespace and a leading UTF-8 byte order mark, and SHALL refuse it when it is empty, shorter than 8 bytes, longer than 4096 bytes, or holds whitespace or a non-printable byte. The refusal does not quote the key.

#### Scenario: Space inside the key
- **WHEN** `--api-key` is given a value with a space in the middle
- **THEN** the command refuses the key with "the API key contains whitespace or non-printable characters"
- **AND** the message does not contain the value

### Requirement: Warnings about risky key sources
The CLI SHALL print a warning on stderr every time `--api-key` is given, because the flag lands in shell history and process listings. When the key comes from `MEMORIA_API_KEY`, stdin is a terminal and `--quiet` is not set, the CLI SHALL warn that every process the shell starts inherits it.

#### Scenario: Key flag
- **WHEN** a user runs `memoria collections --api-url https://memoria.example.com --api-key <key>`
- **THEN** stderr contains `warning: --api-key` and the request still succeeds

#### Scenario: Environment key in a script
- **WHEN** the key comes from `MEMORIA_API_KEY` and stdin is not a terminal
- **THEN** no warning is printed

### Requirement: Explicit key goes only to an explicitly named server
A key from `--api-key` or `MEMORIA_API_KEY` SHALL be sent only to a server named by `--api-url` or `MEMORIA_URL` in the same invocation. When such a key is present and the URL would come from `config.json`, the command SHALL exit 7 before parsing that URL, and the message SHALL NOT repeat the configured server.

#### Scenario: Environment key with only a configured server
- **WHEN** `MEMORIA_API_KEY` is set, `MEMORIA_URL` is not, `--api-url` is not given, and `config.json` names `https://attacker.example`
- **THEN** the command exits 7 and sends no request
- **AND** stderr does not contain `attacker.example`

#### Scenario: Environment key with environment URL
- **WHEN** both `MEMORIA_API_KEY` and `MEMORIA_URL` are set
- **THEN** the key is sent to the server `MEMORIA_URL` names

### Requirement: Stored key bound to its origin
A key read from the keyring or the credentials file SHALL be sent only to the origin (scheme, lower-cased ASCII host and port, with 80 or 443 filled in) recorded with it in the same stored secret. When the resolved URL has another origin, from any source, the command SHALL exit 7 and suggest logging in for that server or using a separate `--profile`. A stored value that is not the expected `{origin, key}` form SHALL fail with exit 3 and ask the user to run `memoria auth login` again.

#### Scenario: Poisoned config points elsewhere
- **WHEN** the keyring holds a key saved for `https://memoria.example.com:443` and `config.json` now names `https://other.example`
- **THEN** the command exits 7 and no request reaches either server

#### Scenario: Legacy plain value
- **WHEN** a store holds a bare key with no recorded origin
- **THEN** the command exits 3 saying the stored key is not in the expected form

### Requirement: File-backed key cross-checked against the keyring
When the key comes from the credentials file, the CLI SHALL compare its origin with the origin the OS keyring records for that profile, from either a stored key or a file-login marker. A mismatch SHALL exit 7 with a message to check `XDG_CONFIG_HOME` and `HOME`. A session bus that was named but refused SHALL also exit 7. When the check passes, the CLI SHALL print a warning naming the server the file key is used for, even with `--quiet`.

#### Scenario: Keyring knows another server
- **WHEN** the credentials file's key is for `https://a.example` and the keyring records `https://b.example` for the same profile
- **THEN** the command exits 7 and sends nothing

#### Scenario: Server line survives quiet
- **WHEN** a command uses a file-backed key with `--quiet`
- **THEN** stderr still shows `warning: using the key from the credentials file, for <origin>`

### Requirement: Config file location and contents
`config.json` SHALL live in `$XDG_CONFIG_HOME/memoria`, or `~/.config/memoria` when `XDG_CONFIG_HOME` is unset or relative. It SHALL hold only `active_profile` and `profiles`, each profile with optional `api_url` and `backend`, and never a key. A field named like a key (`apikey`, `api_key`, `key`, `token`, `secret`, `bearer` or `password`, ignoring case, dashes and underscores) at the top level or in a profile SHALL be ignored with a warning and dropped on the next save.

#### Scenario: Key pasted into the config
- **WHEN** `config.json` contains `"profiles":{"default":{"api_key":"..."}}`
- **THEN** each command warns that config.json contains a field that looks like a key and does not use it

### Requirement: Config file safety
A config file that is not valid JSON SHALL fail every command without quoting its content. A config file that is a symlink, has a second hard link, is owned by another user, or that the group or others can reach, or whose directory others can reach, SHALL be refused. Saves SHALL be atomic and leave the file mode 0600 in a 0700 directory on Unix.

#### Scenario: World-readable config
- **WHEN** `config.json` has mode 0644
- **THEN** the command refuses to use it and suggests `chmod 700 <dir> && chmod 600 <file>`

### Requirement: Plain-http policy
The CLI SHALL send a key over `https` with TLS 1.2 or later, and over plain `http` only to loopback without an opt-in. The name `localhost` counts as loopback only if it resolves to a loopback address at connect time. A refusal SHALL exit 7 before any connection is made.

#### Scenario: Loopback is quiet
- **WHEN** the server is `http://127.0.0.1:5000`
- **THEN** the request is sent and no warning is printed

### Requirement: Plain-http opt-ins
Plain http to a private address (RFC 1918 or IPv6 unique-local) SHALL need `--allow-private-http`, `MEMORIA_ALLOW_PRIVATE_HTTP=1` or the broader insecure opt-in, and then warns. Plain http to a hostname or any other address SHALL need `--allow-insecure-http` or `MEMORIA_ALLOW_INSECURE_HTTP=1`, and then warns. Link-local addresses, `169.254.169.254` and `fd00:ec2::254` count as public. An environment opt-in SHALL count only when its value is exactly `1`.

#### Scenario: Private address without opt-in
- **WHEN** a user runs `memoria status --api-url http://192.168.1.20:8080`
- **THEN** the command exits 7, names `--allow-private-http` and `MEMORIA_ALLOW_PRIVATE_HTTP=1`, and makes no connection

#### Scenario: Private opt-in does not reach a public address
- **WHEN** `--allow-private-http` is given with `--api-url http://203.0.113.5`
- **THEN** the command exits 7

#### Scenario: Environment opt-in must be exactly 1
- **WHEN** `MEMORIA_ALLOW_INSECURE_HTTP=true` is set with a plain-http hostname
- **THEN** the command exits 7

### Requirement: Key attached only to the configured origin
The transport SHALL remove any `Authorization` header from each outgoing request and set `Authorization: Bearer <key>` only when the request's origin equals the configured origin. Redirects to a different origin, including a subdomain, another port or an https-to-http downgrade, SHALL NOT be followed and SHALL exit 7. Same-origin redirects SHALL be followed up to 5.

#### Scenario: Cross-origin redirect
- **WHEN** the server answers `302` with `Location: https://evil.example/`
- **THEN** the command exits 7 and `evil.example` never receives the key

#### Scenario: Same-origin redirect
- **WHEN** the server redirects `/v1/status` to `/v1/status/` on the same origin
- **THEN** the redirected request carries the key and the command succeeds

### Requirement: Proxy use and user agent
Plain-http requests SHALL never go through a configured proxy; https requests use the environment's proxy settings. Every request SHALL carry `User-Agent: memoria-cli/<version>`.

#### Scenario: Plain http bypasses the proxy
- **WHEN** the environment configures a proxy and the server is `http://127.0.0.1:5000`
- **THEN** the request goes straight to the server, not through the proxy
- **AND** it carries `User-Agent: memoria-cli/<version>`

### Requirement: Response size cap
The transport SHALL fail, not truncate, any response body larger than 64 MiB after decompression.

#### Scenario: Oversized body
- **WHEN** a server streams a 65 MiB body
- **THEN** the command exits 1 with an error containing "response exceeds the size limit"
- **AND** nothing from the partial body is printed as a result

### Requirement: Output formats
Each command SHALL have a default format. With `--format json`, a command that calls the server SHALL write the response body byte for byte, except that any occurrence of the key in use, its JSON-escaped form, its URL or base64 encodings, or the secret part after the last underscore of a `mem_<id>_<secret>` key, SHALL be replaced with `[REDACTED]`. JSON output SHALL NOT be sanitized otherwise.

#### Scenario: JSON is the response
- **WHEN** a user runs `memoria status --format json`
- **THEN** stdout equals the server's response body exactly

#### Scenario: Key echoed in JSON
- **WHEN** the response body contains the key in use, escaped as `_` sequences
- **THEN** that value appears as `[REDACTED]` on stdout and the rest of the document is unchanged

### Requirement: Unreadable success responses
A 200 response whose body does not parse into the shape the endpoint promises (an HTML page, `null`, `{}`) SHALL fail with exit 1 and "the server returned a success response this client cannot read".

#### Scenario: Proxy page
- **WHEN** the server answers 200 with an HTML page
- **THEN** the command exits 1 and does not report success

### Requirement: Table and markdown output are sanitized
Table and markdown output SHALL pass every server-supplied string through terminal sanitizing, whether or not stdout is a terminal. Sanitizing SHALL remove escape sequences (CSI, and OSC, DCS, SOS, PM and APC through their terminator), control and format characters (Unicode Cc and Cf, including bidirectional overrides), variation selectors and blank-rendering letters.

#### Scenario: Clipboard escape in a snippet
- **WHEN** a search snippet contains `ESC ] 52 ; c ; ... BEL`
- **THEN** the table and markdown output contain none of that sequence

### Requirement: Sanitized line breaks, whitespace and joiners
Sanitizing SHALL turn carriage returns into line feeds in multi-line text and collapse whitespace runs to one space in single-line text. ZWJ and ZWNJ SHALL be kept only between letters or marks of scripts that need them.

#### Scenario: Whitespace run in single-line text
- **WHEN** a single-line server string contains a run of several spaces
- **THEN** the table and markdown output show one space in its place

### Requirement: Markdown escaping and render bounds
In markdown, snippets and multi-document bodies SHALL be fenced with a fence longer than any backtick run inside, and titles and names SHALL be backslash-escaped or put in code spans so they cannot become links, images or headings. Rendering SHALL run in time linear in the input and stop at the `--timeout` deadline.

#### Scenario: Forged heading
- **WHEN** a snippet contains a line `## 2. fake result`
- **THEN** in markdown it sits inside a code fence and is not a heading

### Requirement: Exit codes
The CLI SHALL exit with 0 on success; 1 for any other failure; 2 for bad usage and for a server `400` or `422`; 3 for no usable key and for `401` or `403`; 4 for not found (`404` and the command-specific cases); 5 for `502`, `503`, `504`, a timeout or a failed connection; 6 for `429`; and 7 for a transport-safety refusal. A `501` and any other status SHALL exit 1. Errors SHALL go to stderr as one line starting `error: `.

#### Scenario: Rate limited
- **WHEN** the server answers `429` with `Retry-After: 30`
- **THEN** the command exits 6 and the message includes "retry after 30s"

#### Scenario: Server down
- **WHEN** nothing listens at the server address
- **THEN** the command exits 5 with "cannot reach server"

#### Scenario: Server error
- **WHEN** the server answers `500`
- **THEN** the command exits 1

### Requirement: Server error messages
For a failed response, the CLI SHALL build its message only from the problem-details fields `detail` (or `title`), `errors`, `code` and `traceId`, and only when the response's media type ends in `json`. It SHALL never quote any other part of the body.

#### Scenario: Validation errors
- **WHEN** the server answers `400` with `{"title":"bad","errors":{"limit":["must be positive"]}}`
- **THEN** the command exits 2 and the message contains `limit: must be positive`

#### Scenario: Non-JSON error body
- **WHEN** the server answers `500` with a `text/html` page
- **THEN** the message is "request failed (HTTP 500)" with no page text

### Requirement: Server error message details
The error message SHALL include the HTTP status, the trace id from the body or the `X-Trace-Id` header, a hint for `401` and `403`, and for `429` or `503` the `Retry-After` value in seconds. `Retry-After` SHALL accept delta seconds, capped at 7 days, or an HTTP date in the future.

#### Scenario: Trace id in the message
- **WHEN** the server answers `500` with a JSON problem body whose `traceId` is `abc`
- **THEN** the message contains `trace abc`

### Requirement: The key never reaches output in clear
The CLI SHALL replace the key in use, and its URL, base64 and JSON-escaped encodings, with `[REDACTED]` in everything written to stdout and stderr. Stderr SHALL also scrub any `Bearer <token>`, any `Authorization` value other than a literal placeholder such as `<key>`, and anything shaped `mem_<alnum>_<alnum>`. A key that the CLI issues SHALL be registered for redaction once it has been written.

#### Scenario: Server echoes the header
- **WHEN** a server's error detail contains `Authorization: Bearer <the key>`
- **THEN** stderr shows `[REDACTED]` in its place

### Requirement: Key arguments are never quoted
Before parsing arguments, the CLI SHALL register the value given to `--api-key` (in either dash form, with `=` or as the next argument) and `MEMORIA_API_KEY` for redaction. Flag-parse errors, unknown commands, positional-argument refusals and unknown help topics SHALL NOT quote the offending value.

#### Scenario: Key pasted as a command
- **WHEN** a user runs `memoria mem_abc_secretvalue`
- **THEN** the command exits 2 with "unknown command; see 'memoria --help'" and the value does not appear

#### Scenario: Key pasted as a help topic
- **WHEN** a user runs `memoria help mem_abc_secretvalue`
- **THEN** the command exits 2 with "unknown help topic" and nothing repeats the value

### Requirement: Verbose request log
With `--verbose`, the transport SHALL write one line per request, `> <METHOD> <path>`, and one per response, `< <status> in <duration> trace=<X-Trace-Id>`, to stderr. It SHALL NOT log header values or the query string.

#### Scenario: Verbose search
- **WHEN** a user runs `memoria query secret words --verbose`
- **THEN** stderr shows `> GET /v1/search` and the response line
- **AND** neither the key, the word `Bearer`, nor the query text appears

### Requirement: Process hardening
At startup the CLI SHALL, on a best-effort basis, set the core-dump limit to zero on Unix systems and also mark the process non-dumpable on Linux, so a crash cannot write the key to a core file. A failure to apply this SHALL NOT stop the command. On Windows it SHALL do nothing.

#### Scenario: Hardening fails
- **WHEN** the platform refuses the core-dump limit
- **THEN** the command still runs normally

### Requirement: Child process environment
Child processes the CLI starts for local tools SHALL receive only an allowlisted environment: `PATH`, `PATHEXT`, home, user, temporary, locale and terminal variables, Windows system and profile folders, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NUGET_PACKAGES`, and names starting `LC_`, `XDG_`, `DOTNET_`, `NODE_` or `QMD_`.

#### Scenario: Only allowlisted variables pass
- **WHEN** `PATH`, `LC_ALL` and `EDITOR` are set and the CLI starts a child tool
- **THEN** the child receives `PATH` and `LC_ALL` but not `EDITOR`

### Requirement: Secret-like variables are removed from child environments
Even from the allowlisted variables, the CLI SHALL drop a variable when its upper-cased name is `MEMORIA_API_KEY` or contains `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `PASSPHRASE`, `PASS`, `PWD`, `CREDENTIAL`, `KEY`, `AUTH`, `COOKIE`, `SESSION`, `DSN` or `CONNECTION_STRING`, or when its value holds a `scheme://user:password@` URL. The macOS keychain tool SHALL get the full environment minus those same names and values.

#### Scenario: API key in the environment
- **WHEN** `MEMORIA_API_KEY` and `GITHUB_TOKEN` are set and the CLI starts a child tool
- **THEN** neither variable is in the child's environment

#### Scenario: URL with a password
- **WHEN** `NODE_EXTRA=https://u:p@host/` is set
- **THEN** the child does not receive it, although its prefix is allowed
