## Why

`worker/scripts/install-launchd.sh` requires a token for a non-loopback `--host` but not `--allow-http-on-private-network`. It writes and loads the agent anyway; the worker then refuses to start on that address without the opt-in, and launchd restarts it every 5 seconds. The Windows installer already refuses this case up front.

## What Changes

- The launchd installer refuses a non-loopback `--host` without `--allow-http-on-private-network`, exiting non-zero before it writes the token, the plist or anything else, with the same advice the worker and the Windows installer give.
- The token check still runs first, so a LAN host with no token reports the missing token.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `inference-worker`: the macOS installer checks the plain-http opt-in instead of leaving it to the worker at startup (one requirement modified, one added).

## Impact

- `worker/scripts/install-launchd.sh` and its tests in `sidecar/test/install-scripts.test.ts`.
- Neither `src/Memoria.Api/openapi.json` nor `sidecar/openapi.json` changes. The CLI, the MCP tools and older clients are unaffected.
- It cannot widen what a key can read or write, or what reaches a log: it only refuses an install the worker would refuse anyway.
- An existing installation is untouched; only a rerun of the script without the flag on a LAN host now fails, where before it produced a crash-looping agent.

## Out of scope

- Refusing wildcard or public `--host` values in the script. The worker refuses them at startup, as before.
- The Windows installer, which already checks the opt-in.
