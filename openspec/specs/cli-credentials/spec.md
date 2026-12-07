# cli-credentials Specification

## Purpose

This capability covers how the `memoria` CLI stores API keys and the `memoria auth` commands: `login`, `logout` and `status`. It includes the OS keyring backends per platform, the opt-in plaintext file backend, file permissions, and the stored entry that binds a key to its server. The code is `cli/cmd/auth.go` and `cli/internal/auth`. Key precedence, origin checks at use time and the plain-http rules belong to `cli-foundation`.

## Requirements

### Requirement: Stored entry format
Every stored key SHALL be kept as one secret holding JSON `{"origin": "<scheme>://<host>:<port>", "key": "<key>"}`, so the server a key may go to cannot be separated from the key. Keyring entries SHALL use the service name `memoria-cli` and the account `<profile>/api-key`. A file login SHALL also leave a keyring entry `<profile>/file-origin` holding only the origin, when a keyring is available.

#### Scenario: Keyring login
- **WHEN** a user logs in to `https://memoria.example.com` under the `default` profile
- **THEN** the keyring entry `memoria-cli` / `default/api-key` holds `{"origin":"https://memoria.example.com:443","key":"<key>"}`

#### Scenario: File login leaves a marker
- **WHEN** a user logs in with `--backend file` on a machine with a keyring
- **THEN** the keyring gains `default/file-origin` holding the origin and no key

### Requirement: Login chooses the server before reading the key
`memoria auth login` SHALL take the server from `--api-url`. Without it, a key given by `--api-key` SHALL be refused with exit 7. `MEMORIA_URL` SHALL be ignored, with a warning. Before reading the key, login SHALL apply the plain-http rules and print `Logging in to <origin>` on stderr.

#### Scenario: Environment URL ignored
- **WHEN** `MEMORIA_URL` is set and `--api-url` is not
- **THEN** login warns that `MEMORIA_URL` is ignored by `auth login` and does not use it

#### Scenario: Public plain-http server
- **WHEN** a user runs `memoria auth login --api-url http://memoria.example.com`
- **THEN** login exits 7 before prompting for a key

### Requirement: Login falls back to a confirmed or prompted server
Without `--api-url`, login SHALL use a profile's saved `api_url` only when the keyring records that same origin for the profile; otherwise login SHALL exit 7 and ask for `--api-url`. With no saved URL and stdin a terminal, login SHALL prompt `Memoria server URL: ` on stderr.

#### Scenario: Saved URL nothing confirms
- **WHEN** `config.json` names a server and the keyring holds no entry for that origin
- **THEN** login exits 7 saying nothing in the OS keyring confirms the server, and reads no key

### Requirement: Login reads the key safely
Login SHALL read the key from `--api-key` when given, otherwise from a prompt `API key (input hidden): ` with echo off when stdin is a terminal, otherwise from stdin. Stdin input SHALL be capped at 64 KiB, and only its first line SHALL be used. The key SHALL be normalized as in `cli-foundation`, and a bad key SHALL exit 2 without quoting it.

#### Scenario: Piped key
- **WHEN** a user runs `printf '%s\nextra' "$KEY" | memoria auth login --api-url https://memoria.example.com`
- **THEN** only `$KEY` is checked and stored

#### Scenario: Oversized stdin
- **WHEN** more than 64 KiB arrives on stdin
- **THEN** login exits 2 with "the key on stdin is too long"

### Requirement: Login verifies the key before storing it
Unless `--no-verify` is given, login SHALL check the key with `GET /v1/collections`. A `200` whose body holds a `collections` array SHALL count as accepted. A `403` SHALL also count as accepted, with a warning that the key has no read access, as is normal for an admin key. Any other answer, including a `200` the client cannot read, SHALL fail with the matching exit code and store nothing. `--no-verify` SHALL store the key without contacting the server.

#### Scenario: Rejected key
- **WHEN** the server answers `401`
- **THEN** login exits 3 and nothing is written to any store or to `config.json`

#### Scenario: Admin key
- **WHEN** the server answers `403`
- **THEN** the key is stored and stderr warns that it has no read access

#### Scenario: HTML page
- **WHEN** a proxy answers `200` with an HTML page
- **THEN** login exits 1 and stores nothing

