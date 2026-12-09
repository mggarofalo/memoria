# The memoria CLI

`memoria` is the command-line client for a Memoria server. It searches the corpus, fetches documents, and bridges MCP clients that can only start a local process.

The corpus holds agent transcripts, which routinely contain credentials, so an API key is worth protecting. This page says what the CLI protects and what it does not.

## Install

Install scripts verify the archive's SHA-256 against the release's `checksums.txt` before unpacking anything. Download the script from a tagged release, read it, then run it. Do not pipe it to a shell: a script you have not read could do anything, and a dropped connection can run half of one.

Linux and macOS:

```sh
curl --proto '=https' -fsSLO https://raw.githubusercontent.com/mggarofalo/memoria/v1.2.3/scripts/install/install.sh
less install.sh
sh install.sh --version v1.2.3
```

Windows:

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/mggarofalo/memoria/v1.2.3/scripts/install/install.ps1 -OutFile install.ps1
Get-Content install.ps1
pwsh -File install.ps1 -Version v1.2.3
```

Replace `v1.2.3` with the release you want. The options are `--prefix DIR` and `-InstallDir DIR`. On Windows, `-NoPathUpdate` leaves your PATH alone.

The scripts moved after v0.1.1. Take each one from the path its release has:

| Release | Linux and macOS | Windows |
|---|---|---|
| v0.1.0, v0.1.1 | `<tag>/install.sh` | `<tag>/install.ps1` |
| Later releases | `<tag>/scripts/install/install.sh` | `<tag>/scripts/install/install.ps1` |

Each path is relative to `https://raw.githubusercontent.com/mggarofalo/memoria/`.

### Without a script

Each release has these assets:

- `memoria_<version>_<os>_<arch>.tar.gz`, or `.zip` on Windows, where `<os>` is `linux`, `darwin` or `windows`, and `<arch>` is `amd64` or `arm64`.
- `checksums.txt`, in `sha256sum` format.

```sh
sha256sum --check --ignore-missing checksums.txt
gh attestation verify memoria_1.2.3_linux_amd64.tar.gz --repo mggarofalo/memoria
```

The checksum comes from the same release as the archive, so it catches corruption but not someone who can replace both files. The build provenance attestation is the independent check: it ties the archive to the workflow run that built it. `self-update` verifies it for you. The install scripts do not, so run `gh attestation verify` yourself on a first install.

## Update

```sh
memoria self-update --check            # report only
memoria self-update                    # newest stable release
memoria self-update --version v1.2.3   # a specific release
```

`self-update` is a small in-house updater that downloads over https only, redirects included. It unpacks to a randomly named temporary file, limited to 128 MiB, and keeps the old binary's mode. It runs the `version` check with a scrubbed environment, and only to prove the binary works: trust comes from the earlier checks. Before changing anything on disk it verifies the checksum and the build provenance. Then it swaps the binary and runs the new binary's `version` command. If that fails, the previous binary is put back.

Provenance is a GitHub attestation, verified with Sigstore. It must be signed by this repository's `release.yml` workflow for that exact tag, so an attacker who replaces both the archive and `checksums.txt` is caught, and an old signed build cannot pass as a newer release. It does not defend against a compromised release workflow, which can sign whatever it builds. Verifying it needs to reach GitHub and Sigstore's trust root at `tuf-repo-cdn.sigstore.dev`.

It refuses these unless you ask:

| Refusal | Flag |
|---|---|
| Replacing a development build (`dev`), or a binary a package manager or another user appears to own | `--force` |
| Installing an older version | `--allow-downgrade` |
| Installing a prerelease | `--prerelease` |
| Installing without verified provenance (trusts `checksums.txt` alone) | `--checksum-only` |

On Windows a running binary can be renamed but not deleted, so the old copy stays as a hidden `.memoria.exe.old` until the next update removes it.

## Log in

```sh
memoria auth login --api-url https://memoria.example.com
```

The key is read from a prompt with echo off, or from stdin when stdin is not a terminal. It is checked against the server and then stored. The server URL is saved in the profile.

```sh
memoria auth status    # where the key comes from, and whether the server accepts it
memoria auth logout    # remove the stored key; it stays valid on the server until revoked
```

Status output never shows any part of the key, not even a masked form.

### Where the key comes from

The first of these that has a key wins:

