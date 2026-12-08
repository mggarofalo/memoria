## RENAMED Requirements

- FROM: `### Requirement: macOS install writes a private launchd agent`
- TO: `### Requirement: macOS install writes a launchd daemon that runs as the user`

## MODIFIED Requirements

### Requirement: macOS install writes a launchd daemon that runs as the user
`worker/scripts/install-launchd.sh` SHALL install the launchd daemon `com.memoria.worker` in `/Library/LaunchDaemons`, bootstrapped into the `system` domain so it runs with nobody logged in, with `UserName` set to the required `--user` (never root), `RunAtLoad`, `KeepAlive`, `ProcessType` `Standard` and umask 077. It SHALL require root outside a dry run, and exit 2 on an unknown option.

#### Scenario: Dry run
- **WHEN** the script runs with `--dry-run --root <dir> --user alice --home <home> --llama-server <path>`
- **THEN** it writes the plist under `<dir>/Library/LaunchDaemons` with `UserName` `alice` and `HOME` `<home>`, and loads nothing

#### Scenario: No user, or root
- **WHEN** the script runs without `--user`, or with `--user root`
- **THEN** it exits non-zero and writes no plist

#### Scenario: Unknown option
- **WHEN** the script runs with `--bogus`
- **THEN** it exits 2

### Requirement: macOS install keeps the token in a private file
The launchd installer SHALL take the token from `--token-file` or `MEMORIA_WORKER_TOKEN`, SHALL require one for a non-loopback host, and SHALL require at least 16 characters. It SHALL write the token, as the user and never as root, to a mode 600 file in a mode 700 `<home>/Library/Application Support/memoria-worker`. The plist SHALL be mode 644, as launchd requires of a daemon, and SHALL name only `MEMORIA_WORKER_TOKEN_FILE`.

#### Scenario: Plist holds a path
- **WHEN** the script runs with `--host 192.168.1.30`, `--allow-http-on-private-network` and a token, as a dry run
- **THEN** the plist names the token file and does not contain the token
- **AND** the plist is mode 644, the token file is mode 600, and the token directory and log directory are mode 700

#### Scenario: LAN host without a token
- **WHEN** the script runs with `--host 192.168.1.30` and no token
- **THEN** it exits non-zero with "A token is required when binding 192.168.1.30"

### Requirement: macOS reinstall and uninstall clean up the token
A reinstall SHALL replace the plist and token file, narrowing any wider mode an earlier file had. A reinstall without a token SHALL remove the token file and its plist entry. `uninstall-launchd.sh` SHALL require `--user`, and root outside `--dry-run`. It SHALL unload the daemon and any leftover agent, remove both plists and the token file, and remove the token directory only when it is empty. It SHALL keep the logs and any models.

#### Scenario: Reinstall narrows modes
- **WHEN** an earlier install's plist was changed to mode 666 and its token file to mode 644, and the script runs again
- **THEN** the plist is mode 644 and the token file is mode 600

#### Scenario: Reinstall without a token
- **WHEN** the script runs again on loopback with no token
- **THEN** the token file is removed and the plist no longer sets `MEMORIA_WORKER_TOKEN_FILE`

#### Scenario: Uninstall keeps models and logs
- **WHEN** the model directory is inside the token directory and the uninstall runs as a dry run
- **THEN** the daemon plist, the agent plist and the token file are gone, and the models and the log directory remain

## ADDED Requirements

### Requirement: macOS install replaces a leftover agent
The launchd installer SHALL boot out the `com.memoria.worker` LaunchAgent in the user's `gui` domain and remove its plist from `<home>/Library/LaunchAgents`, so an agent an earlier install left never holds the port beside the daemon.

#### Scenario: Leftover agent
- **WHEN** `<home>/Library/LaunchAgents/com.memoria.worker.plist` exists and the script runs as a dry run
- **THEN** that file is removed