### Requirement: Login saves the profile
After storing the key, login SHALL make the profile active and record its `api_url` and `backend` in `config.json`. It SHALL delete a copy of the profile's key in the other backend when that copy is for the same origin, and leave a copy for another origin alone. A keyring login SHALL remove the profile's `file-origin` marker. Login SHALL report `Key stored in <the OS keyring|the credentials file> for profile "<name>" (<url>).`, and warn when `MEMORIA_API_KEY` is set, since it takes precedence.

#### Scenario: Moving from file to keyring
- **WHEN** the credentials file holds this profile's key for the same origin and the user logs in with the keyring backend
- **THEN** the file entry is removed and the keyring entry is written

#### Scenario: Named profile
- **WHEN** a user runs `memoria auth login --profile reader --api-url https://memoria.example.com`
- **THEN** `config.json` has `"active_profile": "reader"` and a `reader` profile with that URL

### Requirement: Keyring backends
The default backend SHALL be the OS keyring: the login Keychain on macOS, Credential Manager on Windows, and the Secret Service on Linux. A login with `--backend keyring` where no keyring works SHALL fail with exit 1 before reading the key, and name `--backend file` as the alternative. Nothing SHALL fall back to the file backend on its own. `--backend` values other than `keyring` and `file` SHALL exit 2.

#### Scenario: Headless host
- **WHEN** a user logs in on a host with no keyring and no `--backend`
- **THEN** login exits 1 with "cannot use the OS keyring" and stores nothing anywhere

#### Scenario: Unknown backend
- **WHEN** a user passes `--backend vault`
- **THEN** login exits 2 with "unknown backend: use keyring or file"

### Requirement: macOS Keychain through the security tool
On macOS the CLI SHALL reach the Keychain only through `/usr/bin/security`, by absolute path, and treat the keyring as unavailable when that file is missing. Writes SHALL go through `security -i` on stdin with the key hex-encoded by `-X`, so the key is never a process argument, and SHALL be read back to confirm the Keychain kept them.

#### Scenario: Write does not stick
- **WHEN** `security -i` exits 0 but the read-back finds no entry
- **THEN** login fails with "the Keychain did not keep the key"

### Requirement: macOS Keychain call limits and errors
On macOS, Keychain entry names SHALL match `^[A-Za-z0-9][A-Za-z0-9._/-]*$`. A command line over 4000 bytes SHALL be refused. Each call SHALL time out after 1 minute. Exit status 44 means not found. A locked Keychain that cannot prompt SHALL produce a message suggesting `security unlock-keychain`. The tool's own output SHALL never be repeated in an error.

#### Scenario: Locked Keychain over SSH
- **WHEN** `security` reports "User interaction is not allowed"
- **THEN** the error says the Keychain is locked and cannot prompt, and suggests `security unlock-keychain`

### Requirement: Linux session bus checks
On Linux, the CLI SHALL use the Secret Service only over a session bus it has checked. A set `DBUS_SESSION_BUS_ADDRESS` SHALL be a single `unix:path=` address, with an optional guid. Without one, the CLI SHALL look for `bus` in a verified absolute `XDG_RUNTIME_DIR`, then in `/run/user/<uid>`. A bus that was named and fails a check SHALL be refused, and a refusal SHALL be treated as an error rather than as "no keyring". Finding no bus at all SHALL mean no keyring.

#### Scenario: TCP bus address
- **WHEN** `DBUS_SESSION_BUS_ADDRESS=tcp:host=10.0.0.5,port=1234` is set
- **THEN** the keyring is refused, and a file-backed command fails with exit 7 instead of skipping the keyring check

#### Scenario: No bus
- **WHEN** no bus address is set and no runtime directory holds a `bus` socket
- **THEN** the keyring counts as absent and the file backend may be used

### Requirement: Linux session bus ownership
On Linux, the session bus socket SHALL be owned by the user and sit inside the runtime directory, every directory up to it SHALL be owned by the user, and the runtime directory SHALL be closed to group and others. The Secret Service name on the bus SHALL be held by the user's own uid.

#### Scenario: Runtime directory open to others
- **WHEN** the runtime directory that holds the `bus` socket grants access to group or others
- **THEN** the CLI does not use that bus for the Secret Service

### Requirement: File backend
`--backend file` SHALL store keys unencrypted in `credentials.json` beside `config.json`, as `{"version": 1, "keys": {"<profile>/api-key": "<stored entry>"}}`. Choosing it, and using a key from it, SHALL print a warning that the key is unencrypted and readable by any process running as the user, administrators, root and backups. A file login SHALL be refused with exit 7 when the keyring already holds a key for this profile for a different origin, and when the session bus was refused.

