## Why

`worker/scripts/install-launchd.sh` installs a per-user LaunchAgent in the `gui` domain, so the worker runs only while its user is logged in to the desktop. On a Mac host that reboots or logs out (FileVault leaves nobody logged in after a reboot), the worker stops, and search falls back to BM25 with `degraded: no_rerank, no_vectors` while the Colima daemon keeps the API and the sidecar up. Nothing about the worker needs a login session: `llama-server` started from launchd's System domain, with nobody at the console, offloads every layer to the Metal GPU.

## What Changes

- **BREAKING (install script only):** the installer writes the daemon `com.memoria.worker` to `/Library/LaunchDaemons` with `UserName` set to a required `--user`, and bootstraps it into the `system` domain. It needs `sudo`, as `deploy/macos/install-colima-daemon.sh` does. It takes `--home` (looked up in the directory service by default) and `--node`, and sets `HOME`, `USER` and `PATH` for the worker. The agent mode is removed.
- The token and the log directory stay in the user's home, owned by the user and written through `sudo -u`, never by root. The plist is root's and mode 644, as launchd requires, and still names only the token's path.
- The install boots out and removes a LaunchAgent an earlier install left, so the two never hold the port at once.
- `uninstall-launchd.sh` needs `sudo --user`, removes the daemon, the old agent and the token file, and removes the token directory only when it is empty, so models kept there survive.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `inference-worker`: the macOS install is a daemon that runs as the user instead of a user agent (one requirement renamed, three modified, one added).

## Impact

- `worker/scripts/install-launchd.sh`, `worker/scripts/uninstall-launchd.sh`, their tests in `sidecar/test/install-scripts.test.ts`, and the docs that describe the agent.
- Neither `src/Memoria.Api/openapi.json` nor `sidecar/openapi.json` changes. The worker itself, the CLI, the MCP tools and older clients are unaffected.
- It cannot widen what a key can read or write, or what reaches a log: the worker runs as the same user with the same token file, modes and umask. The plist moves from the user's mode 600 file to root's mode 644 file; it held no secret before and holds none now.
- An existing agent keeps running until the script is rerun with `sudo`, which replaces it with the daemon.

## Out of scope

- The Windows installer.
- Log rotation, which launchd still does not do.
- Keeping a user-agent mode beside the daemon.
