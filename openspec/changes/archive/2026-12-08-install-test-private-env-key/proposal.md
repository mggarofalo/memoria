## Why

The Windows installer test extends a throwaway variable in the real user environment (`HKCU\Environment`) through `-PathVariable`, and its cleanup ran against a closed registry handle, so every run leaked a `MEMORIA_TEST_PATH_*` variable into the user environment. Even with working cleanup, a test that writes the real user environment can leave it changed when it is killed partway. A test should not write to the real user environment at all.

## What Changes

- **BREAKING (test-only option):** `install.ps1` replaces `-PathVariable` with `-EnvironmentKey`, the registry key under `HKEY_CURRENT_USER` that holds the user environment. It defaults to `Environment` and exists for tests. The script always extends the value named `Path` in that key, and fails when the key does not exist.
- The script broadcasts the change (setting and deleting `MEMORIA_INSTALL_REFRESH`) only when the key is the real `Environment`, because that broadcast always writes the real user environment.
- The Windows test makes a private key `HKCU\Software\memoria-test-<random>`, runs the installer against it, and deletes the key in its cleanup, reporting a failure to delete. It never opens `HKCU\Environment` for writing. No test covers the broadcast any more.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `cli-installers`: the PowerShell installer's test option names a registry key instead of a variable, and the broadcast happens only for the real user environment.

## Impact

- `scripts/install/install.ps1` and `cli/install_windows_test.go`.
- Neither `src/Memoria.Api/openapi.json` nor `sidecar/openapi.json` changes. The CLI, the MCP tools and older clients are unaffected; a normal install, which never passes the option, behaves as before.
- It cannot widen what a key can read or write, or what reaches a log, an error or the audit trail.

## Out of scope

- Testing the broadcast, which cannot be done without writing the real user environment.
- Removing variables earlier runs already leaked; that is a one-off clean-up on the machines that ran the test.
- `install.sh`, which never changes a shell profile.