#### Scenario: CI login
- **WHEN** a user runs `printf '%s' "$KEY" | memoria auth login --api-url https://memoria.example.com --backend file`
- **THEN** stderr carries the file-backend warning and `credentials.json` holds the entry

#### Scenario: Keyring holds another server
- **WHEN** the keyring holds this profile's key for `https://a.example` and a file login names `https://b.example`
- **THEN** login exits 7 and suggests a separate `--profile` or `memoria auth logout --include-keyring`

### Requirement: Private file permissions
On Unix, `credentials.json` and other private files SHALL be written atomically through a temporary file set to mode 0600 before any content, inside a directory set to 0700. Reading SHALL refuse a file that is a symlink or not a regular file, has more than one hard link, is not owned by the user, or has any group or other permission bit, and SHALL refuse it when its directory has any group or other bit.

#### Scenario: Group-readable credentials
- **WHEN** `credentials.json` has mode 0640
- **THEN** using it fails with exit 3, "permissions are too open", and a `chmod` hint

#### Scenario: Symlinked credentials
- **WHEN** `credentials.json` is a symlink
- **THEN** the CLI refuses to read it

### Requirement: Private file permissions on Windows
On Windows the CLI SHALL set a protected access list granting only the current user on the file and the directory, and SHALL refuse a file that grants access to anyone other than the user, SYSTEM and Administrators.

#### Scenario: Another user can read the file
- **WHEN** on Windows `credentials.json` grants read access to a user other than the current user, SYSTEM and Administrators
- **THEN** the CLI refuses to read it

### Requirement: Corrupt and emptied credentials files
The CLI SHALL report a corrupt credentials file without quoting its contents. Deleting a key SHALL work even on a file with open permissions, and deleting the last key SHALL remove the file.

#### Scenario: Last key deleted
- **WHEN** logout removes the only key in `credentials.json`
- **THEN** `credentials.json` no longer exists

### Requirement: Logout
`memoria auth logout` SHALL remove the profile's key from the credentials file and from the keyring, and SHALL NOT revoke it on the server. For each key removed it SHALL say which origin it was for, or "an unreadable entry". Finding nothing to remove SHALL still exit 0. Logout SHALL warn when `MEMORIA_API_KEY` is still set.

#### Scenario: Nothing to remove
- **WHEN** a user runs `memoria auth logout` for a profile with no stored key in either backend
- **THEN** the command exits 0

### Requirement: Logout keeps keys it cannot match to the configured server
Logout SHALL keep a keyring key, or file-login marker, for a different origin than the config names, with a warning, unless `--include-keyring` is given. A refused session bus SHALL leave the keyring untouched, with a warning, while the file entry is still removed.

#### Scenario: Poisoned config at logout
- **WHEN** the keyring holds a key for `https://a.example` and `config.json` names `https://b.example`
- **THEN** logout keeps the keyring key and warns to pass `--include-keyring`

#### Scenario: Explicit removal
- **WHEN** the same state exists and the user passes `--include-keyring`
- **THEN** the keyring key is removed and stderr names `https://a.example:443`

### Requirement: Status
`memoria auth status` SHALL resolve the key and URL as any command does, and print the profile, the server URL, the key's source (`flag`, `env`, `keyring` or `file`) and, unless `--offline`, whether the server accepts it, using the same check as login. It SHALL never print any part of the key, not even a masked form. With no usable key it SHALL exit 3. When the server rejects the key it SHALL print the status and then exit with that failure's code.

#### Scenario: Offline status
- **WHEN** a user runs `memoria auth status --offline`
- **THEN** no request is sent and the output has no `accepted by server` line

#### Scenario: No key
- **WHEN** no key is available
- **THEN** the command exits 3 and prints no status

### Requirement: Status output
Table and markdown output of `memoria auth status` SHALL be the lines `profile:`, `server:`, `key: present (from <source>)` and `accepted by server: <true|false>`. JSON output SHALL be an object with `profile`, `url`, `authenticated`, `source`, and when checked `verified`, plus `message` with the scrubbed failure.

#### Scenario: Rejected key
- **WHEN** the server answers `401` and `--format json` is given
- **THEN** stdout holds `"authenticated":false,"verified":false` with a `message`, and the command exits 3
