## MODIFIED Requirements

### Requirement: macOS install keeps the token in a private file
The launchd installer SHALL take the token from `--token-file` or `MEMORIA_WORKER_TOKEN`, SHALL require one for a non-loopback host, and SHALL require at least 16 characters. It SHALL write the token to a mode 600 file in a mode 700 `~/Library/Application Support/memoria-worker`. The plist SHALL be mode 600 and SHALL name only `MEMORIA_WORKER_TOKEN_FILE`.

#### Scenario: Plist holds a path
- **WHEN** the script runs with `--host 192.168.1.30`, `--allow-http-on-private-network` and a token, as a dry run
- **THEN** the plist names the token file and does not contain the token
- **AND** the plist and the token file are mode 600, and the token directory and log directory are mode 700

#### Scenario: LAN host without a token
- **WHEN** the script runs with `--host 192.168.1.30` and no token
- **THEN** it exits non-zero with "A token is required when binding 192.168.1.30"

## ADDED Requirements

### Requirement: macOS install requires the plain-http opt-in for a LAN host
The launchd installer SHALL refuse a non-loopback `--host` without `--allow-http-on-private-network`, after the token check, exiting non-zero before it writes or loads anything. The plist SHALL set `MEMORIA_WORKER_ALLOW_HTTP_ON_PRIVATE_NETWORK` to `1` with the opt-in and `0` without it.

#### Scenario: LAN host without the opt-in
- **WHEN** the script runs with `--host 192.168.1.30` and a token but without `--allow-http-on-private-network`
- **THEN** it exits non-zero naming `--allow-http-on-private-network`
- **AND** it writes neither the plist nor the token file, and loads nothing

#### Scenario: LAN host with the opt-in
- **WHEN** the script runs with `--host 192.168.1.30`, a token and `--allow-http-on-private-network`, as a dry run
- **THEN** the plist sets `MEMORIA_WORKER_ALLOW_HTTP_ON_PRIVATE_NETWORK` to `1`

#### Scenario: Loopback needs neither a token nor the opt-in
- **WHEN** the script runs on the default `127.0.0.1` with no token and no opt-in, as a dry run
- **THEN** it succeeds and the plist sets `MEMORIA_WORKER_ALLOW_HTTP_ON_PRIVATE_NETWORK` to `0`