| Order | Source | Risk |
|---|---|---|
| 1 | `--api-key` | Lands in shell history, and is visible in process listings while the command runs. The CLI warns every time. |
| 2 | `MEMORIA_API_KEY` | Inherited by every process your shell starts, and readable by anything running as you. The CLI warns at a terminal. The processes the CLI itself starts do not get it: see [child processes](#child-processes). |
| 3 | OS keyring (login Keychain, Credential Manager, or the Secret Service on Linux) | Encrypted at rest by the OS. Any process running as you may still be able to ask for it, depending on the keyring. |
| 4 | Credentials file | Unencrypted on disk. See below. |

On macOS the keyring is the login Keychain, reached through `/usr/bin/security` so that the binary needs no cgo. The key goes to that tool on stdin, never as a process argument. The entry trusts `/usr/bin/security`, so any process running as you can read the key through that tool without a prompt. The Keychain still encrypts it at rest and locks it with your login keychain. From an SSH session a locked Keychain cannot prompt; run `security unlock-keychain` first. In a shell that launchd started in the System domain (`launchctl managername` prints `System`), the search list holds only the System keychain, and `security` fails with status 195; use the [file backend](#the-file-backend) there.

The config file (`config.json`) never holds a key. It records the active profile, the server URL and which store the key is in. If you add a key to it by hand, the CLI ignores the key, warns you, and removes it on the next save.

The server URL comes from `--api-url`, then `MEMORIA_URL`, then the profile.

A key from `--api-key` or `MEMORIA_API_KEY` is tied to no server, so it goes only to a server named the same way, by `--api-url` or `MEMORIA_URL`, in the same invocation. With neither, the command refuses with exit 7 rather than sending the key to the server `config.json` names, as that file is what a poisoned `XDG_CONFIG_HOME` or `HOME` supplies. The refusal does not repeat that server. So `MEMORIA_API_KEY=... memoria collections` needs `MEMORIA_URL` beside it, and an MCP client configured with the key in its environment needs the URL there too.

A key from the keyring or file is sent only to the server it was saved for. That origin is stored with the key, in the same secret, so replacing the config cannot redirect it. If `--api-url`, `MEMORIA_URL` or the config names another origin, the command refuses. Use a separate `--profile` for a second server.

`auth login` shows the server before it asks for the key. It ignores `MEMORIA_URL`. A key given with `--api-key` needs `--api-url` beside it. If the config has a saved URL, login uses it only when the keyring confirms that server; otherwise pass `--api-url`. The prompt for a URL appears only at a terminal with no saved URL. The credentials file cannot vouch for a URL, because it sits in the same directory as the config. On a machine with a keyring, a file login leaves a small record of its server there, which holds no key.

`auth logout` says which server each removed key was for. It keeps a keyring key for a different server than the config names, because a config can be replaced by whoever sets `XDG_CONFIG_HOME` or `HOME`. Pass `--include-keyring` to remove it anyway.

A command using the file backend always states which server the key is for, even with `--quiet`. It refuses if the keyring knows this profile by a different server, since a poisoned config directory looks exactly like that. It also refuses if the session bus was named but failed the checks below, since hiding the keyring is how a poisoned environment would avoid that comparison. Only a keyring that is genuinely absent counts as none. With nothing to compare, a poisoned directory holding its own credentials can't be detected: the attacker's key would go to the attacker's server, along with your search text. So check that line.

On Linux, the CLI talks to the Secret Service only over a session bus that is a `unix:path` socket owned by you, inside your runtime directory, and only if your own account holds the service's name. A `DBUS_SESSION_BUS_ADDRESS` naming anything else is refused, because whoever runs the bus would receive the key. A process already running as you can run its own bus and is outside this check, as it could read your key in other ways too.

Sessions on a `dbus-launch` abstract socket, or a `dbus-run-session` bus in `/tmp`, fail these checks, so they lose the keyring. To use the file backend there, unset `DBUS_SESSION_BUS_ADDRESS` for the command, since a refused bus stops file-backed commands too.

The CLI refuses a `config.json` or credentials file that other accounts can reach, that is a symlink or has a second hard link, or whose directory other accounts can reach.

### The file backend

For a host with no keyring, such as CI:

```sh
printf '%s' "$KEY" | memoria auth login --api-url https://memoria.example.com --backend file
```

A machine with no keyring does not fall back to the file on its own. You choose it, and you get a warning when you do.

**This is weaker than a keyring.** The key sits unencrypted in `credentials.json`, beside the config. There is no passphrase, because a passphrase stored next to the file protects nothing and a prompt cannot work unattended.

- **On Linux and macOS,** the file is mode 0600 in a 0700 directory. The CLI refuses to read a file that is group or world accessible, owned by someone else, or a symlink.
- **On Windows,** file modes mean nothing, so the CLI sets an explicit access list on both the file and the directory that grants only your account and does not inherit from the parent. It refuses a file that grants anyone else access, other than SYSTEM and Administrators.
- **Not protected, anywhere:** processes running as you, administrators and root, backups, and anyone with the disk.

The config directory is `$XDG_CONFIG_HOME/memoria`, or `~/.config/memoria`.

## Use it

```sh
memoria query "api key rotation" --collection claude-sessions --limit 5
memoria query retries --project Receipts --since 2026-01-01 --no-rerank
memoria grep -F 'ECONNRESET:' --collection claude-sessions
memoria grep -i 'retry(ing)? budget' --project Receipts -C 2
memoria get claude-sessions/2026-05-01.md --from-line 40 --max-lines 20
memoria multi-get f6feba claude-sessions/b.md
memoria multi-get --pattern 'claude-sessions/2026-05*.md' --format json
memoria collections
memoria status
```

`query` searches the text as itself unless the server is set to expand queries. `--expand` asks QMD's model to expand it into more sub-queries first, which is slower and measured no better; `--expand=false` turns that off on a server that expands.

`grep` finds exact text or a regular expression, where `query` finds by meaning. It runs ripgrep on the server over the indexed documents, newest first, and prints each match as `file:line: text`, with `-C` context lines as `file-line- text` and `--` between groups, as `rg` does. `memoria get <file> --from-line <line>` reads around a match. Its flags follow `rg` where `rg` has them:

| Flag | Does |
|---|---|
| `-F`, `--fixed-strings` | Match the pattern as a literal. Without it the pattern is a Rust regular expression. The engine never backtracks, so backreferences and look-around are refused (exit 2). |
| `-i`, `-w` | Ignore case; match whole words only. |
| `-C n` | Lines of context on each side, 0 to 3. |
| `-l` | Print each matching file once. |
| `--collection` | Search only this collection; repeatable. With none, a collection-scoped key searches its own collections, and any other key the server's `DefaultCollections`, or every collection if that is not set. |
| `--glob` | Search only documents matching a glob over `collection/path`, such as `'claude-sessions/2026-11*.md'`; repeatable. |
| `--max`, `--max-per-document` | Most matches in all (the server's default is 100, at most 1000) and from one document (10, at most 100). |
| `--project`, `--branch`, `--tag`, `--since`, `--until` | The frontmatter filters `query` takes. |

A run stops at `--max`, at the response size limit, or at the server's time limit (10 s by default), and says so on stderr with what it found. A match in a document changed since the index last read it is printed as `file:line: [stale] text`, and stderr counts them: `get` may not show it at that line yet. `grep` exits 4 when nothing matches, and 1 when the server has no ripgrep (`501`). A pattern that starts with `-` goes after `--`.

`--format` takes `json`, `table` or `markdown`. `query`, `grep`, `collections` and `status` default to a table, which for `grep` is the `file:line: text` lines; `get` and `multi-get` default to markdown.

**Table and markdown output is sanitized.** Document text comes from transcripts, which can hold terminal escape sequences that write your clipboard or rewrite your screen. The CLI strips control and format characters, escape sequences, carriage returns, bidirectional overrides and variation selectors from these formats, whether or not stdout is a terminal. In markdown, snippets and multi-get bodies are fenced so a document cannot forge a result heading. Titles and names are escaped so they cannot become images or links. Zero-width joiners are kept between letters of scripts that need them, such as Persian and Hindi, and removed everywhere else, including in emoji.

**`--format json` is the server's response, byte for byte, and is not sanitized.** `sources` and `migrate` print JSON reports of their own instead. Treat it as data, and do not print it raw to a terminal. There is one exception: if a response contains the key in use, even JSON-escaped, or the secret half of it alone, that text is replaced with `[REDACTED]`, because the key never reaches stdout. This cannot catch a key that has been split across strings or transformed in some other way.

## Manage keys

These need a key with the `admin` scope. The first one comes from running the server with `--bootstrap-admin-key`; see [deployment](deployment.md#the-first-admin-key).

```sh
memoria keys create --label laptop --scope read --collection claude-sessions
memoria keys create --label backup --scope read --all-collections
memoria keys list
memoria keys rotate <id>
memoria keys revoke <id>
```

`create` and `rotate` write the new key's plaintext to stdout, once, and everything else to stderr, so you can capture it: `KEY=$(memoria keys create ...)`. It can't be recovered later. With `--format json`, stdout is the server's response, which includes the plaintext.

A read or ingest key must name its collections. Reaching every collection, including any added later, takes `--all-collections`, and nothing falls back to it.

**Scopes do not imply one another.** An admin key manages keys but can't search, by design: a day-to-day client should never carry key-management power. To search, issue a separate read key and log in with it under its own profile:

```sh
memoria keys create --label reader --scope read --collection claude-sessions
memoria auth login --profile reader --api-url https://memoria.example.com
```

`revoke` refuses the key the command is using unless you pass `--force`, since that can lock you out. `rotate` on that key warns you to log in again with the new one.

## Operating the backend

All but `ready` need an `admin` key that is not bound to particular collections: an admin-only key, or one with `--all-collections`. They act on every collection at once, so a key that lists collections gets `403`, even with the admin scope. `--format json` prints the server's response.

```sh
memoria workers list
memoria workers drain desktop
memoria workers enable desktop
memoria queue status
memoria queue status --jobs 0
memoria queue retry <id>
memoria queue cancel <id>
memoria queue pause
memoria queue resume
memoria reindex
memoria reindex --collection claude-sessions --no-embed
memoria ready
```

`ready` works with any key, and answers whether the server can serve. With an admin key it adds the backend's report: workers up, roles no worker can serve, pending and stuck jobs, and documents set aside. It ends with the request's trace id, which finds the request in the API's log and, as `reqId`, in the sidecar's. It exits 0 when the server answers 200 and 5 when it answers 503; `--strict` makes anything but `ready` a 503.

`workers list` shows each inference worker's state, circuits, calls in flight and error rate. `workers drain` takes a worker out of rotation: its calls in flight finish, and it gets no new ones. `workers enable` puts it back.

`queue status` shows jobs by state, whether the queue is paused and persists across restarts, documents set aside, model calls waiting, and the 10 most recent jobs with their ids. `--jobs 0` lists every job the sidecar remembers. `queue retry` runs a failed job again; `queue cancel` stops one that has not finished. `queue pause` starts no more background jobs, and `queue resume` lets them start again. While paused, writes still land, but new documents are not searchable and deleted ones still are.

`reindex` rescans and embeds every collection, or the ones named with `--collection`. `--no-embed` only rescans, and `--force` re-embeds every document, which keeps the workers busy for a long time on a large corpus.

A drain and a pause are held in the sidecar's memory, so restarting the sidecar puts every worker back and resumes the queue. [docs/workers.md](workers.md#draining-a-worker-and-pausing-background-work) says what each one does to search and embedding, and [docs/configuration.md](configuration.md#operations) has the routes.

## Sync local folders

`sources` keeps local folders of Markdown in the corpus. It needs a key with the `ingest` scope and the target collection in its list, and a collection the operator has opened to ingest, which must be empty when ingest first uses it ([configuration](configuration.md#memoriaingest--writing-to-the-corpus)). The server redacts everything it stores.

```sh
memoria sources add notes --path ~/notes --collection notes
memoria sources list
memoria sources sync notes           # the first run only reports what it would send
memoria sources sync notes --apply   # sends, and from now on a plain sync sends too
```

- **The first run for a source on a server is a dry run.** It needs no key and no network, and it records nothing. `--apply` sends. `--dry-run` reports at any time.
- **Only what changed is sent.** Content is compared by hash, so touching a file sends nothing. The cursor lives in `sources-state/` beside the config, holds paths and hashes and no text, and is kept per server, so another server starts with its own first run.
- **It is safe to stop.** A run stops at the first sign the server cannot be reached, and at a `401` or `403`, and saves its place. Running it again continues, and sending a file twice does no harm. With nothing to send, it works offline and with no key. A server that asks a client to wait up to 2 minutes is waited for, up to 5 times, and a longer wait stops the run with exit code 6 for a rate limit or 5 for a busy server.
- **A file the server refuses does not stop the others.** It is named on stderr, tried again next time, and the run exits 1. This happens for a file too large to store, or when the server holds a newer version or has deleted the document. A deleted document stays deleted unless the file changes afterward.
- **It never deletes anything on the server.** A file gone from the folder counts as `MISSING LOCALLY`, because an unmounted drive looks just like every file deleted. To remove a document, use `DELETE /v1/documents`.
- **Only Markdown is sent.** Files ending in `.md` are sent. Hidden files and folders are left out without comment. Links are never followed, and those ending in `.md` are named as left out, along with files that are not UTF-8 or are over 16 MiB.

A document's identity is the source's name and the file's path within the folder. Renaming a source or moving a file stores it again under a new identity, and the old copy stays until you delete it. The file's modification time orders versions, so a file edited on another machine with an older time is refused unless this machine's cursor has seen it.

## Migrate from QMD

These commands move a local QMD setup to a server. `plan` and `report` only read, and only the paths you give them. They have no default location, need no key or server, and never open QMD's `index.sqlite`. `push` sends, `verify` needs a key, and `cutover` and `rollback` edit client configs, as described below.

```sh
memoria migrate plan --qmd-config ~/.config/qmd/index.yml
memoria migrate plan --qmd-config ~/.config/qmd/index.yml --target notes=archive-notes --codex-sessions ~/.codex/sessions

dotnet build tools/RedactionCheck -c Release
memoria migrate report --qmd-config ~/.config/qmd/index.yml --tool tools/RedactionCheck/bin/Release/net10.0/RedactionCheck.dll
```

**`plan`** counts what QMD would index in each collection: files, bytes, the largest file, and how many are over a server's default 2 MiB limit on a document. It selects files as QMD does, following no links, and reads no file's text. `--codex-sessions` also counts raw Codex transcripts, `.jsonl` and `.jsonl.zst`, under the collection `--codex-target` names, `codex-sessions` by default, with the largest as a session upload would send it and how many are over the server's default 256 MiB session limit. It decompresses a `.jsonl.zst` one to size it, and reads none of their text otherwise. One that does not decompress is counted in the files and bytes, and as unreadable. Only `rerender` sends them, and only for over-cap exports. A QMD collection that would go to that same name is refused with exit code 2, so if one already holds your Codex exports, pass `--codex-target` another name. `--codex-sessions` takes one folder here, and giving it twice exits 2, so count `~/.codex/archived_sessions` with a second run. `rerender` is different: it takes both at once. A collection that cannot be counted shows why, rather than a zero, and the command exits 1. A migration needs each target collection to be empty, so `--target` chooses another name, and two sources cannot share one.

Patterns and ignore rules may use names, which may hold `+ & @ # $ ~`, `*`, `?`, a whole-segment `**`, `{a,b}`, a leading `./`, and commas between patterns, as QMD reads them. An ignore rule ending in a name or `/**` also covers what is inside a folder it matches. Any other ignore rule is tested against files alone, so `s*` leaves everything inside `sub`. Anything else is refused rather than guessed at, because a wrong guess is silent: extglobs and other parentheses such as `@(a|b)`, negation with `!`, brackets, escapes, ranges such as `{1..3}`, `{x}` with no comma, `..`, and a last segment ending in `*` before `/**`, such as `s*/**`. A config with no collections is an error, and a folder with no matching file gets a warning.

**`report`** runs the redaction rules over exactly those files, and reports how many replacements each rule made and in how many files. It reports counts and rule names, never a value, a path or a line. The rules live in the server's code, so this runs a tool from a checkout of this repository. Gitleaks then looks over the redacted text for anything left, so it must be on `PATH`. Its rules are also the ones the engine imports, so its 0 says mostly that the import is faithful, and it is not proof: gitleaks can miss a token at a chunk boundary, or a form its rules do not know. A document it could not read is counted as unscanned. `--no-gitleaks` goes without it, which is a weaker check, and the report says so: it then says what the rules replaced and nothing about what they missed. The report is a sanity check, not a gate, so it exits 0 whatever the counts. `--strict` makes it exit 1 if a document was refused, gitleaks found something or could not read a document, a file's name looks like a credential, or something could not be read, and `--accept-skips` lets `--strict` exit 0 for that last alone. See [migration.md](migration.md#2-run-the-redaction-report-over-the-real-corpus). `--gitleaks-ignore <file>` lists findings a person has reviewed, by fingerprint in `.gitleaksignore` form, each listing excusing one finding; those are counted as ignored and do not fail `--strict`, and `--gitleaks-findings <file>` writes the fingerprints of the rest. Both files hold paths, so keep them private; see [migration.md](migration.md#findings-you-have-reviewed). The text goes to gitleaks on its standard input, and the list of files goes to the tool on its own, so neither reaches the disk and a killed run leaves nothing behind.

`plan` also counts the selected files a server would always refuse, by reason, and exits 1 for those even with `--accept-skips`: characters or device names Windows forbids, invisible characters, a name not ending in `.md` in that case, a folder QMD excludes, names differing only in case, text that is not valid UTF-8, or a modification time over an hour ahead. To see those it reads each selected file, and keeps none of it. A blank file is left out and counted, as QMD does not index one, and is not an error. A name that looks like a credential needs the server's own rules, so `report` counts those. A decomposed name, as a Mac can hold, is not a problem: it is sent in composed form, the same every time, so it is stored under that spelling.

**`push`** sends exactly those files to the server, through `POST /v1/ingest/rendered`, as they are. Without `--apply` it is a dry run: it sends nothing and needs no key, though it still reads each selected file to judge it, as `plan` does, and keeps none of the text. It uses 4 workers, as the server takes only 8 documents over 256 KiB at once, and `--workers` changes that, up to 16. The server sets the real speed, through a key's ingest rate limit, 1,200 requests a minute by default and separate from the limit on its searches, and through its ingest concurrency limits, which answer `503` `ingest_busy`. Either way it holds every worker for the time the server names, up to 2 minutes, and carries on. A longer wait, or one repeated past its budget, stops the run with exit code 5, and running it again continues.

- **It can be interrupted.** Run it again and it continues. Progress is in a private file under the config folder's `migrate-state`, holding paths and progress and no text. Sending a document twice is safe, because its path is its identity and it repeats the same `updated`, the file's modification time. A file changed since it was sent goes again, and each send reads the newest copy. A copy older than one the server confirms it holds is reported as `older_than_sent` and not sent, as it could replace the newer one. `--ignore-state` sends everything again, without that check.
- **That file is only a note.** Before skipping a document, a run asks the server for its state, one request each, and anything the server does not confirm as `complete` or `taken_over` with the same `updated` goes again. So "already sent" means the server said so. It also means a re-run costs one request a document against the key's ingest rate limit.
- **Two files with one composed name** would be one document, so the first is sent and the second is refused as `second_spelling`, until you rename one.
- **Known limits.** A same-size edit that keeps the same modification time looks unchanged and is skipped. A proxy in front of the server that loses a 413 looks like a lost connection.
- **It stops** for what no other document would get past: no key, a key without the scope, or a target that is closed or not empty. A target must be empty when it is first opened, and the server does not check again after that, so point `push` only at a target meant for this migration.
- **It reports and carries on** for a refusal of one document, by the reason the server gave. It waits and tries again for a write in progress or a busy server, and sends again for a lost answer or a bad gateway, stopping if the server never comes back.
- **Its summary means what it says.** It counts every selected document exactly once: sent, already sent, refused by reason, over the cap, unreadable or not reached. It also counts documents with a frontmatter issue, which are stored and searchable but match no date, project or tag filter. It exits 1 if anything was not stored. `--accept-over-cap` and `--accept-skips` allow exit 0 for those two kinds, which stay counted and are not stored.
- **A document its session has taken over counts as migrated.** A re-push of that path gets a refusal, and `push` then asks the server for the path's state. Only `taken_over` makes it migrated, and anything else stays a reported problem. That state is what the server records, not proof the text is still held, so the summary counts these apart from what it calls stored. If the local copy has changed since, the summary counts it as taken over with local changes not sent.
- **File names stay local.** Only a private report file names a file, and neither the summary nor `--verbose` does. The server's route takes the path in its query string, so a reverse proxy that logs query strings would log them.

It never changes your files, and never opens QMD's `index.sqlite`.

**`verify`** compares what was pushed with the local setup, and changes nothing on either side. Per collection it compares file and document counts, each path's state and its `updated` against the local file's time, and a sample of documents fetched and compared with the local text apart from redaction. A redacted line must match its local line apart from the marks, in order. One mark covers several local lines only for a key block or a token wrapped over lines with no spaces, and a change inside a mark cannot be seen. A document whose differences all sit beside marks but cannot be lined up is counted as could not compare and named in the report. It does not fail the run, but it may be missing text beside a mark, so a person needs to compare it with its local file. `--sample` takes at least 1, and is spread over the whole list by a seed it prints; `--seed` fetches the same sample again. With `--queries`, a file of one query a line, it reports how many of local QMD's top 10 results the server also returned. A query is always passed as a query, whatever it starts with or holds, and on Windows a `.cmd` launcher cannot read it as a command. A file of queries with a control character inside a line is refused. `verify` exits 1 if the counts differ with no takeover to explain it, a file is not held or is held at another version, two local files share a composed name, a local file or folder cannot be read, the server did not answer for a path or the run was stopped before every path was checked, a sampled document differs or could not be read or fetched, or a query could not run on local QMD or the server. A document is counted and fetched only once indexed, so wait for the index after a push. Low overlap never fails it, as no threshold has been measured, but a query that cannot run does. It needs a key with both the `ingest` and `read` scopes.

**`rerender`** sends an export too large to store again from its raw Codex transcript, through the session route, which splits it. It finds the transcript by the export's `session_id` in the folders given by `--codex-sessions`, and only one whose `session_meta` names that session. It reads `.jsonl` transcripts and the `.jsonl.zst` ones Codex compresses. An export that holds its session's subagent threads too is sent as each of those threads, when its body shows they hold all of it, or on `--accept-uncounted` ([migration.md](migration.md)). A dry run unless you pass `--apply`. It exits 1 if a document was not sent, and says plainly when a transcript is missing, as that export is then the only copy. Running it again sends nothing the server holds.

**`cutover`** points your clients at the server. It looks for `qmd` in `~/.mcp.json`, `~/.claude.json` and Codex's `config.toml`, and swaps it for `memoria` in each file that defines it, and only those. If none does, it says where it looked and exits 1. Where `settings.json` or `settings.local.json` allows qmd's tools or lists it in `enabledMcpjsonServers`, it adds the same for memoria and leaves the old rules, and it installs the skill given by `--skill` in each client's skills folder. It adds no hook: it reports the `SessionEnd` hook you have by program name, with no argument or `VAR=value`, and what a hook needs. Without `--apply` it only shows the change, with no argument, value or URL credential from an entry. With it, it asks first, unless you pass `--yes`.

It refuses a config it cannot read as a whole (bad JSON, text after it, `null`, a wrong shape, malformed TOML), a TOML form it cannot edit safely (dotted keys or an inline table for qmd), and a config that is a link or read-only, and changes nothing. A skills folder that is a link is skipped and said, as writing there would change whatever it points at. If a file changes after it was shown, it stops. It backs up each file under the CLI's config folder before changing any, and never touches local QMD. Running it again changes only what is left to change, and keeps the first backup.

**`rollback`** undoes that. A file nobody has edited since is restored whole. A file edited since keeps those edits: only the cutover's own change is reversed, and it says so. Files and folders the cutover created are removed by their exact recorded paths, a folder only if it is empty. It works the same way, with `--apply` and `--yes`. It stops if an edit cannot be kept, such as an edited skill or a config no longer readable, unless you pass `--overwrite-edits`, and if a file changes after it was shown. Running it again does nothing.

[migration.md](migration.md) has the order to run all of these in.

Both `plan` and `report` exit 1 if anything could not be read: a denied folder, an unreadable file, or a name that is not valid text. These are counted, never named. Fix them, or pass `--accept-skips` to go on without them. `report` also exits 1 if a document was refused or a scanner found something.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Other failure |
| 2 | Bad usage, including a 400 or 422 from the server |
| 3 | No usable key, or the server said 401 or 403 |
| 4 | Not found, including a `multi-get` where any reference failed or nothing was returned, and a `grep` with no match |
| 5 | Server unavailable: 502, 503, 504, a timeout, or no connection |
| 6 | Rate limited (429). The message includes `Retry-After` when the server sends it |
| 7 | Refused for transport safety: plain http to anything but loopback without its opt-in, a cross-origin redirect, a stored key aimed at another server, a key from `--api-key` or `MEMORIA_API_KEY` with no server named the same way, or a login whose server nothing confirms |

## Plain http

A bearer key sent over plain http can be read by anyone on the path.

| Server address | Behavior |
|---|---|
| https | Allowed. TLS 1.2 or later |
| Loopback, including `localhost` (which must resolve to a loopback address) | Allowed quietly |
| Private IP literal (RFC 1918, ULA) | Refused, unless you pass `--allow-private-http` or set `MEMORIA_ALLOW_PRIVATE_HTTP=1`, and then allowed with a warning. `--allow-insecure-http` covers it too |
| A hostname over http | Refused, unless you pass `--allow-insecure-http` or set `MEMORIA_ALLOW_INSECURE_HTTP=1` |
| Anything else over http | Refused, with the same override |

A private address is not this machine, and it is not unique: on a network someone else runs, such as hotel or conference Wi-Fi, `192.168.1.20` can be anyone's, and ARP spoofing can read the key in transit. So it takes an opt-in, never only a warning, which the MCP bridge would hide on stderr. Set `MEMORIA_ALLOW_PRIVATE_HTTP=1` only where you run the network, for example in the environment of an MCP client on your home machine, and prefer https. Each environment opt-in is exactly `1`.

Link-local addresses count as public, and so do the cloud metadata addresses `169.254.169.254` and `fd00:ec2::254`. Hosts must be plain ASCII: use the `xn--` form of an internationalized name. Plain http never goes through a configured proxy, which would otherwise see the key.

A redirect to a different origin is never followed. A different origin includes a subdomain, another port, and a move from https to http. Go's HTTP client keeps the `Authorization` header in the subdomain and downgrade cases, so the CLI attaches the header itself, only to requests for the configured origin.

## Child processes

`migrate report` runs the redaction tool through `dotnet`, which runs the secret scanners, and `migrate verify` runs a local `qmd`, through `cmd.exe` on Windows when npm installed it as a `.cmd` file. None of them needs a credential, so none inherits one. They get an allowlist: `PATH` and `PATHEXT`; the home, user, temporary, locale and terminal variables; Windows' system and profile folders, `ComSpec` among them; `SSL_CERT_FILE`, `SSL_CERT_DIR` and `NUGET_PACKAGES`; and anything starting `LC_`, `XDG_`, `DOTNET_`, `NODE_` or `QMD_`. Even from those, a variable is left out when its name contains, in any case, `TOKEN`, `SECRET`, `PASS`, `PWD`, `CREDENTIAL`, `KEY`, `AUTH`, `COOKIE`, `SESSION`, `DSN` or `CONNECTION_STRING`, or when its value holds a URL with a password. `MEMORIA_API_KEY` never reaches them. A local `qmd` that reaches a remote model through some other variable cannot do so under `migrate verify`. `self-update` runs the new binary with an allowlist of its own, and the macOS keychain tool runs with the same name and value checks but no allowlist, since it needs the login session as it is.

## Help

`memoria help` names no topic it does not know, so a key pasted as one never comes back on stdout or stderr.

## MCP bridge

```sh
memoria mcp
```

For MCP clients that can only start a local process. It reads JSON-RPC from stdin, one message per line, forwards each to the server's `/mcp` endpoint with the stored key, and writes replies to stdout. Stdout carries protocol frames and nothing else; logs go to stderr.

Missing credentials and upstream failures come back as JSON-RPC errors rather than the process exiting, so the client can show why. The error's `data` has `kind`, `status`, `retryAfterSeconds` and `traceId`.

Messages from the client are limited to 4 MiB (`--max-message-bytes`), and frames from the server to 32 MiB (`--max-response-bytes`).

## Development

Commands live in `cli/cmd`, one file each, as a `newXCmd(*app)` factory listed in `commandFactories`. New commands get credentials, the guarded HTTP client, output formats and exit codes from `app`. `internal/transport` is the only code that puts a key on the wire.

Release builds are cgo-free on every platform. Stamp the version with `-ldflags "-X github.com/mggarofalo/memoria/cli/cmd.Version=<version>"`.

`go test ./...` covers the install scripts when `sh` and `pwsh` are available, and skips them otherwise. `MEMORIA_TEST_REAL_KEYRING=1 go test ./internal/auth` also exercises the real OS keyring, under a test-only service name and with a throwaway value.
